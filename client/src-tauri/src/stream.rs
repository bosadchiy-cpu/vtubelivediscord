//! Sender: reads tracking from VSeeFace-like apps (VMC over UDP) or VTube Studio (its plugin API),
//! packs it into compact binary frames and pushes them to the server. Runs on its own thread so a
//! hidden/throttled webview never slows the stream.
//!
//! Frame formats (little endian), each preceded by a JSON schema message carrying the same version `v`:
//!   VRM:    [1, v, hips xyz f32 x3, per bone quat i16 x4 (value*32767), per blend u8 (value*255)]
//!   Live2D: [2, v, per param u16 ((value-min)/(max-min)*65535)]

use rosc::{OscMessage, OscPacket, OscType};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    io::ErrorKind,
    net::{TcpStream, UdpSocket},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering::Relaxed},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tungstenite::{stream::MaybeTlsStream, Message, WebSocket};

type Ws = WebSocket<MaybeTlsStream<TcpStream>>;
type R<T> = Result<T, String>;

const TICK: Duration = Duration::from_millis(33);
const KEEPALIVE: Duration = Duration::from_secs(10);
const PLUGIN: &str = "Avatar Link";

#[derive(Default)]
pub struct Streams(Mutex<(u32, Option<Arc<AtomicBool>>)>);

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StreamCfg {
    server: String,
    token: String,
    model: String,
    kind: String,
    vmc_port: u16,
}

/// Starts (or restarts) the stream; returns a generation id so the UI can ignore late events from an old run.
#[tauri::command]
pub fn start_stream(app: AppHandle, state: State<Streams>, cfg: StreamCfg) -> u32 {
    let mut g = state.0.lock().unwrap();
    if let Some(f) = g.1.take() {
        f.store(true, Relaxed);
    }
    g.0 += 1;
    let stop = Arc::new(AtomicBool::new(false));
    g.1 = Some(stop.clone());
    let data_dir = app.path().app_data_dir().unwrap_or_default();
    let cx = Ctx { emit: Box::new(move |ev, v| { let _ = app.emit(ev, v); }), gen: g.0, data_dir };
    thread::spawn(move || run(cx, cfg, stop));
    g.0
}

#[tauri::command]
pub fn stop_stream(state: State<Streams>) {
    if let Some(f) = state.0.lock().unwrap().1.take() {
        f.store(true, Relaxed);
    }
}

/// Event sink + settings for one stream run (decoupled from Tauri so it can be tested headless).
struct Ctx {
    emit: Box<dyn Fn(&str, Value) + Send>,
    gen: u32,
    data_dir: PathBuf,
}
impl Ctx {
    fn status(&self, state: &str, msg: &str) {
        (self.emit)("stream-status", json!({ "gen": self.gen, "state": state, "msg": msg }));
    }
}

fn e2s<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn run(cx: Ctx, cfg: StreamCfg, stop: Arc<AtomicBool>) {
    // wss:// needs a process-wide TLS backend; a second install is a harmless no-op.
    #[allow(deprecated)] // only flags missing post-quantum key exchange
    let _ = rustls::crypto::ring::default_provider().install_default();
    while !stop.load(Relaxed) {
        cx.status("connecting", "Подключение…");
        // A bug in a session must show up as an error in the UI, never take the app down.
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if cfg.kind == "vrm" { session_vmc(&cx, &cfg, &stop) } else { session_vts(&cx, &cfg, &stop) }
        }))
        .unwrap_or_else(|_| Err("Внутренняя ошибка эфира, попробуйте ещё раз".into()));
        if let Err(e) = r {
            cx.status("error", &e);
            // Retry after a pause; stop() interrupts the wait.
            for _ in 0..30 {
                if stop.load(Relaxed) {
                    break;
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
    }
    cx.status("stopped", "");
}

// ---------- server connection ----------

fn set_timeout(ws: &mut Ws, d: Duration) {
    let _ = match ws.get_mut() {
        MaybeTlsStream::Plain(s) => s.set_read_timeout(Some(d)),
        MaybeTlsStream::Rustls(s) => s.get_mut().set_read_timeout(Some(d)),
        _ => Ok(()),
    };
}

fn connect_server(cfg: &StreamCfg) -> R<Ws> {
    let url = format!("{}/ws", cfg.server.trim_end_matches('/').replacen("http", "ws", 1));
    let (mut ws, _) = tungstenite::connect(&url).map_err(|e| format!("Сервер недоступен: {e}"))?;
    set_timeout(&mut ws, Duration::from_secs(5));
    ws.send(Message::text(json!({ "t": "auth", "token": cfg.token }).to_string())).map_err(e2s)?;
    loop {
        match ws.read().map_err(|_| "Сервер не ответил — войдите заново".to_string())? {
            Message::Text(t) if t.as_str().contains("\"ready\"") => break,
            Message::Close(_) => return Err("Сессия истекла — войдите заново".into()),
            _ => {}
        }
    }
    ws.send(Message::text(json!({ "t": "live", "model": cfg.model }).to_string())).map_err(e2s)?;
    set_timeout(&mut ws, Duration::from_millis(1));
    Ok(ws)
}

/// Drains whatever the server sent (viewer count, errors) without blocking.
fn pump(cx: &Ctx, ws: &mut Ws) -> R<()> {
    loop {
        match ws.read() {
            Ok(Message::Text(t)) => {
                let v: Value = serde_json::from_str(t.as_str()).unwrap_or_default();
                match v["t"].as_str() {
                    Some("viewers") => {
                        (cx.emit)("stream-viewers", json!({ "gen": cx.gen, "n": v["n"] }));
                    }
                    Some("error") => return Err(v["msg"].as_str().unwrap_or("Ошибка сервера").into()),
                    _ => {}
                }
            }
            Ok(Message::Close(_)) => return Err("Сервер закрыл соединение".into()),
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                let _ = ws.flush(); // pushes queued pongs
                return Ok(());
            }
            Err(e) => return Err(format!("Связь с сервером потеряна: {e}")),
        }
    }
}

/// Sends a frame only when it changed, plus a periodic repeat so idle streams stay alive.
struct Sender {
    last: Vec<u8>,
    at: Instant,
}
impl Sender {
    fn new() -> Self {
        Self { last: Vec::new(), at: Instant::now() }
    }
    fn frame(&mut self, ws: &mut Ws, f: Vec<u8>) -> R<()> {
        if f != self.last || self.at.elapsed() > KEEPALIVE {
            ws.send(Message::binary(f.clone())).map_err(|e| format!("Связь с сервером потеряна: {e}"))?;
            self.last = f;
            self.at = Instant::now();
        }
        Ok(())
    }
}

fn finish(mut ws: Ws) {
    let _ = ws.send(Message::text(r#"{"t":"stop"}"#));
    let _ = ws.close(None);
    let _ = ws.flush();
}

// ---------- VMC (VSeeFace, Warudo, VNyan…) ----------

#[derive(Default)]
struct Vmc {
    bones: Vec<String>,
    rot: Vec<[f32; 4]>,
    hips: [f32; 3],
    blends: Vec<String>,
    bval: Vec<f32>,
    dirty: bool,
    ver: u8,
}

fn slot(names: &mut Vec<String>, n: &str, dirty: &mut bool) -> usize {
    names.iter().position(|x| x == n).unwrap_or_else(|| {
        names.push(n.to_string());
        *dirty = true;
        names.len() - 1
    })
}

impl Vmc {
    fn apply(&mut self, p: &OscPacket) {
        match p {
            OscPacket::Bundle(b) => b.content.iter().for_each(|c| self.apply(c)),
            OscPacket::Message(m) => self.msg(m),
        }
    }
    fn msg(&mut self, m: &OscMessage) {
        use OscType::{Float as F, String as S};
        match (m.addr.as_str(), m.args.as_slice()) {
            ("/VMC/Ext/Bone/Pos", [S(n), F(px), F(py), F(pz), F(qx), F(qy), F(qz), F(qw), ..]) => {
                let i = slot(&mut self.bones, n, &mut self.dirty);
                if self.rot.len() <= i {
                    self.rot.resize(i + 1, [0., 0., 0., 1.]);
                }
                let s = if *qw < 0. { -1. } else { 1. }; // q and -q are the same rotation; keep w >= 0
                self.rot[i] = [qx * s, qy * s, qz * s, qw * s];
                if n == "Hips" {
                    self.hips = [*px, *py, *pz];
                }
            }
            ("/VMC/Ext/Blend/Val", [S(n), F(v), ..]) => {
                let i = slot(&mut self.blends, n, &mut self.dirty);
                if self.bval.len() <= i {
                    self.bval.resize(i + 1, 0.);
                }
                self.bval[i] = *v;
            }
            _ => {}
        }
    }
    fn take_schema(&mut self) -> Option<String> {
        if !self.dirty {
            return None;
        }
        self.dirty = false;
        self.ver = self.ver.wrapping_add(1);
        Some(json!({ "t": "schema", "v": self.ver, "bones": self.bones, "blends": self.blends }).to_string())
    }
    fn pack(&self) -> Vec<u8> {
        let mut f = Vec::with_capacity(14 + self.rot.len() * 8 + self.bval.len());
        f.extend([1, self.ver]);
        self.hips.iter().for_each(|v| f.extend(v.to_le_bytes()));
        for q in &self.rot {
            q.iter().for_each(|c| f.extend(((c.clamp(-1., 1.) * 32767.).round() as i16).to_le_bytes()));
        }
        f.extend(self.bval.iter().map(|v| (v.clamp(0., 1.) * 255.).round() as u8));
        f
    }
}

fn session_vmc(cx: &Ctx, cfg: &StreamCfg, stop: &AtomicBool) -> R<()> {
    let sock = UdpSocket::bind(("127.0.0.1", cfg.vmc_port))
        .map_err(|e| format!("Порт {} занят другой программой: {e}", cfg.vmc_port))?;
    let mut ws = connect_server(cfg)?;
    let (mut st, mut tx) = (Vmc::default(), Sender::new());
    let mut buf = vec![0u8; 65536];
    let mut next = Instant::now() + TICK;
    let mut last_data: Option<Instant> = None;
    let mut live = false;
    cx.status("waiting", &format!("Ждём данные VMC на порту {} — включите отправку в VSeeFace", cfg.vmc_port));
    while !stop.load(Relaxed) {
        let now = Instant::now();
        if now < next {
            // Block on UDP until the next tick: zero CPU while idle.
            let _ = sock.set_read_timeout(Some((next - now).max(Duration::from_millis(1))));
            if let Ok(n) = sock.recv(&mut buf) {
                if let Ok((_, p)) = rosc::decoder::decode_udp(&buf[..n]) {
                    st.apply(&p);
                    last_data = Some(Instant::now());
                    if !live {
                        live = true;
                        cx.status("live", "В эфире");
                    }
                }
            }
            continue;
        }
        next = if next + TICK > now { next + TICK } else { now + TICK };
        if let Err(e) = pump(cx, &mut ws) {
            finish(ws);
            return Err(e);
        }
        if live && last_data.is_some_and(|t| now - t > Duration::from_secs(2)) {
            live = false;
            cx.status("waiting", "Нет данных от VSeeFace — проверьте отправку VMC");
        }
        if let Some(s) = st.take_schema() {
            ws.send(Message::text(s)).map_err(e2s)?;
        }
        if !st.bones.is_empty() {
            tx.frame(&mut ws, st.pack())?;
        }
    }
    finish(ws);
    Ok(())
}

// ---------- VTube Studio (Live2D) ----------

fn vts_req(vts: &mut Ws, kind: &str, data: Value) -> R<Value> {
    let req = json!({ "apiName": "VTubeStudioPublicAPI", "apiVersion": "1.0", "requestID": "al", "messageType": kind, "data": data });
    vts.send(Message::text(req.to_string())).map_err(|_| "VTube Studio закрыл соединение".to_string())?;
    loop {
        match vts.read().map_err(|_| "VTube Studio перестал отвечать".to_string())? {
            Message::Text(t) => {
                let v: Value = serde_json::from_str(t.as_str()).map_err(e2s)?;
                if v["messageType"] == "APIError" {
                    return Err(format!("VTube Studio: {}", v["data"]["message"].as_str().unwrap_or("ошибка")));
                }
                return Ok(v);
            }
            Message::Close(_) => return Err("VTube Studio закрыл соединение".into()),
            _ => {}
        }
    }
}

fn vts_auth(cx: &Ctx, vts: &mut Ws, stop: &AtomicBool) -> R<()> {
    let path = cx.data_dir.join("vts_token");
    let who = json!({ "pluginName": PLUGIN, "pluginDeveloper": PLUGIN });
    let mut token = fs::read_to_string(&path).ok();
    for _ in 0..2 {
        if token.is_none() {
            cx.status("auth", "Разрешите доступ в окне VTube Studio");
            set_timeout(vts, Duration::from_secs(120));
            let r = vts_req(vts, "AuthenticationTokenRequest", who.clone()).inspect_err(|_| stop.store(true, Relaxed))?;
            set_timeout(vts, Duration::from_secs(3));
            let t = r["data"]["authenticationToken"].as_str().ok_or("VTube Studio не выдал доступ")?.to_string();
            let _ = fs::create_dir_all(path.parent().unwrap());
            let _ = fs::write(&path, &t);
            token = Some(t);
        }
        let mut d = who.clone();
        d["authenticationToken"] = json!(token);
        if vts_req(vts, "AuthenticationRequest", d)?["data"]["authenticated"] == true {
            return Ok(());
        }
        token = None;
        let _ = fs::remove_file(&path);
    }
    Err("VTube Studio отклонил доступ".into())
}

fn session_vts(cx: &Ctx, cfg: &StreamCfg, stop: &AtomicBool) -> R<()> {
    let (mut vts, _) = tungstenite::connect("ws://127.0.0.1:8001")
        .map_err(|_| "VTube Studio не отвечает — включите API в его настройках (порт 8001)".to_string())?;
    set_timeout(&mut vts, Duration::from_secs(3));
    vts_auth(cx, &mut vts, stop)?;
    let mut ws = connect_server(cfg)?;
    let mut tx = Sender::new();
    let mut params: Vec<(String, f64, f64)> = Vec::new();
    let mut ver: u8 = 0;
    let mut state = "";
    while !stop.load(Relaxed) {
        let t0 = Instant::now();
        if let Err(e) = pump(cx, &mut ws) {
            finish(ws);
            return Err(e);
        }
        let r = vts_req(&mut vts, "Live2DParameterListRequest", json!({}))?;
        let loaded = r["data"]["modelLoaded"] == true;
        let (s, msg) = if loaded { ("live", "В эфире") } else { ("waiting", "В VTube Studio не загружена модель") };
        if s != state {
            state = s;
            cx.status(s, msg);
        }
        let list = r["data"]["parameters"].as_array().cloned().unwrap_or_default();
        if loaded && !list.is_empty() {
            let same = list.len() == params.len() && list.iter().zip(&params).all(|(p, (n, ..))| p["name"] == n.as_str());
            if !same {
                params = list
                    .iter()
                    .map(|p| (p["name"].as_str().unwrap_or("").to_string(), p["min"].as_f64().unwrap_or(0.), p["max"].as_f64().unwrap_or(1.)))
                    .collect();
                ver = ver.wrapping_add(1);
                let names: Vec<_> = params.iter().map(|(n, a, b)| json!([n, a, b])).collect();
                ws.send(Message::text(json!({ "t": "schema", "v": ver, "params": names }).to_string())).map_err(e2s)?;
            }
            let mut f = Vec::with_capacity(2 + params.len() * 2);
            f.extend([2, ver]);
            for (p, (_, min, max)) in list.iter().zip(&params) {
                let span = if max > min { max - min } else { 1. };
                let u = ((p["value"].as_f64().unwrap_or(0.) - min) / span).clamp(0., 1.);
                f.extend(((u * 65535.).round() as u16).to_le_bytes());
            }
            tx.frame(&mut ws, f)?;
        }
        thread::sleep(TICK.saturating_sub(t0.elapsed()));
    }
    finish(ws);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rosc::{OscBundle, OscTime};

    fn bone(n: &str, q: [f32; 4]) -> OscPacket {
        let mut args = vec![OscType::String(n.into()), OscType::Float(0.), OscType::Float(1.), OscType::Float(0.)];
        args.extend(q.map(OscType::Float));
        OscPacket::Message(OscMessage { addr: "/VMC/Ext/Bone/Pos".into(), args })
    }

    #[test]
    fn vmc_packs_and_versions_schema() {
        let mut v = Vmc::default();
        let blend = OscPacket::Message(OscMessage { addr: "/VMC/Ext/Blend/Val".into(), args: vec![OscType::String("A".into()), OscType::Float(0.5)] });
        v.apply(&OscPacket::Bundle(OscBundle { timetag: OscTime { seconds: 0, fractional: 0 }, content: vec![bone("Hips", [0., 0., 0., -1.]), blend] }));
        let s: Value = serde_json::from_str(&v.take_schema().unwrap()).unwrap();
        assert_eq!(s["v"], 1);
        assert_eq!(s["bones"], json!(["Hips"]));
        assert!(v.take_schema().is_none(), "schema only resent on change");
        let f = v.pack();
        assert_eq!(f.len(), 2 + 12 + 8 + 1);
        assert_eq!(&f[..2], &[1, 1]);
        assert_eq!(f32::from_le_bytes(f[6..10].try_into().unwrap()), 1.0); // hips y
        assert_eq!(i16::from_le_bytes(f[20..22].try_into().unwrap()), 32767); // w flipped positive
        assert_eq!(f[22], 128);
        v.apply(&bone("Head", [0., 0., 0., 1.]));
        assert_eq!(serde_json::from_str::<Value>(&v.take_schema().unwrap()).unwrap()["v"], 2);
    }

    /// TLS handshake + WebSocket upgrade against a real https server with a bad token:
    /// must come back as an error, not a panic. AL_TLS_SERVER=https://...
    #[test]
    #[ignore]
    fn wss_connect_does_not_panic() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let cfg = StreamCfg { server: std::env::var("AL_TLS_SERVER").unwrap(), token: "invalid".into(), model: String::new(), kind: "vrm".into(), vmc_port: 0 };
        let e = connect_server(&cfg).err().expect("bad token must be rejected");
        assert!(e.contains("войдите заново"), "unexpected error: {e}");
    }

    /// Full path against a running server: UDP VMC in -> server -> a friend's socket receives frames.
    /// AL_SERVER, AL_STREAMER_TOKEN, AL_VIEWER_TOKEN, AL_STREAMER_ID, AL_MODEL (a VRM the streamer uploaded).
    #[test]
    #[ignore]
    fn vmc_roundtrip_through_server() {
        let env = |k: &str| std::env::var(k).unwrap();
        let cfg = StreamCfg { server: env("AL_SERVER"), token: env("AL_STREAMER_TOKEN"), model: env("AL_MODEL"), kind: "vrm".into(), vmc_port: 39599 };
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let tx = Mutex::new(tx);
        let cx = Ctx { emit: Box::new(move |_, v| { let _ = tx.lock().unwrap().send(v["state"].as_str().unwrap_or("").to_string()); }), gen: 1, data_dir: PathBuf::new() };
        let stop = Arc::new(AtomicBool::new(false));
        let st = stop.clone();
        let h = thread::spawn(move || session_vmc(&cx, &cfg, &st));

        let (mut viewer, _) = tungstenite::connect(format!("{}/ws", env("AL_SERVER").replacen("http", "ws", 1))).unwrap();
        viewer.send(Message::text(json!({ "t": "auth", "token": env("AL_VIEWER_TOKEN") }).to_string())).unwrap();
        viewer.send(Message::text(json!({ "t": "watch", "id": env("AL_STREAMER_ID").parse::<u32>().unwrap() }).to_string())).unwrap();

        let udp = UdpSocket::bind("127.0.0.1:0").unwrap();
        let pkt = rosc::encoder::encode(&bone("Head", [0., 0.38268343, 0., 0.9238795])).unwrap();
        let sender = thread::spawn(move || for _ in 0..60 { let _ = udp.send_to(&pkt, "127.0.0.1:39599"); thread::sleep(Duration::from_millis(16)); });

        let (mut schema, mut frame) = (None, None);
        while frame.is_none() {
            match viewer.read().unwrap() {
                Message::Text(t) if t.as_str().contains("schema") => schema = Some(t.as_str().to_string()),
                Message::Binary(b) => frame = Some(b.to_vec()),
                _ => {}
            }
        }
        let f = frame.unwrap();
        assert!(schema.unwrap().contains("Head"));
        assert_eq!((f[0], f.len()), (1, 2 + 12 + 8));
        assert_eq!(i16::from_le_bytes([f[16], f[17]]), (0.38268343f32 * 32767.).round() as i16);
        assert!(rx.try_iter().any(|s| s == "live"));
        sender.join().unwrap();
        stop.store(true, Relaxed);
        h.join().unwrap().unwrap();
    }
}

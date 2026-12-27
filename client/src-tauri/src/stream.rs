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
    net::{SocketAddr, TcpStream, UdpSocket},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering::Relaxed},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tungstenite::{stream::MaybeTlsStream, Message, WebSocket};

type Ws = WebSocket<MaybeTlsStream<TcpStream>>;
type R<T> = Result<T, String>;
type Emit = Box<dyn Fn(&str, Value) + Send>;

/// Frames per second sent to viewers; outlives a stream, so it can be set before one starts.
static FPS: AtomicU32 = AtomicU32::new(30);
const SECOND: Duration = Duration::from_secs(1);
const KEEPALIVE: Duration = Duration::from_secs(10);
// The name before 1.7.0: VTube Studio ties its permission to it, a new one would ask everybody again.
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

#[tauri::command]
pub fn set_stream_fps(fps: u32) {
    FPS.store(fps.clamp(30, 60), Relaxed);
}

/// Event sink + settings for one stream run (decoupled from Tauri so it can be tested headless).
struct Ctx {
    emit: Emit,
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

/// Errors that a retry cannot fix (expired session, model not on the server, stream taken over):
/// the run stops instead of reconnecting every few seconds.
const FATAL: char = '\u{1}';
fn fatal(msg: &str) -> String {
    format!("{FATAL}{msg}")
}

fn run(cx: Ctx, cfg: StreamCfg, stop: Arc<AtomicBool>) {
    let mut fails = 0u32;
    while !stop.load(Relaxed) {
        cx.status("connecting", "Подключение…");
        let started = Instant::now();
        // A bug in a session must show up as an error in the UI, never take the app down.
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if cfg.kind == "vrm" { session_vmc(&cx, &cfg, &stop) } else { session_vts(&cx, &cfg, &stop) }
        }))
        .unwrap_or_else(|_| Err("Внутренняя ошибка эфира, попробуйте ещё раз".into()));
        if let Err(e) = r {
            if e.is_empty() {
                break; // stopped while connecting
            }
            if let Some(msg) = e.strip_prefix(FATAL) {
                cx.status("error", msg);
                break;
            }
            cx.status("error", &e);
            // Retry after 3, 6, 12… up to 30 s; a session that ran a while starts the count again.
            fails = if started.elapsed() > Duration::from_secs(60) { 1 } else { fails + 1 };
            let pause = (3u64 << (fails - 1).min(4)).min(30) * 10;
            for _ in 0..pause {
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

fn set_nonblocking(ws: &mut Ws, on: bool) {
    let _ = match ws.get_mut() {
        MaybeTlsStream::Plain(s) => s.set_nonblocking(on),
        MaybeTlsStream::Rustls(s) => s.get_mut().set_nonblocking(on),
        _ => Ok(()),
    };
}

/// On some networks a new connection now and then never completes while the next one takes 0.2 s:
/// a fresh attempt joins every second, the first to connect wins.
fn connect_tcp(addrs: &[SocketAddr], stop: &AtomicBool) -> R<TcpStream> {
    let (tx, rx) = mpsc::channel();
    for i in 0..80 {
        if stop.load(Relaxed) {
            return Err(String::new());
        }
        if i % 10 == 0 && i < 60 {
            let (tx, addr) = (tx.clone(), addrs[i / 10 % addrs.len()]);
            thread::spawn(move || TcpStream::connect_timeout(&addr, Duration::from_secs(3)).map(|s| tx.send(s)));
        }
        if let Ok(s) = rx.recv_timeout(Duration::from_millis(100)) {
            return Ok(s);
        }
    }
    Err("нет соединения, проверьте интернет. Если включён VPN в режиме системного прокси, переключите его в режим TUN".into())
}

fn connect_server(cfg: &StreamCfg, stop: &AtomicBool) -> R<Ws> {
    use std::net::ToSocketAddrs;
    use tungstenite::client::IntoClientRequest;
    let url = format!("{}/ws", cfg.server.trim_end_matches('/').replacen("http", "ws", 1));
    let req = url.as_str().into_client_request().map_err(|e| format!("Неверный адрес сервера: {e}"))?;
    let host = req.uri().host().unwrap_or_default().trim_matches(['[', ']']).to_string();
    let port = req.uri().port_u16().unwrap_or(if req.uri().scheme_str() == Some("wss") { 443 } else { 80 });
    let down = |e: &dyn std::fmt::Display| format!("Сервер недоступен: {e}");
    // Every step has a time limit, so a stalled network never freezes the stream thread (and «Стоп»).
    let addrs: Vec<_> = (host.as_str(), port).to_socket_addrs().map_err(|e| down(&e))?.collect();
    let tcp = connect_tcp(&addrs, stop).map_err(|e| if e.is_empty() { e } else { down(&e) })?;
    let _ = tcp.set_nodelay(true); // else small frames wait for the ACK of the previous one and arrive in bunches
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(10)));
    let (mut ws, _) = tungstenite::client_tls(req, tcp).map_err(|e| down(&e))?;
    set_timeout(&mut ws, Duration::from_secs(5));
    ws.send(Message::text(json!({ "t": "auth", "token": cfg.token }).to_string())).map_err(e2s)?;
    loop {
        match ws.read().map_err(|_| "Сервер не ответил".to_string())? {
            Message::Text(t) if t.as_str().contains("\"ready\"") => break,
            Message::Close(Some(f)) if u16::from(f.code) == 4001 => return Err(fatal("Сессия истекла — выйдите и войдите заново")),
            Message::Close(_) => return Err("Сервер закрыл соединение".into()), // e.g. it restarts: try again
            _ => {}
        }
    }
    ws.send(Message::text(json!({ "t": "live", "model": cfg.model }).to_string())).map_err(e2s)?;
    Ok(ws)
}

/// Drains whatever the server sent (viewer count, errors) without blocking.
fn pump(cx: &Ctx, ws: &mut Ws) -> R<()> {
    // Not a 1 ms timeout: Windows rounds it up to its timer step, a frame's worth of waiting.
    set_nonblocking(ws, true);
    let r = drain(cx, ws);
    set_nonblocking(ws, false);
    let _ = ws.flush(); // pushes queued pongs
    r
}
fn drain(cx: &Ctx, ws: &mut Ws) -> R<()> {
    loop {
        match ws.read() {
            Ok(Message::Text(t)) => {
                let v: Value = serde_json::from_str(t.as_str()).unwrap_or_default();
                match v["t"].as_str() {
                    Some("viewers") => {
                        (cx.emit)("stream-viewers", json!({ "gen": cx.gen, "n": v["n"] }));
                    }
                    Some("error") => return Err(fatal(v["msg"].as_str().unwrap_or("Ошибка сервера"))),
                    _ => {}
                }
            }
            Ok(Message::Close(Some(f))) if u16::from(f.code) == 4002 => return Err(fatal("Эфир с этого аккаунта запущен в другом месте")),
            Ok(Message::Close(_)) => return Err("Сервер закрыл соединение".into()),
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if e.kind() == ErrorKind::WouldBlock => return Ok(()),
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
    fps: u32,
    /// The last datagram completed a frame (closed it with Blend/Apply).
    applied: bool,
}

/// Index of a bone or blend name, added on first sight. Capped so a stray local sender cannot grow the
/// schema past what the server relays (64 KB per message).
const MAX_SLOTS: usize = 256;
fn slot(names: &mut Vec<String>, n: &str, dirty: &mut bool) -> Option<usize> {
    if let Some(i) = names.iter().position(|x| x == n) {
        return Some(i);
    }
    (names.len() < MAX_SLOTS && n.len() <= 64).then(|| {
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
                let Some(i) = slot(&mut self.bones, n, &mut self.dirty) else { return };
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
                let Some(i) = slot(&mut self.blends, n, &mut self.dirty) else { return };
                if self.bval.len() <= i {
                    self.bval.resize(i + 1, 0.);
                }
                self.bval[i] = *v;
            }
            ("/VMC/Ext/Blend/Apply", _) => self.applied = true,
            _ => {}
        }
    }
    /// A new sender took over: forget the bones and shapes the old one left behind (its stale
    /// hips, fingers or expressions would otherwise keep going out at their last values).
    fn reset(&mut self) {
        *self = Vmc { ver: self.ver, ..Vmc::default() };
    }
    /// The sender went quiet: relax every expression instead of freezing mid-word.
    fn relax(&mut self) {
        self.bval.iter_mut().for_each(|v| *v = 0.);
    }
    fn take_schema(&mut self, fps: u32) -> Option<String> {
        if !self.dirty && (self.fps == fps || self.bones.is_empty()) {
            return None;
        }
        (self.dirty, self.fps) = (false, fps);
        self.ver = self.ver.wrapping_add(1);
        Some(json!({ "t": "schema", "v": self.ver, "bones": self.bones, "blends": self.blends, "meta": { "fps": fps } }).to_string())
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

/// Tracks who sends VMC to the port: two programs at once (e.g. VSeeFace and the built-in webcam
/// tracker) make the avatar jitter; one replacing the other must not inherit its leftovers.
#[derive(Default)]
struct Sources {
    last: Option<(SocketAddr, Instant)>,
    conflict_at: Option<Instant>,
}
#[derive(Debug, PartialEq)]
enum Source {
    Same,
    /// A different sender after a pause: the source was switched.
    Switched,
    /// Two senders interleaving; reported once until it settles.
    Conflict,
}
impl Sources {
    fn packet(&mut self, from: SocketAddr, now: Instant) -> Source {
        match self.last.replace((from, now)) {
            Some((a, t)) if a != from && now - t < Duration::from_millis(500) => {
                if self.conflict_at.replace(now).is_none() { Source::Conflict } else { Source::Same }
            }
            Some((a, _)) if a != from => Source::Switched,
            _ => Source::Same,
        }
    }
    /// Returns true when the packets have come from one place again for 3 s.
    fn settled(&mut self, now: Instant) -> bool {
        self.conflict_at.take_if(|t| now - *t > Duration::from_secs(3)).is_some()
    }
}

/// If a complete frame may go out now, returns the time its slot counts from. A frame may come a quarter of
/// a slot early, and a late one leaves as much credit, so the next one, on time again, is not taken for an early one.
fn pace(slot: Instant, now: Instant, step: Duration) -> Option<Instant> {
    let since = now - slot;
    (since >= step * 3 / 4).then(|| now - since.saturating_sub(step).min(step / 4))
}

fn port_error(port: u16, e: &std::io::Error) -> String {
    match e.kind() {
        ErrorKind::AddrInUse => format!("Порт {port} занят другой программой: закройте её или укажите другой порт на странице «Эфир»"),
        ErrorKind::PermissionDenied => format!("Windows не даёт занять порт {port}: закройте программу, которая его использует, или укажите другой порт на странице «Эфир»"),
        _ => format!("Не удалось открыть порт {port}, укажите другой на странице «Эфир»: {e}"),
    }
}

fn session_vmc(cx: &Ctx, cfg: &StreamCfg, stop: &AtomicBool) -> R<()> {
    let sock = UdpSocket::bind(("127.0.0.1", cfg.vmc_port)).map_err(|e| port_error(cfg.vmc_port, &e))?;
    let mut ws = connect_server(cfg, stop)?;
    let (mut st, mut tx) = (Vmc::default(), Sender::new());
    let mut buf = vec![0u8; 65536];
    let (mut slot, mut tick) = (Instant::now(), Instant::now());
    let mut last_data: Option<Instant> = None;
    let (mut live, mut fresh) = (false, false);
    let mut sources = Sources::default();
    cx.status("waiting", &format!("Ждём данные VMC на порту {} — включите отправку в VSeeFace или веб-камеру на странице «Трекинг»", cfg.vmc_port));
    while !stop.load(Relaxed) {
        let now = Instant::now();
        let fps = FPS.load(Relaxed);
        let step = SECOND / fps;
        // A frame that comes too early goes out only if no other follows: the tracker's last one is neutral.
        let ready = if std::mem::take(&mut fresh) && st.applied { pace(slot, now, step) } else { None };
        if ready.is_none() && now < tick {
            // Block on UDP until the next tick: zero CPU while idle.
            let _ = sock.set_read_timeout(Some((tick - now).max(Duration::from_millis(1))));
            if let Ok((n, from)) = sock.recv_from(&mut buf) {
                if let Ok((_, p)) = rosc::decoder::decode_udp(&buf[..n]) {
                    match sources.packet(from, Instant::now()) {
                        Source::Switched => st.reset(),
                        Source::Conflict => {
                            live = false;
                            cx.status("conflict", &format!("На порт {} шлют две программы сразу — оставьте одну: VSeeFace или веб-камеру Vtubster", cfg.vmc_port));
                        }
                        Source::Same => {}
                    }
                    st.applied = false;
                    st.apply(&p);
                    fresh = true;
                    last_data = Some(Instant::now());
                    if !live && sources.conflict_at.is_none() {
                        live = true;
                        cx.status("live", "В эфире");
                    }
                }
            }
            continue;
        }
        if let Some(t) = ready {
            slot = t;
        }
        // Complete frames set the pace; the timer fills in for senders that close them seldom or never, and for idle work.
        tick = if ready.is_some() { now + step * 3 / 2 } else if tick + step > now { tick + step } else { now + step };
        if let Err(e) = pump(cx, &mut ws) {
            finish(ws);
            return Err(e);
        }
        if sources.settled(now) {
            live = true;
            cx.status("live", "В эфире");
        }
        if live && last_data.is_some_and(|t| now - t > Duration::from_secs(2)) {
            live = false;
            st.relax();
            cx.status("waiting", "Нет данных VMC — проверьте VSeeFace или трекинг с веб-камеры");
        }
        if let Some(s) = st.take_schema(fps) {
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
    let mut ws = connect_server(cfg, stop)?;
    let mut tx = Sender::new();
    let mut params: Vec<(String, f64, f64)> = Vec::new();
    let (mut ver, mut sent_fps) = (0u8, 0);
    let mut state = "";
    while !stop.load(Relaxed) {
        let t0 = Instant::now();
        let fps = FPS.load(Relaxed);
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
            if !same || sent_fps != fps {
                sent_fps = fps;
                params = list
                    .iter()
                    .map(|p| (p["name"].as_str().unwrap_or("").to_string(), p["min"].as_f64().unwrap_or(0.), p["max"].as_f64().unwrap_or(1.)))
                    .collect();
                ver = ver.wrapping_add(1);
                let names: Vec<_> = params.iter().map(|(n, a, b)| json!([n, a, b])).collect();
                ws.send(Message::text(json!({ "t": "schema", "v": ver, "params": names, "meta": { "fps": fps } }).to_string())).map_err(e2s)?;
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
        thread::sleep((SECOND / fps).saturating_sub(t0.elapsed()));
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

    /// Webcam tracker -> loopback UDP -> this receiver: the same path the app uses without VSeeFace.
    #[test]
    fn webcam_tracker_frames_reach_the_stream_packer() {
        let rx = UdpSocket::bind("127.0.0.1:0").unwrap();
        rx.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
        let port = rx.local_addr().unwrap().port();
        let names = ["JawOpen", "EyeBlinkLeft", "JoyFull"];
        // Same JSON shape the webview sends to the vmc_send command.
        let frame = serde_json::from_value(json!({
            "angles": [0.1, 0.4, 0.0],
            "blends": names.iter().map(|n| json!([n, 0.5])).collect::<Vec<_>>(),
            "arms": true, "reverseArms": false
        }))
        .unwrap();
        crate::facelink::vmc_send(frame, 0.1, vec![(port, true)]).unwrap();
        let (mut v, mut buf) = (Vmc::default(), [0u8; 2048]);
        while v.bval.len() < names.len() {
            let n = rx.recv(&mut buf).expect("datagram");
            v.apply(&rosc::decoder::decode_udp(&buf[..n]).unwrap().1);
        }
        assert_eq!(v.bones, ["RightUpperArm", "LeftUpperArm", "Neck", "Head"]);
        assert_eq!(v.blends, names);
        assert_eq!(v.hips, [0.0; 3], "no hips: viewers keep the model's rest height");
        assert_eq!(v.bval[0], 0.5);
        assert_eq!(v.pack().len(), 2 + 12 + 4 * 8 + names.len());
    }

    #[test]
    fn two_vmc_senders_are_reported_once_and_clear() {
        let (a, b): (SocketAddr, SocketAddr) = ("127.0.0.1:50000".parse().unwrap(), "127.0.0.1:50001".parse().unwrap());
        let t0 = Instant::now();
        let mut s = Sources::default();
        assert_eq!(s.packet(a, t0), Source::Same);
        assert_eq!(s.packet(a, t0 + Duration::from_millis(30)), Source::Same, "one sender is fine");
        assert_eq!(s.packet(b, t0 + Duration::from_millis(40)), Source::Conflict, "second sender starts a conflict");
        assert_eq!(s.packet(a, t0 + Duration::from_millis(50)), Source::Same, "reported once");
        assert!(!s.settled(t0 + Duration::from_secs(1)));
        assert!(s.settled(t0 + Duration::from_secs(4)), "clears after 3 s from one place");
        assert_eq!(s.packet(b, t0 + Duration::from_secs(5)), Source::Switched, "a switch after a pause is not a conflict");
    }

    #[test]
    fn switching_source_drops_old_channels_and_silence_relaxes_the_face() {
        let msg = |addr: &str, args: Vec<OscType>| OscPacket::Message(OscMessage { addr: addr.into(), args });
        let mut v = Vmc::default();
        v.apply(&bone("Hips", [0., 0., 0., 1.]));
        v.apply(&msg("/VMC/Ext/Blend/Val", vec![OscType::String("Joy".into()), OscType::Float(0.8)]));
        let old = serde_json::from_str::<Value>(&v.take_schema(30).unwrap()).unwrap()["v"].as_u64().unwrap();
        v.relax();
        assert_eq!(v.bval, [0.0], "silence relaxes expressions");
        v.reset();
        v.apply(&bone("Head", [0., 0., 0., 1.]));
        let s: Value = serde_json::from_str(&v.take_schema(30).unwrap()).unwrap();
        assert_eq!(s["bones"], json!(["Head"]), "VSeeFace leftovers are gone");
        assert_eq!(s["blends"], json!([]));
        assert!(s["v"].as_u64().unwrap() > old, "a new schema version, so viewers remap");
    }

    #[test]
    fn vmc_packs_and_versions_schema() {
        let mut v = Vmc::default();
        let blend = OscPacket::Message(OscMessage { addr: "/VMC/Ext/Blend/Val".into(), args: vec![OscType::String("A".into()), OscType::Float(0.5)] });
        v.apply(&OscPacket::Bundle(OscBundle { timetag: OscTime { seconds: 0, fractional: 0 }, content: vec![bone("Hips", [0., 0., 0., -1.]), blend] }));
        let s: Value = serde_json::from_str(&v.take_schema(30).unwrap()).unwrap();
        assert_eq!(s["v"], 1);
        assert_eq!(s["bones"], json!(["Hips"]));
        assert!(v.take_schema(30).is_none(), "schema only resent on change");
        let f = v.pack();
        assert_eq!(f.len(), 2 + 12 + 8 + 1);
        assert_eq!(&f[..2], &[1, 1]);
        assert_eq!(f32::from_le_bytes(f[6..10].try_into().unwrap()), 1.0); // hips y
        assert_eq!(i16::from_le_bytes(f[20..22].try_into().unwrap()), 32767); // w flipped positive
        assert_eq!(f[22], 128);
        v.apply(&bone("Head", [0., 0., 0., 1.]));
        assert_eq!(serde_json::from_str::<Value>(&v.take_schema(30).unwrap()).unwrap()["v"], 2);
    }

    /// Average rate and longest gap (ms) of what goes out for a source with this period and jitter.
    fn paced(period: f64, jitter: f64, fps: u32) -> (f64, f64) {
        let t0 = Instant::now();
        let (mut slot, mut sent) = (t0, vec![]);
        for i in 1..1000 {
            let at = period * i as f64 + jitter * [0., 1., -1., 0.5, -0.5][i % 5];
            if let Some(t) = pace(slot, t0 + Duration::from_secs_f64(at / 1000.), SECOND / fps) {
                slot = t;
                sent.push(at);
            }
        }
        sent.drain(..5); // one early frame may drop out until the slot has found the source's phase
        let gap = sent.windows(2).map(|w| w[1] - w[0]).fold(0., f64::max);
        ((sent.len() - 1) as f64 * 1000. / (sent[sent.len() - 1] - sent[0]), gap)
    }

    #[test]
    fn frames_go_out_evenly_at_the_chosen_rate() {
        for (period, jitter, fps, rate, gap) in [
            (16., 0., 60, 62.5, 16.1),
            (16., 0., 30, 31.25, 32.1), // every second frame, not a beat of 16 and 48
            (33., 0., 60, 30.3, 33.1),
            (33., 0., 30, 30.3, 33.1),
            (31., 2., 30, 32.3, 34.1), // the webcam tracker at 30
            (20., 0., 30, 33.3, 40.1), // 20 and 40 ms in turn
            (16.7, 3., 60, 59.9, 23.), // no frame lost to jitter
            (33.3, 5., 30, 30., 44.),
        ] {
            let (r, g) = paced(period, jitter, fps);
            assert!((r - rate).abs() < 0.3 && g < gap, "{period} ms ±{jitter} at {fps}: {r:.1} FPS, longest gap {g:.1}");
        }
    }

    /// A running stream with a local WebSocket peer as the server. Returns the peer, a VMC sender, and the way to end it.
    fn streaming() -> (WebSocket<TcpStream>, impl Fn(&OscPacket), impl FnOnce()) {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let udp = UdpSocket::bind("127.0.0.1:0").unwrap();
        let vmc_port = UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let cfg = StreamCfg { server: format!("http://{}", server.local_addr().unwrap()), token: String::new(), model: String::new(), kind: "vrm".into(), vmc_port };
        let stop = Arc::new(AtomicBool::new(false));
        let st = stop.clone();
        let h = thread::spawn(move || session_vmc(&Ctx { emit: Box::new(|_, _| {}), gen: 1, data_dir: PathBuf::new() }, &cfg, &st));
        let (tcp, _) = server.accept().unwrap();
        tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut peer = tungstenite::accept(tcp).unwrap();
        peer.send(Message::text(r#"{"t":"ready"}"#)).unwrap();
        let send = move |p: &OscPacket| { let _ = udp.send_to(&rosc::encoder::encode(p).unwrap(), ("127.0.0.1", vmc_port)); };
        (peer, send, move || { stop.store(true, Relaxed); h.join().unwrap().unwrap(); })
    }

    /// The tracker ends with a neutral frame right after the last one: too early for its slot, but nothing follows it.
    #[test]
    fn the_last_frame_is_not_lost_when_it_comes_early() {
        let (mut peer, send, end) = streaming();
        let frame = |v: f32| send(&OscPacket::Bundle(OscBundle { timetag: OscTime { seconds: 0, fractional: 1 }, content: vec![
            bone("Head", [0., 0., 0., 1.]),
            OscPacket::Message(OscMessage { addr: "/VMC/Ext/Blend/Val".into(), args: vec![OscType::String("JawOpen".into()), OscType::Float(v)] }),
            OscPacket::Message(OscMessage { addr: "/VMC/Ext/Blend/Apply".into(), args: vec![] }),
        ] }));
        let mut shown = |v: f32, again: bool| loop {
            if again {
                frame(v); // Windows may lose a datagram that arrives just when a receive times out
                peer.send(Message::Ping(Default::default())).unwrap();
            }
            if let Message::Binary(b) = peer.read().expect("a frame") {
                if *b.last().unwrap() == (v * 255.) as u8 {
                    return Instant::now();
                }
            }
        };
        let open = shown(1., true);
        frame(0.);
        let late = shown(0., false) - open;
        assert!(late < Duration::from_millis(500), "the open mouth stayed for {late:?}");
        end();
    }

    /// VMC programs may send shapes, and the Apply after them, less often than bones, or stop sending them.
    #[test]
    fn bones_go_on_without_shapes() {
        let (mut peer, send, end) = streaming();
        let apply = OscPacket::Message(OscMessage { addr: "/VMC/Ext/Blend/Apply".into(), args: vec![] });
        for i in 0..60 {
            send(&bone("Head", [0., i as f32 / 100., 0., 1.]));
            if i == 5 {
                send(&apply);
            }
            thread::sleep(Duration::from_millis(16));
        }
        peer.send(Message::Ping(Default::default())).unwrap();
        let mut frames = 0;
        loop {
            match peer.read().unwrap() {
                Message::Binary(_) => frames += 1,
                Message::Pong(_) => break,
                _ => {}
            }
        }
        end();
        assert!(frames > 20, "{frames} frames in a second");
    }

    /// UDP in, a local WebSocket peer as the server: the schema carries the rate and is sent again when it changes.
    #[test]
    fn a_rate_change_reaches_viewers_during_the_stream() {
        let (mut peer, send, end) = streaming();
        let mut schema = |fps: u32| {
            set_stream_fps(fps);
            loop {
                send(&bone("Head", [0., 0., 0., 1.]));
                peer.send(Message::Ping(Default::default())).unwrap(); // a pong comes back even when no frame changes
                if let Message::Text(t) = peer.read().unwrap() {
                    let v: Value = serde_json::from_str(t.as_str()).unwrap();
                    if v["t"] == "schema" {
                        return (v["v"].as_u64().unwrap(), v["meta"]["fps"].as_u64().unwrap());
                    }
                }
            }
        };
        assert_eq!(schema(10), (1, 30), "clamped");
        assert_eq!(schema(60), (2, 60));
        end();
        set_stream_fps(30);
    }

    #[test]
    fn a_taken_port_says_what_to_do_and_a_dead_connection_is_tried_again() {
        let taken = UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = taken.local_addr().unwrap().port();
        let e = port_error(port, &UdpSocket::bind(("127.0.0.1", port)).unwrap_err());
        assert!(e.contains(&port.to_string()) && e.contains("укажите другой порт"), "{e}");
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addrs = [closed, server.local_addr().unwrap()];
        assert_eq!(connect_tcp(&addrs, &AtomicBool::new(false)).unwrap().peer_addr().unwrap(), addrs[1]);
        assert_eq!(connect_tcp(&addrs, &AtomicBool::new(true)).unwrap_err(), "", "«Стоп» ends it without an error");
    }

    #[test]
    fn only_an_expired_session_ends_the_stream_during_sign_in() {
        for (code, is_fatal) in [(4001u16, true), (1012, false)] {
            let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let cfg = StreamCfg { server: format!("http://{}", server.local_addr().unwrap()), token: String::new(), model: String::new(), kind: "vrm".into(), vmc_port: 0 };
            let h = thread::spawn(move || connect_server(&cfg, &AtomicBool::new(false)).err().unwrap());
            let mut peer = tungstenite::accept(server.accept().unwrap().0).unwrap();
            peer.close(Some(tungstenite::protocol::CloseFrame { code: code.into(), reason: "".into() })).unwrap();
            assert_eq!(h.join().unwrap().starts_with(FATAL), is_fatal, "close code {code}");
        }
    }

    /// TLS handshake + WebSocket upgrade against a real https server with a bad token:
    /// must come back as an error, not a panic. AL_TLS_SERVER=https://...
    #[test]
    #[ignore]
    fn wss_connect_does_not_panic() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let cfg = StreamCfg { server: std::env::var("AL_TLS_SERVER").unwrap(), token: "invalid".into(), model: String::new(), kind: "vrm".into(), vmc_port: 0 };
        let e = connect_server(&cfg, &AtomicBool::new(false)).err().expect("bad token must be rejected");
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

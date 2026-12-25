// Built-in webcam tracking (Face Link). The camera image never leaves this process: frames go to the
// worker, and only head angles + expression weights reach Rust, which sends them as VMC over loopback UDP.
import { invoke, isTauri } from '@tauri-apps/api/core';
import { defaults } from './motion.js';

export const VSF_PORT = 39540;
export const linkPort = () => +localStorage.vmcPort || 39539;

function loadPrefs() {
  const base = { ...defaults, toLink: true, toVsf: false, device: '', mic: '', fps: 30, holdFps: true, rate: 30 };
  try { return { ...base, ...JSON.parse(localStorage.facelink || '{}') }; } catch { return base; }
}
export const prefs = loadPrefs();
const usedBefore = prefs.speech109; // the next line sets it for new users too
// 1.0.9: the jaw threshold became a speech-sized dead zone (default 5%), older 10% hid small openings.
if (!prefs.speech109) { prefs.jaw = defaults.jaw; prefs.mouth = defaults.mouth; prefs.speech109 = true; try { localStorage.facelink = JSON.stringify(prefs); } catch {} }
// 1.0.7: gains now act on webcam-sized ranges, so 150-200% from older versions would saturate on noise. Reset once.
if (!prefs.webcamRange) { prefs.brows = defaults.brows; prefs.expr = defaults.expr; prefs.webcamRange = true; try { localStorage.facelink = JSON.stringify(prefs); } catch {} }
// 1.6.0: the nod is right and the tilt follows the turn without switches. Heads that were switched right stay as they are, for VSeeFace alone every head does.
if (!prefs.mirror160) {
  const vsf = prefs.toVsf && !prefs.toLink;
  prefs.invertZ = vsf ? prefs.invertZ === prefs.invertX : prefs.invertX && prefs.invertZ;
  prefs.invertY = vsf && !prefs.invertY;
  if (prefs.autoSens === 150 && prefs.auto === 90) prefs.rate = 60; // «Стримерский», chosen before it had a frame rate
  prefs.mirror160 = true;
  // Up to 1.5.0 a camera that was on when the program was closed kept our short exposure. Which one is not known: the first one opened gets its own back.
  try { if (usedBefore) localStorage.exposureHeld = 'any'; localStorage.facelink = JSON.stringify(prefs); } catch {}
}
export const savePrefs = () => { localStorage.facelink = JSON.stringify(prefs); worker?.postMessage({ t: 'settings', options: prefs }); };

// mode: 'off' | 'loading' | 'camera' | 'demo'
export const state = { mode: 'off', pose: '', fps: 0, camFps: 0, camReal: 0, ms: 0, delegate: '', ui: null, error: '', micNote: '', waiting: false, poses: [], dropBusy: 0, dropRate: 0 };
export const FPS_CHOICES = [15, 30, 60];
export const RATE_CHOICES = [30, 60];
export const pushRate = () => { if (isTauri()) invoke('set_stream_fps', { fps: prefs.rate }).catch(() => {}); };
/** Frame rate of the avatar itself (tracker output, preview, OBS window, stream), whatever the camera delivers. */
export function setRate(n) { prefs.rate = n; savePrefs(); pushRate(); }
/** Exposure (100 µs units, as MediaStreamTrack reports it) that still fits the frame interval, or null when
 *  nothing needs to change. Auto-exposure measured on a real webcam: 62.5 ms per frame, so a promised
 *  30 FPS arrived as 15; manual exposure up to ~31 ms gave a full 30. */
export function exposureFor(settings, caps, fps) {
  if (!caps?.exposureMode?.includes('manual') || !caps.exposureTime || !(settings?.exposureTime > 0)) return null;
  const limit = Math.floor((10000 / fps) * 0.95);
  if (settings.exposureTime <= limit) return null;
  return Math.max(caps.exposureTime.min, Math.min(caps.exposureTime.max, limit));
}
// localStorage.exposureHeld: the camera whose exposure we hold. A camera keeps it after the program ends, so this must outlive us too.
let exposureTimer = null, exposureBusy = false, exposureGaveUp = false;
async function holdExposure() {
  const track = stream?.getVideoTracks()[0];
  if (!track || !prefs.holdFps || exposureBusy || exposureGaveUp) return;
  const t = exposureFor(track.getSettings(), track.getCapabilities?.(), prefs.fps);
  if (t == null) return;
  // Cameras snap the time to their own steps, and some round up (the measured one only takes 2^n s:
  // 31.6 ms became 62.5, 31.25 ms gave 30 FPS). Step down until the camera reports a time that fits.
  const caps = track.getCapabilities(), limit = Math.floor((10000 / prefs.fps) * 0.95);
  exposureBusy = true;
  try {
    localStorage.exposureHeld = track.getSettings().deviceId;
    for (let i = 0, v = t; i < 10; i++, v *= 0.9) {
      await track.applyConstraints({ advanced: [{ exposureMode: 'manual' }, { exposureTime: Math.max(caps.exposureTime.min, v) }] });
      await new Promise((r) => setTimeout(r, 250));
      if (!prefs.holdFps || stream?.getVideoTracks()[0] !== track) return; // handed back meanwhile
      if (track.getSettings().exposureTime <= limit) break;
    }
    if (track.getSettings().exposureTime > limit) { exposureGaveUp = true; await releaseExposure(track); return; } // camera ignores it: stop trying
    state.exposure = Math.round(track.getSettings().exposureTime / 10);
    emit({ fps: state.fps });
  } catch {} finally { exposureBusy = false; }
}
/** Hands exposure back to the camera (also when the option is switched off, or after a crash or quit while it was held). */
export async function releaseExposure(track = stream?.getVideoTracks()[0]) {
  if (!track || !localStorage.exposureHeld || localStorage.exposureHeld !== track.getSettings().deviceId) return;
  state.exposure = 0;
  // The mark stays while holdExposure is at work: it may shorten the time again after this.
  await track.applyConstraints({ advanced: [{ exposureMode: 'continuous' }] }).then(() => { if (!exposureBusy) delete localStorage.exposureHeld; }, () => {});
}
const videoConstraints = () => ({ width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: prefs.fps } });
const reportCamFps = () => { state.camFps = Math.round(stream?.getVideoTracks()[0]?.getSettings().frameRate || 0); emit({ cam: state.camFps }); };

/** Changes the camera frame rate on the fly (no restart); the camera may only offer some rates. */
export async function setFps(n) {
  prefs.fps = n;
  savePrefs();
  const track = stream?.getVideoTracks()[0];
  if (!track) return;
  await track.applyConstraints(videoConstraints()).catch(() => {});
  await releaseExposure(track); // a new rate may allow a longer exposure: let auto settle, then check again
  reportCamFps();
}
const listeners = new Set();
export const subscribe = (fn) => (listeners.add(fn), () => listeners.delete(fn));
const emit = (what) => listeners.forEach((fn) => fn(what));

let worker = null, detector = null, stream = null, reader = null, runId = 0, busy = false, prevSubmit = -1, frames = 0, stamp = 0, sendFailed = false, dropBusy = 0, dropRate = 0, camFrames = 0, msSum = 0, pending = null;

/** Ports the frames go to, or an error text when the choice cannot work. */
export function targets() {
  const out = [];
  if (prefs.toLink) out.push([linkPort(), true]);
  if (prefs.toVsf) out.push([VSF_PORT, false]);
  if (prefs.toLink && prefs.toVsf && linkPort() === VSF_PORT)
    return { error: `Порт приёма Avatar Link совпадает с портом VSeeFace (${VSF_PORT}). Смените его на странице «Эфир».` };
  return { list: out };
}

// Manual winks keep the avatar's own side.
const otherSide = (n) => (n.startsWith('Wink') ? n : n.replace(/^(Left|Right)|(Left|Right)$/, (s) => (s === 'Left' ? 'Right' : 'Left')));
/** The tracker names sides as the person has them; the avatar is their mirror picture, so left and right change places. */
function mirror(out) {
  const bones = Object.fromEntries(out.bones ?? []);
  return {
    ...out,
    blends: Object.fromEntries(Object.keys(out.blends).map((k) => [k, out.blends[otherSide(k)]])),
    bones: out.bones?.map(([n]) => { const [x, y, z, w] = bones[otherSide(n)]; return [n, [x, -y, -z, w]]; }),
  };
}
function onOut(out, time) {
  const avatar = prefs.invertX ? out : mirror(out);
  emit({ frame: avatar });
  const t = targets();
  if (t.error && state.error !== t.error) { state.error = t.error; emit({ status: true }); }
  if (t.error || !t.list.length || !isTauri()) return;
  // VSeeFace gets the sides as tracked.
  Promise.all(t.list.map(([port, full]) => {
    const f = full ? avatar : out;
    return invoke('vmc_send', { frame: { angles: f.angles, blends: Object.entries(f.blends), arms: f.arms, reverseArms: f.reverseArms, bones: f.bones || [] }, time, targets: [[port, full]] });
  }))
    .then(() => { sendFailed = false; })
    .catch((e) => { if (!sendFailed) { sendFailed = true; state.error = 'Не удалось отправить VMC: ' + e; emit({ status: true }); } });
}

const TRACKER = '/facelink/tracker.js'; // classic worker, see scripts/facelink-assets.mjs
function spawn() {
  const id = runId;
  worker = new Worker(TRACKER);
  worker.onerror = (e) => fail(id, 'Трекер не запустился: ' + (e.message || 'ошибка загрузки'));
  worker.onmessage = ({ data: d }) => {
    if (id !== runId) return;
    if (d.error) return fail(id, 'Ошибка трекера: ' + d.error);
    if (d.out) return onOut(d.out, d.time);
    if (d.ui) { state.ui = d.ui; return emit({ ui: d.ui }); }
    if (d.learned) {
      const n = Object.keys(d.learned).length;
      prefs.range = { ...prefs.range, ...d.learned };
      savePrefs();
      state.info = n ? `Диапазон сохранён: ${n} движений лица подстроены под вас.` : 'Движения не замечены — диапазон не изменён. Попробуйте ещё раз, двигая бровями, глазами и губами сильнее.';
      return emit({ status: true });
    }
    if (d.demoEnd) return stop('Тест завершён. Если аватар двигался, вывод настроен.');
    if (d.ready) {
      state.poses = d.poses;
      state.delegate = d.delegate || '';
      state.mode = 'camera';
      worker.postMessage({ t: 'start', options: prefs });
      stamp = performance.now();
      frames = 0;
      emit({ status: true });
      if (stream) read(id);
      return;
    }
    if (d.delegate) { state.delegate = d.delegate; return; } // the tracker restarted itself
    if (d.done) {
      busy = false;
      frames++;
      msSum += d.ms || 0;
      const now = performance.now();
      if (now - stamp >= 1000) {
        const k = 1000 / (now - stamp);
        Object.assign(state, { fps: Math.round(frames * k), camReal: Math.round(camFrames * k), ms: frames ? Math.round(msSum / frames) : 0, dropBusy, dropRate });
        stamp = now; frames = dropBusy = dropRate = camFrames = msSum = 0;
        emit({ fps: state.fps });
      }
      // The freshest frame that arrived while the tracker was busy goes next, without waiting
      // for the camera's next frame (that wait alone halved the rate when a frame took > 1/fps).
      if (pending) { const p = pending; pending = null; detect(p); }
    }
  };
}
/** The second worker looks at the pictures, so that the first one's timer never waits for a detection.
 *  The page starts both: in WebView2 a worker cannot load the app's files for a worker of its own. */
function spawnDetector() {
  const { port1, port2 } = new MessageChannel();
  detector = Object.assign(new Worker(TRACKER, { name: 'detector' }), { onmessage: worker.onmessage, onerror: worker.onerror });
  worker.postMessage({ t: 'detector', port: port1 }, [port1]);
  detector.postMessage({ t: 'init', port: port2 }, [port2]);
}
function detect(image) {
  busy = true;
  prevSubmit = performance.now();
  detector.postMessage({ t: 'image', image, hands: prefs.hands }, [image]);
}

function fail(id, text) {
  if (id === runId) stop(text, true);
}

export function stop(message = '', isError = false) {
  if (worker) {
    // Forward the worker's final neutral frame before letting go of it, so VSeeFace and viewers
    // don't freeze on the last pose and expression.
    const w = worker;
    w.onmessage = ({ data: d }) => { if (d.out) onOut(d.out, d.time); };
    w.postMessage({ t: 'stop' });
    setTimeout(() => w.terminate(), 300);
  }
  runId++;
  stopVoice();
  detector?.terminate();
  worker = detector = null;
  const s = detach();
  releaseExposure(s?.getVideoTracks()[0]).finally(() => s?.getTracks().forEach((t) => t.stop())); // releases the camera
  busy = false;
  pending?.close();
  pending = null;
  Object.assign(state, { mode: 'off', pose: '', fps: 0, camFps: 0, ui: null, waiting: false, micNote: '', error: isError ? message : '', info: isError ? '' : message });
  emit({ status: true });
}

/** Rate limit for camera frames. Cameras deliver unevenly (e.g. 25 / 41 ms at 30 FPS), so a strict
 *  1000/fps gap dropped every other frame and halved processing to 15 FPS. Accept anything past
 *  60% of the interval: a 60 FPS camera at a 30 FPS choice still gets every second frame. */
export const acceptFrame = (now, prev, fps) => now - prev >= (1000 / fps) * 0.6;
// At most the chosen FPS, one frame in flight: the worker never queues stale frames.
function submit(image, id) {
  if (id !== runId || !worker) return image.close();
  if (!acceptFrame(performance.now(), prevSubmit, prefs.fps)) { dropRate++; return image.close(); }
  if (busy) { if (pending) { dropBusy++; pending.close(); } pending = image; return; }
  detect(image);
}

// MediaStreamTrackProcessor is promise-driven, so it keeps reading frames while the window is hidden.
async function read(id) {
  const source = stream, track = source.getVideoTracks()[0];
  const input = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader();
  reader = input;
  still = 0;
  clearInterval(watch);
  // Counts ticks, not time: a page that was frozen or asleep itself does not blame the camera.
  watch = setInterval(() => {
    if (voice?.ctx.state === 'suspended') voice.ctx.resume().catch(() => {});
    if (++still >= 4) lost(id, 'Камера не присылает кадры. Откройте шторку камеры, включите виртуальную камеру или закройте программу, которая её держит.');
  }, 1000);
  try {
    while (stream === source) {
      const { done, value } = await input.read();
      if (done) break;
      still = 0;
      camFrames++;
      if (state.waiting) { Object.assign(state, { waiting: false, error: '', info: 'Камера снова работает.' }); emit({ status: true }); }
      submit(value, id);
    }
  } catch (e) { if (stream === source) lost(id, 'Камера остановилась: ' + e.message + '.'); }
}

// ---------- opening, losing and getting back the camera ----------
const RETRY = [1, 3, 5, 10, 20]; // seconds between attempts; after the last one only a device change starts them again
const OFF = 'Камера отключена.';
let used = null, openedAt = Infinity, tries = 0, still = 0, watch = null, retry = null, opening = 0;
const missing = (e) => e.name === 'NotFoundError' || e.name === 'OverconstrainedError';
/** Opens the chosen device, or the default one when the chosen one is gone: [stream, fellBack]. */
async function openChosen(chosen, get) {
  try { return [await get(chosen), false]; } catch (e) {
    if (!chosen || !missing(e)) throw e;
    return [await get(''), true];
  }
}
// WebView2 remembers a refusal and never asks again: forget it, so the next press shows the question.
const forgetBlock = () => { if (isTauri()) invoke('allow_media').catch(() => {}); };
const getCamera = (device) => navigator.mediaDevices.getUserMedia({ video: { deviceId: device ? { exact: device } : undefined, ...videoConstraints() }, audio: false });
function cameraError(e) {
  if (e.name === 'NotAllowedError') forgetBlock();
  return e.name === 'NotAllowedError' ? 'Доступ к камере запрещён. Нажмите «Включить камеру» ещё раз и разрешите доступ. Если вопрос не появился: «Параметры Windows → Конфиденциальность и защита → Камера» — включите доступ, в том числе для классических приложений.'
    : e.name === 'NotReadableError' ? 'Камера занята или закрыта. Закройте программы, которые её используют (Discord, OBS, браузер, Zoom), и проверьте защиту веб-камеры в антивирусе. В VSeeFace выберите камеру «[OpenSeeFace tracking]» и включите VMC receiver.'
    : e.name === 'AbortError' ? 'Камера не ответила. Откройте шторку камеры, включите виртуальную камеру или переподключите кабель.'
    : missing(e) ? 'Камера не найдена. Проверьте подключение или выберите другую.'
    : 'Не удалось открыть камеру: ' + e.message;
}
/** Takes over a freshly opened camera; frames are read once the tracker is ready. */
function attach(id, source) {
  if (id !== runId) return source.getTracks().forEach((t) => t.stop());
  const track = source.getVideoTracks()[0];
  stream = source;
  used = { id: track.getSettings().deviceId, label: track.label };
  openedAt = performance.now();
  reportCamFps();
  // A camera without automatic exposure was not the one, and the browser refuses to set it: such a mark would never go away.
  if (localStorage.exposureHeld === 'any') localStorage.exposureHeld = track.getCapabilities?.().exposureMode?.includes('continuous') ? used.id : '';
  releaseExposure(track);
  // Auto-exposure settles within a second and follows the light: check now and every 3 s.
  exposureGaveUp = false;
  exposureTimer = setInterval(holdExposure, 3000);
  setTimeout(holdExposure, 1200);
  track.onended = () => { if (stream === source) lost(id, OFF); };
  if (state.mode === 'camera') read(id);
  emit({ devices: true }); // names are known only after the permission
}
function detach() {
  clearInterval(exposureTimer);
  clearInterval(watch);
  clearTimeout(retry);
  reader?.cancel().catch(() => {});
  const s = stream;
  reader = stream = null;
  return s;
}
/** The camera went away or silent while tracking: say so and try to get it back. */
function lost(id, why) {
  if (id !== runId) return;
  detach()?.getTracks().forEach((t) => t.stop());
  if (performance.now() - openedAt > 30000) tries = 0; // it worked: a new problem, not the same one again
  openedAt = Infinity;
  const again = tries < RETRY.length;
  Object.assign(state, { waiting: true, camFps: 0, camReal: 0, fps: 0, info: '', error: why + (again ? ' Подключаю снова…' : ' Когда камера вернётся, трекинг продолжится сам. Если нет — выключите камеру кнопкой и включите снова.') });
  emit({ status: true });
  if (again) retry = setTimeout(() => reopen(id), RETRY[tries++] * 1000);
}
async function reopen(id) {
  if (id !== runId || stream || opening === id) return;
  clearTimeout(retry);
  opening = id;
  try {
    // Another USB port gives the same camera a new id; never switch to a different camera by ourselves.
    const list = await cameras(), cam = list.find((c) => c.id === used.id) || list.find((c) => c.label === used.label);
    if (cam) attach(id, await getCamera(cam.id));
    else lost(id, OFF);
  } catch (e) {
    if (e.name === 'NotAllowedError') fail(id, cameraError(e));
    else lost(id, cameraError(e));
  } finally { if (opening === id) opening = 0; }
}

const devices = async (kind, name) => (await navigator.mediaDevices.enumerateDevices())
  .filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
  .map((d, i) => ({ id: d.deviceId, label: d.label || name + ' ' + (i + 1) }));
export const cameras = () => devices('videoinput', 'Камера');
export const microphones = () => devices('audioinput', 'Микрофон');

// ---------- mouth by voice: the microphone level, never the sound itself, goes to the tracker ----------
// The worklet runs on the audio thread and posts one number (dBFS) per 20 ms straight to the worker.
// A file of its own (not a blob: URL), so the page's Content-Security-Policy can stay script-src 'self'.
const LEVEL = '/level-worklet.js'; // public/: served as is, never inlined as a data: URL
let voice = null, voiceRun = 0;
function stopVoice() {
  voiceRun++;
  voice?.stream.getTracks().forEach((t) => t.stop());
  voice?.ctx.close().catch(() => {});
  voice = null;
}
/** The microphone that should be in use now: the chosen one, or whatever Windows calls the default. */
async function micKey() {
  const list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  return prefs.mic && list.some((d) => d.deviceId === prefs.mic) ? prefs.mic : 'default ' + list.find((d) => d.deviceId === 'default')?.groupId;
}
async function startVoice() {
  stopVoice();
  state.micNote = '';
  if (!prefs.voice || !worker) return;
  const id = ++voiceRun, w = worker;
  try {
    // No auto gain: it would pump the quiet gaps between syllables up and keep the mouth open.
    const [stream, other] = await openChosen(prefs.mic, (mic) => navigator.mediaDevices.getUserMedia({
      audio: { deviceId: mic ? { exact: mic } : undefined, autoGainControl: false, noiseSuppression: true, echoCancellation: false },
    }));
    const key = await micKey();
    if (id !== voiceRun || w !== worker) return stream.getTracks().forEach((t) => t.stop());
    // Nothing is played, so no output device: a missing or exclusively used one would stop the audio thread.
    let ctx;
    try { ctx = new AudioContext({ sinkId: { type: 'none' } }); } catch { ctx = new AudioContext(); }
    voice = { stream, ctx, key };
    await ctx.audioWorklet.addModule(LEVEL);
    if (id !== voiceRun) return;
    const node = new AudioWorkletNode(ctx, 'level', { numberOfOutputs: 0 });
    const ch = new MessageChannel();
    node.port.postMessage(ch.port1, [ch.port1]);
    w.postMessage({ t: 'voice', port: ch.port2 }, [ch.port2]);
    ctx.createMediaStreamSource(stream).connect(node);
    await ctx.resume();
    stream.getAudioTracks()[0].onended = () => {
      if (id !== voiceRun) return;
      stopVoice();
      const run = voiceRun;
      state.micNote = 'Микрофон отключён, рот пока по камере.';
      emit({ status: true });
      setTimeout(() => { if (run === voiceRun) startVoice(); }, 1000);
    };
    if (other) state.micNote = 'Выбранный микрофон не найден, взят микрофон Windows по умолчанию.';
    emit({ status: true });
    emit({ devices: true });
  } catch (e) {
    if (id !== voiceRun) return;
    stopVoice();
    if (e.name === 'NotAllowedError') forgetBlock();
    state.micNote = e.name === 'NotAllowedError' ? 'Доступ к микрофону запрещён, рот пока по камере. Снимите галочку «Открывать рот по голосу», поставьте снова и разрешите доступ. Если вопрос не появился: «Параметры Windows → Конфиденциальность и защита → Микрофон».'
      : missing(e) ? 'Микрофон не найден, рот пока по камере. Подключите микрофон.'
      : e.name === 'NotReadableError' ? 'Микрофон занят другой программой или закрыт антивирусом, рот пока по камере. Закройте программу или выберите другой микрофон.'
      : 'Не удалось открыть микрофон: ' + e.message + '. Рот пока по камере.';
    emit({ status: true });
  }
}
/** Switches the mouth source (or the microphone) on the fly. */
export function voiceChanged() {
  if (state.mode === 'off') return;
  if (prefs.voice) return startVoice();
  stopVoice();
  state.micNote = '';
  emit({ status: true });
}

let changed = null;
// One plug sends several events: act once they settle.
globalThis.navigator?.mediaDevices?.addEventListener('devicechange', () => {
  clearTimeout(changed);
  changed = setTimeout(async () => {
    emit({ devices: true });
    if (state.waiting) { tries = 0; reopen(runId); }
    if (state.mode !== 'off' && prefs.voice && (await micKey()) !== voice?.key) startVoice();
  }, 700);
});

export async function startCamera() {
  if (state.mode !== 'off') return stop();
  const t = targets();
  if (t.error) { state.error = t.error; return emit({ status: true }); }
  if (!('MediaStreamTrackProcessor' in window)) { state.error = 'Этот WebView не поддерживает захват кадров. Обновите Microsoft Edge WebView2.'; return emit({ status: true }); }
  const id = ++runId;
  tries = 0;
  Object.assign(state, { mode: 'loading', error: '', info: '' });
  emit({ status: true });
  try {
    const [source, other] = await openChosen(prefs.device, getCamera);
    attach(id, source);
    if (id !== runId) return;
    if (other) state.info = 'Выбранная камера не найдена, взята основная.';
    spawn();
    spawnDetector();
    startVoice();
  } catch (e) {
    fail(id, cameraError(e));
  }
}

export function startDemo() {
  if (state.mode !== 'off') return;
  const t = targets();
  if (t.error) { state.error = t.error; return emit({ status: true }); }
  runId++;
  spawn();
  Object.assign(state, { mode: 'demo', error: '', info: '' });
  worker.postMessage({ t: 'demo', options: prefs });
  startVoice();
  emit({ status: true });
}

export function learnRange() { state.info = ''; worker?.postMessage({ t: 'learn' }); emit({ status: true }); }
export function forgetRange() { prefs.range = null; savePrefs(); state.info = 'Личный диапазон сброшен — стандартный для веб-камеры.'; emit({ status: true }); }
export function calibrate() { setPose(''); worker?.postMessage({ t: 'calibrate' }); }
export function setPose(name) {
  state.pose = state.pose === name ? '' : name;
  worker?.postMessage({ t: 'pose', name: state.pose });
  emit({ status: true });
}

// ---------- local preview: pack a frame exactly like the stream does (src-tauri/src/stream.rs) ----------
function quat([pitch, yaw, roll], gain) {
  // MediaPipe -> Unity, YXZ (same as the VMC packets built in Rust)
  const [x, y, z] = [-pitch, yaw, -roll].map((v) => v * 0.5 * gain);
  const [a, b, c] = [x, y, z].map(Math.cos), [r, s, t] = [x, y, z].map(Math.sin);
  return [r * b * c + a * s * t, a * s * c - r * b * t, a * b * t - r * s * c, a * b * c + r * s * t];
}
/** Bones of a preview frame: tracked hands replace the fixed arm pose. */
export const previewBones = (out) => (out.bones?.length ? ['Neck', 'Head', ...out.bones.map((b) => b[0])] : ['LeftUpperArm', 'RightUpperArm', 'Neck', 'Head']);
export function previewSchema(names, bones = ['LeftUpperArm', 'RightUpperArm', 'Neck', 'Head']) {
  return { v: 1, bones, blends: names };
}
export function previewFrame(out) {
  const blends = Object.values(out.blends);
  const arm = (dir) => (out.arms ? [0, 0, dir * Math.sin(0.63), Math.cos(0.63)] : [0, 0, 0, 1]);
  const quats = out.bones?.length
    ? [quat(out.angles, 0.21), quat(out.angles, 0.79), ...out.bones.map((b) => b[1])]
    : [arm(1), arm(-1), quat(out.angles, 0.21), quat(out.angles, 0.79)];
  const buf = new ArrayBuffer(14 + quats.length * 8 + blends.length), d = new DataView(buf);
  d.setUint8(0, 1); d.setUint8(1, 1); // hips position stays 0 = keep the model's own rest height
  let o = 14;
  for (const q of quats) {
    const sign = q[3] < 0 ? -1 : 1;
    for (const c of q) { d.setInt16(o, Math.round(Math.max(-1, Math.min(1, c * sign)) * 32767), true); o += 2; }
  }
  for (const v of blends) d.setUint8(o++, Math.round(Math.max(0, Math.min(1, v)) * 255));
  return buf;
}

// Built-in webcam tracking (Face Link). The camera image never leaves this process: frames go to the
// worker, and only head angles + expression weights reach Rust, which sends them as VMC over loopback UDP.
import { invoke, isTauri } from '@tauri-apps/api/core';
import { defaults } from './motion.js';

export const VSF_PORT = 39540;
export const linkPort = () => +localStorage.vmcPort || 39539;

function loadPrefs() {
  const base = { ...defaults, toLink: true, toVsf: false, device: '', mic: '', fps: 30, holdFps: true };
  try { return { ...base, ...JSON.parse(localStorage.facelink || '{}') }; } catch { return base; }
}
export const prefs = loadPrefs();
// 1.0.9: the jaw threshold became a speech-sized dead zone (default 5%), older 10% hid small openings.
if (!prefs.speech109) { prefs.jaw = defaults.jaw; prefs.mouth = defaults.mouth; prefs.speech109 = true; try { localStorage.facelink = JSON.stringify(prefs); } catch {} }
// 1.0.7: gains now act on webcam-sized ranges, so 150-200% from older versions would saturate on noise. Reset once.
if (!prefs.webcamRange) { prefs.brows = defaults.brows; prefs.expr = defaults.expr; prefs.webcamRange = true; try { localStorage.facelink = JSON.stringify(prefs); } catch {} }
export const savePrefs = () => { localStorage.facelink = JSON.stringify(prefs); worker?.postMessage({ t: 'settings', options: prefs }); };

// mode: 'off' | 'loading' | 'camera' | 'demo'
export const state = { mode: 'off', pose: '', fps: 0, camFps: 0, camReal: 0, ms: 0, delegate: '', ui: null, error: '', poses: [], dropBusy: 0, dropRate: 0 };
export const FPS_CHOICES = [15, 30, 60];
/** Exposure (100 µs units, as MediaStreamTrack reports it) that still fits the frame interval, or null when
 *  nothing needs to change. Auto-exposure measured on a real webcam: 62.5 ms per frame, so a promised
 *  30 FPS arrived as 15; manual exposure up to ~31 ms gave a full 30. */
export function exposureFor(settings, caps, fps) {
  if (!caps?.exposureMode?.includes('manual') || !caps.exposureTime || !(settings?.exposureTime > 0)) return null;
  const limit = Math.floor((10000 / fps) * 0.95);
  if (settings.exposureTime <= limit) return null;
  return Math.max(caps.exposureTime.min, Math.min(caps.exposureTime.max, limit));
}
let exposureTimer = null, exposureChanged = false, exposureBusy = false, exposureGaveUp = false;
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
    for (let i = 0, v = t; i < 10; i++, v *= 0.9) {
      await track.applyConstraints({ advanced: [{ exposureMode: 'manual' }, { exposureTime: Math.max(caps.exposureTime.min, v) }] });
      await new Promise((r) => setTimeout(r, 250));
      if (track.getSettings().exposureTime <= limit) break;
    }
    exposureChanged = true;
    if (track.getSettings().exposureTime > limit) { exposureGaveUp = true; await releaseExposure(track); return; } // camera ignores it: stop trying
    state.exposure = Math.round(track.getSettings().exposureTime / 10);
    emit({ fps: state.fps });
  } catch {} finally { exposureBusy = false; }
}
/** Hands exposure back to the camera (also when the option is switched off). */
export async function releaseExposure(track = stream?.getVideoTracks()[0]) {
  if (!exposureChanged || !track) return;
  exposureChanged = false;
  state.exposure = 0;
  await track.applyConstraints({ advanced: [{ exposureMode: 'continuous' }] }).catch(() => {});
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

let worker = null, stream = null, reader = null, runId = 0, busy = false, prevSubmit = -1, frames = 0, stamp = 0, sendFailed = false, dropBusy = 0, dropRate = 0, camFrames = 0, msSum = 0, pending = null;

/** Ports the frames go to, or an error text when the choice cannot work. */
export function targets() {
  const out = [];
  if (prefs.toLink) out.push([linkPort(), true]);
  if (prefs.toVsf) out.push([VSF_PORT, false]);
  if (prefs.toLink && prefs.toVsf && linkPort() === VSF_PORT)
    return { error: `Порт приёма Avatar Link совпадает с портом VSeeFace (${VSF_PORT}). Смените его на странице «Эфир».` };
  return { list: out };
}

function onOut(out, time) {
  emit({ frame: out });
  const t = targets();
  if (t.error && state.error !== t.error) { state.error = t.error; emit({ status: true }); }
  if (t.error || !t.list.length || !isTauri()) return;
  invoke('vmc_send', { frame: { angles: out.angles, blends: Object.entries(out.blends), arms: out.arms, reverseArms: out.reverseArms, bones: out.bones || [] }, time, targets: t.list })
    .then(() => { sendFailed = false; })
    .catch((e) => { if (!sendFailed) { sendFailed = true; state.error = 'Не удалось отправить VMC: ' + e; emit({ status: true }); } });
}

function spawn() {
  const id = runId;
  worker = new Worker('/facelink/tracker.js'); // classic worker, see scripts/facelink-assets.mjs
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
      read(id).catch((e) => fail(id, 'Камера остановилась: ' + e));
      return;
    }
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
      if (pending) { const p = pending; pending = null; busy = true; prevSubmit = now; worker.postMessage({ t: 'image', image: p }, [p]); }
    }
  };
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
  reader?.cancel().catch(() => {});
  reader = null;
  worker = null;
  clearInterval(exposureTimer);
  const s = stream;
  releaseExposure(s?.getVideoTracks()[0]).finally(() => s?.getTracks().forEach((t) => t.stop())); // releases the camera
  stream = null;
  busy = false;
  pending?.close();
  pending = null;
  Object.assign(state, { mode: 'off', pose: '', fps: 0, camFps: 0, ui: null, error: isError ? message : '', info: isError ? '' : message });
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
  busy = true;
  prevSubmit = performance.now();
  worker.postMessage({ t: 'image', image }, [image]);
}

// MediaStreamTrackProcessor is promise-driven, so it keeps reading frames while the window is hidden.
async function read(id) {
  const track = stream.getVideoTracks()[0];
  const input = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader();
  reader = input;
  while (id === runId) {
    const { done, value } = await input.read();
    if (done) break;
    camFrames++;
    submit(value, id);
  }
}

const devices = async (kind, name) => (await navigator.mediaDevices.enumerateDevices())
  .filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
  .map((d, i) => ({ id: d.deviceId, label: d.label || name + ' ' + (i + 1) }));
export const cameras = () => devices('videoinput', 'Камера');
export const microphones = () => devices('audioinput', 'Микрофон');

// ---------- mouth by voice: the microphone level, never the sound itself, goes to the tracker ----------
// The worklet runs on the audio thread and posts one number (dBFS) per 20 ms straight to the worker.
const LEVEL = `registerProcessor('level', class extends AudioWorkletProcessor {
  constructor() { super(); this.sum = 0; this.n = 0; this.port.onmessage = (e) => { this.out = e.data; }; }
  process([input]) {
    const ch = input[0];
    if (ch) { for (let i = 0; i < ch.length; i++) this.sum += ch[i] * ch[i]; this.n += ch.length; }
    if (this.n >= sampleRate / 50) { this.out?.postMessage(10 * Math.log10(this.sum / this.n + 1e-12)); this.sum = 0; this.n = 0; }
    return true;
  }
});`;
let voice = null, voiceRun = 0;
function stopVoice() {
  voiceRun++;
  voice?.stream.getTracks().forEach((t) => t.stop());
  voice?.ctx.close().catch(() => {});
  voice = null;
}
async function startVoice() {
  stopVoice();
  if (!prefs.voice || !worker) return;
  const id = ++voiceRun, w = worker;
  try {
    // No auto gain: it would pump the quiet gaps between syllables up and keep the mouth open.
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: prefs.mic ? { exact: prefs.mic } : undefined, autoGainControl: false, noiseSuppression: true, echoCancellation: false },
    });
    if (id !== voiceRun || w !== worker) return stream.getTracks().forEach((t) => t.stop());
    const ctx = new AudioContext();
    voice = { stream, ctx };
    const url = URL.createObjectURL(new Blob([LEVEL], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    if (id !== voiceRun) return;
    const node = new AudioWorkletNode(ctx, 'level', { numberOfOutputs: 0 });
    const ch = new MessageChannel();
    node.port.postMessage(ch.port1, [ch.port1]);
    w.postMessage({ t: 'voice', port: ch.port2 }, [ch.port2]);
    ctx.createMediaStreamSource(stream).connect(node);
    await ctx.resume();
    stream.getAudioTracks()[0].onended = () => { if (id === voiceRun) { stopVoice(); state.error = 'Микрофон отключён — рот снова по камере.'; emit({ status: true }); } };
  } catch (e) {
    if (id !== voiceRun) return;
    stopVoice();
    state.error = e.name === 'NotAllowedError' ? 'Доступ к микрофону запрещён: «Параметры Windows → Конфиденциальность → Микрофон». Рот пока по камере.'
      : e.name === 'NotFoundError' || e.name === 'OverconstrainedError' ? 'Микрофон не найден. Выберите другой — рот пока по камере.'
      : 'Не удалось открыть микрофон: ' + e.message;
    emit({ status: true });
  }
}
/** Switches the mouth source (or the microphone) on the fly. */
export function voiceChanged() {
  if (state.mode === 'off') return;
  if (prefs.voice) startVoice();
  else stopVoice();
}

export async function startCamera() {
  if (state.mode !== 'off') return stop();
  const t = targets();
  if (t.error) { state.error = t.error; return emit({ status: true }); }
  if (!('MediaStreamTrackProcessor' in window)) { state.error = 'Этот WebView не поддерживает захват кадров. Обновите Microsoft Edge WebView2.'; return emit({ status: true }); }
  const id = ++runId;
  Object.assign(state, { mode: 'loading', error: '', info: '' });
  emit({ status: true });
  try {
    const source = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: prefs.device ? { exact: prefs.device } : undefined, ...videoConstraints() },
      audio: false,
    });
    if (id !== runId) return source.getTracks().forEach((x) => x.stop());
    stream = source;
    reportCamFps();
    // Auto-exposure settles within a second and follows the light: check now and every 3 s.
    clearInterval(exposureTimer);
    exposureGaveUp = false;
    exposureTimer = setInterval(holdExposure, 3000);
    setTimeout(holdExposure, 1200);
    stream.getVideoTracks()[0].onended = () => fail(id, 'Камера отключена.');
    spawn();
    worker.postMessage({ t: 'init' });
    startVoice();
  } catch (e) {
    fail(id, e.name === 'NotAllowedError' ? 'Доступ к камере запрещён. Разрешите его в окне запроса и в «Параметры Windows → Конфиденциальность → Камера».'
      : e.name === 'NotReadableError' ? 'Камера занята другой программой. Если это VSeeFace — выберите в нём камеру «[OpenSeeFace tracking]» и включите VMC receiver.'
      : e.name === 'NotFoundError' || e.name === 'OverconstrainedError' ? 'Камера не найдена. Проверьте подключение или выберите другую.'
      : 'Не удалось открыть камеру: ' + e.message);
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

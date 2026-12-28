// Renderers are loaded on demand so each window only pays for the format it shows.

/** Framing chosen by the streamer: the model point at the window centre (cx, cy) and the visible
 * height (h), all in fractions of the model's height; cy is measured up from the feet. */
export const DEFAULT_VIEW = { cx: 0, cy: 0.5, h: 1.1 };
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
/** Drag moves the framing, the wheel zooms, a double click goes back to reset(). */
export function viewControls(el, get, set, reset) {
  let drag = null;
  el.title = 'Тяните мышью, колесо — масштаб, двойной клик — сброс';
  el.style.cursor = 'grab';
  el.addEventListener('pointerdown', (e) => { if (e.button) return; drag = { x: e.clientX, y: e.clientY, v: get() }; el.setPointerCapture(e.pointerId); });
  el.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const k = drag.v.h / (el.clientHeight || 1); // model heights per pixel
    set(clampView({ ...drag.v, cx: drag.v.cx - (e.clientX - drag.x) * k, cy: drag.v.cy + (e.clientY - drag.y) * k }));
  });
  el.addEventListener('pointerup', () => { drag = null; });
  el.addEventListener('wheel', (e) => { e.preventDefault(); const v = get(); set(clampView({ ...v, h: v.h * (e.deltaY < 0 ? 1 / 1.1 : 1.1) })); }, { passive: false });
  el.addEventListener('dblclick', () => set(reset()));
}
/** Same limits the server enforces. */
export const clampView = (v) => ({ cx: clamp(v.cx, -1, 1), cy: clamp(v.cy, -0.5, 1.5), h: clamp(v.h, 0.1, 2) });

/** Gate for requestAnimationFrame: true when a frame is due. Counts on a time grid instead of from the
 * last frame, so 60 FPS stays 60 on a 75 or 144 Hz screen. */
export function pacer() {
  let base = 0;
  return (now, fps) => {
    const step = 1000 / fps, late = now - base - step;
    if (late < -2) return false;
    base = Math.abs(late) < 1 || late > step ? now : base + step;
    return true;
  };
}

/** How fast a shown value follows the stream, per second: smooth enough to hide network jitter, but syllables and
 * blinks last only 100-200 ms and must not be washed out. ARKit, VRM and Live2D names. */
export const speed = (name) => (/^([aiueo]|aa|ih|ou|ee|oh)$|jawopen|mouth(open|close)|blink|eye[lr]?open/i.test(name.replaceAll('_', '')) ? 60 : 25);

/** How far an expression opens the mouth by itself, as a share of a full JawOpen: its movement along the jaw's, where the
 * jaw moves most (the chin), so a smile that only lifts the corners counts nothing. Both: Map mesh -> [x, y, z, x, y, z ...]. */
export function mouthShare(jaw, pose) {
  const size = (d, i) => d[i] ** 2 + d[i + 1] ** 2 + d[i + 2] ** 2;
  let top = 0, along = 0, whole = 0;
  for (const d of jaw.values()) for (let i = 0; i < d.length; i += 3) top = Math.max(top, size(d, i));
  for (const [mesh, d] of jaw) for (let i = 0, p = pose.get(mesh); i < d.length; i += 3) {
    if (size(d, i) <= top / 4) continue;
    whole += size(d, i);
    if (p) along += d[i] * p[i] + d[i + 1] * p[i + 1] + d[i + 2] * p[i + 2];
  }
  return whole ? clamp(along / whole, 0, 1) : 0;
}

/** Seconds to wait before each attempt to bring a picture back, null = stop and ask the user. The last one is
 * long because Chromium refuses WebGL for 2 minutes after a driver reset. 5 quiet minutes start the count again. */
export function retries() {
  let n = 0, at = -Infinity;
  return (now = performance.now()) => {
    if (now - at > 300_000) n = 0;
    at = now;
    return [1, 3, 10, 30, 125][n++] ?? null;
  };
}

/** Is at least 80x80 of the window r (x, y, w, h) on one of the monitors? All in physical pixels. */
export const onScreen = (r, monitors) => monitors.some(({ position: p, size: s }) =>
  Math.min(r.x + r.w, p.x + s.width) - Math.max(r.x, p.x) >= 80 && Math.min(r.y + r.h, p.y + s.height) - Math.max(r.y, p.y) >= 80);

/** Where a window opens: at its place r, or beside it if one of the windows `taken` already stands there. In physical pixels. */
export function beside(r, taken, monitors) {
  const free = (x) => !taken.some((t) => Math.abs(t.x - x) < r.w / 4 && Math.abs(t.y - r.y) < r.h / 4);
  const seen = (x) => onScreen({ ...r, x: x + r.w / 2 - 40, w: 80 }, monitors); // the middle, where the toolbar is
  if (free(r.x)) return r;
  for (let k = 1; k < 20; k++) for (const x of [r.x - k * r.w, r.x + k * r.w]) if (free(x) && seen(x)) return { ...r, x };
  return r;
}

export const LOST = 'видеокарта перезапустилась. Если повторяется, обновите её драйвер';
/** onLost: called once when the graphics context is gone (driver reset, sleep, GPU switch), not on dispose().
 * maxTexture: small views need no 4096x4096 textures, which take 300-500 MB of graphics memory per VRM view. */
export async function createRenderer(kind, canvas, bytes, onLost, maxTexture = Infinity) {
  // Checked here because PixiJS remembers a failed check of its own until the page reloads.
  const probe = document.createElement('canvas');
  const gl = probe.getContext('webgl2') ?? (kind === 'live2d' && probe.getContext('webgl'));
  if (!gl) throw new Error('нет аппаратного ускорения графики (WebGL). Обновите драйвер видеокарты и перезапустите компьютер');
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  let lost = false, ready = false;
  canvas.addEventListener('webglcontextlost', () => { lost = true; if (ready) onLost?.(); }, { once: true });
  const r = await create(kind, canvas, bytes, maxTexture).catch((e) => { throw lost ? new Error(LOST) : e; });
  const { dispose } = r;
  r.dispose = () => { ready = false; dispose(); };
  if (lost) { r.dispose(); throw new Error(LOST); }
  ready = true;
  return r;
}
async function create(kind, canvas, bytes, maxTexture) {
  if (kind === 'vrm') return (await import('./vrm.js')).createVrm(canvas, bytes, maxTexture);
  if (kind === 'live2d') {
    await loadCore(); // pixi-live2d-display checks for the global runtime at import time
    return (await import('./live2d.js')).createLive2d(canvas, bytes);
  }
  throw new Error('Неизвестный формат модели');
}

/** Renders the model once in its rest pose and returns a PNG blob for the library card. */
export async function makeThumb(kind, bytes) {
  const canvas = document.createElement('canvas');
  canvas.width = 320; canvas.height = 400;
  const r = await createRenderer(kind, canvas, bytes, null, 2048);
  try {
    r.resize(320, 400);
    r.render(1 / 30);
    r.render(1 / 30);
    // Copied right after drawing, before the WebGL buffer is cleared. The renderer draws at the screen's pixel ratio:
    // at 150% the picture of a detailed model would pass the server's 512 KB and be refused.
    const out = new OffscreenCanvas(320, 400);
    out.getContext('2d').drawImage(canvas, 0, 0, 320, 400);
    if ((canvas.getContext('webgl2') ?? canvas.getContext('webgl')).isContextLost()) throw new Error(LOST);
    return await out.convertToBlob({ type: 'image/png' });
  } finally {
    r.dispose();
  }
}

function loadCore() {
  if (window.Live2DCubismCore) return Promise.resolve();
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = '/live2dcubismcore.min.js';
    s.onload = res;
    s.onerror = () => rej(new Error('Не удалось загрузить Live2D Cubism Core'));
    document.head.appendChild(s);
  });
}

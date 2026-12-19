// Renderers are loaded on demand so each window only pays for the format it shows.

/** Framing chosen by the streamer: the model point at the window centre (cx, cy) and the visible
 * height (h), all in fractions of the model's height; cy is measured up from the feet. */
export const DEFAULT_VIEW = { cx: 0, cy: 0.5, h: 1.1 };
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
/** Same limits the server enforces. */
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
export const clampView = (v) => ({ cx: clamp(v.cx, -1, 1), cy: clamp(v.cy, -0.5, 1.5), h: clamp(v.h, 0.1, 2) });
export async function createRenderer(kind, canvas, bytes) {
  if (kind === 'vrm') return (await import('./vrm.js')).createVrm(canvas, bytes);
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
  const r = await createRenderer(kind, canvas, bytes);
  try {
    r.resize(320, 400);
    r.render(1 / 30);
    r.render(1 / 30);
    // toDataURL right after drawing, before the WebGL buffer is cleared.
    return await (await fetch(canvas.toDataURL('image/png'))).blob();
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

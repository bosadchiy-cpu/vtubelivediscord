// Window for OBS ("Window Capture" + "Chroma Key"): the avatar on a solid key colour, driven by the
// built-in webcam tracker. Frames arrive as Tauri events from the main window (facelink/panel.js).
import { listen, emitTo } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getModel } from './api.js';
import { createRenderer, DEFAULT_VIEW } from './render/index.js';
import { previewFrame, previewSchema } from './facelink/index.js';

const VIEWS = { face: { cx: 0, cy: 0.9, h: 0.22 }, shoulders: { cx: 0, cy: 0.84, h: 0.42 }, waist: { cx: 0, cy: 0.74, h: 0.6 }, full: DEFAULT_VIEW };
const q = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const msg = (t) => { $('msg').textContent = t; };

$('bg').value = localStorage.obsBg || '#00ff00';
$('frame').value = localStorage.obsFrame || 'shoulders';
const applyBg = () => { document.body.style.background = $('bg').value; localStorage.obsBg = $('bg').value; };
applyBg();
$('bg').onchange = applyBg;

let r = null, names = '', lastFrame = 0;
const size = () => r?.resize(innerWidth, innerHeight);
addEventListener('resize', size);
$('frame').onchange = () => { localStorage.obsFrame = $('frame').value; r?.setView(VIEWS[$('frame').value]); };

try {
  const bytes = q.get('file') ? await invoke('read_model', { path: q.get('file') }) : await getModel(q.get('hash'));
  const canvas = document.createElement('canvas');
  $('stage').append(canvas);
  r = await createRenderer('vrm', canvas, bytes);
  size();
  r.setView(VIEWS[$('frame').value]);
  msg('Ждём трекинг: включите камеру или тест на странице «Трекинг»');
  emitTo('main', 'obs-ready');
  addEventListener('beforeunload', () => emitTo('main', 'obs-closed'));
} catch (e) {
  msg('Не удалось открыть модель: ' + e.message);
}

listen('obs-frame', ({ payload: out }) => {
  if (!r) return;
  const n = Object.keys(out.blends);
  if (n.join() !== names) { names = n.join(); r.setSchema(previewSchema(n)); }
  r.frame(previewFrame(out));
  if (!lastFrame) msg('');
  lastFrame = performance.now();
});

// 30 FPS is what OBS captures by default; keep rendering between frames so smoothing and hair physics settle.
let last = performance.now();
(function loop(now) {
  requestAnimationFrame(loop);
  if (!r || now - last < 31) return;
  r.render(Math.min((now - last) / 1000, 0.1));
  last = now;
})(last);

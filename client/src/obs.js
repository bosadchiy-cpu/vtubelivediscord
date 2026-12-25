// Window for OBS ("Window Capture" + "Chroma Key"): the avatar on a solid key colour, driven by the
// built-in webcam tracker. Frames arrive as Tauri events from the main window (facelink/panel.js).
import { listen, emitTo } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getModel } from './api.js';
import { createRenderer, DEFAULT_VIEW, clampView, viewControls, pacer, retries, LOST } from './render/index.js';
import { previewFrame, previewSchema, previewBones } from './facelink/index.js';

// Presets are offsets from the head bone (cy in model heights), so every model's face lands in frame.
const OFFSETS = { face: [0.04, 0.22], shoulders: [-0.02, 0.42], waist: [-0.12, 0.6] };
const presetView = (k) => {
  const head = r?.capabilities.head ?? { cx: 0, cy: 0.86 };
  return k === 'full' ? DEFAULT_VIEW : { cx: head.cx, cy: head.cy + (OFFSETS[k] ?? OFFSETS.shoulders)[0], h: (OFFSETS[k] ?? OFFSETS.shoulders)[1] };
};
const currentView = () => { if ($('frame').value === 'custom') try { return JSON.parse(localStorage.obsView); } catch {} return presetView($('frame').value === 'custom' ? 'shoulders' : $('frame').value); };
const q = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const msg = (t) => { $('msg').textContent = t; };

$('bg').value = localStorage.obsBg || '#00ff00';
$('frame').value = localStorage.obsFrame || 'shoulders';
const applyBg = () => { document.body.style.background = $('bg').value; localStorage.obsBg = $('bg').value; };
applyBg();
$('bg').onchange = applyBg;

let r = null, names = '', lastFrame = 0, rate = 30, pause = retries();
const size = () => r?.resize(innerWidth, innerHeight);
addEventListener('resize', size);
$('frame').onchange = () => { localStorage.obsFrame = $('frame').value; r?.setView(currentView()); };
viewControls($('stage'), currentView, (v) => {
  localStorage.obsView = JSON.stringify(v);
  $('frame').value = localStorage.obsFrame = 'custom';
  r?.setView(clampView(v));
}, () => { $('frame').value = localStorage.obsFrame = 'shoulders'; return presetView('shoulders'); });

async function load() {
  names = '';
  lastFrame = 0;
  msg('Загрузка модели…');
  try {
    const bytes = q.get('file') ? await invoke('read_model', { path: q.get('file') }) : await getModel(q.get('hash'));
    const canvas = document.createElement('canvas');
    $('stage').replaceChildren(canvas);
    r = await createRenderer('vrm', canvas, bytes, () => failed(LOST));
    size();
    r.setView(currentView());
    msg('Ждём трекинг: включите камеру или тест на странице «Трекинг»');
    emitTo('main', 'obs-ready');
  } catch (e) {
    failed(e.message ?? e);
  }
}
function failed(text) {
  r?.dispose();
  r = null;
  const wait = pause();
  msg(`Не удалось показать модель: ${text}\n` + (wait ? `Ещё попытка через ${wait} с` : ''));
  if (wait) return setTimeout(load, wait * 1000);
  const b = document.createElement('button');
  b.textContent = 'Повторить';
  b.onclick = () => { pause = retries(); load(); };
  $('msg').append(b);
}
load();
addEventListener('beforeunload', () => emitTo('main', 'obs-closed'));

listen('obs-frame', ({ payload: out }) => {
  rate = out.rate || 30;
  if (!r) return;
  const n = Object.keys(out.blends), bones = previewBones(out), key = n.join() + '|' + bones.join();
  if (key !== names) { names = key; r.setSchema(previewSchema(n, bones)); }
  r.frame(previewFrame(out));
  if (!lastFrame) msg('');
  lastFrame = performance.now();
});

// Keep rendering between frames so smoothing and hair physics settle.
const due = pacer();
let last = performance.now();
(function loop(now) {
  requestAnimationFrame(loop);
  if (!r || !due(now, rate)) return;
  r.render(Math.min((now - last) / 1000, 0.1));
  last = now;
})(last);

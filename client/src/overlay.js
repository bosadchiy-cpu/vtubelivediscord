// Transparent always-on-top window that shows a friend's avatar live.
import { getCurrentWindow, cursorPosition, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { isTauri } from '@tauri-apps/api/core';
import { connect, getModel } from './api.js';
import { createRenderer } from './render/index.js';

// Outside Tauri (plain browser preview) the window controls are skipped.
const win = isTauri() ? getCurrentWindow() : null;
const q = new URLSearchParams(location.search);
let streamer = { id: +q.get('id'), name: q.get('name') };
const stage = document.getElementById('stage');
const msg = document.getElementById('msg');
const show = (t) => { msg.textContent = t; };

// ---------- lock / move / scale ----------
const BASE_W = 360; // logical width shown as 100%
const body = document.body;
const bar = document.getElementById('bar');
const $ = (id) => document.getElementById(id);
let locked = localStorage.overlayLocked === '1';
let geom = null; // outer rect in physical pixels
let ignoring = null;
const setIgnore = (v) => { if (win && v !== ignoring) { ignoring = v; win.setIgnoreCursorEvents(v); } };

function setLocked(v) {
  locked = v;
  localStorage.overlayLocked = v ? '1' : '0';
  body.classList.toggle('unlocked', !v);
  $('move').textContent = v ? '✥' : '📌';
  $('move').title = v ? 'Переместить' : 'Закрепить';
  setIgnore(v); // locked = clicks go through to the desktop
}
setLocked(locked);

const curW = () => (geom ? geom.w / devicePixelRatio : innerWidth);
const updatePct = () => { $('pct').textContent = Math.round((curW() / BASE_W) * 100) + '%'; };

/** Resizes keeping the bottom centre in place, so the avatar stays standing where it was. */
async function scaleTo(logicalW) {
  if (!win || !geom) return;
  const w = Math.round(Math.max(120, Math.min(2400, logicalW)) * devicePixelRatio);
  const h = Math.round((geom.h * w) / geom.w);
  geom = { x: Math.round(geom.x + (geom.w - w) / 2), y: geom.y + geom.h - h, w, h };
  updatePct();
  await win.setPosition(new PhysicalPosition(geom.x, geom.y));
  await win.setSize(new PhysicalSize(w, h));
}
$('minus').onclick = () => scaleTo(curW() / 1.15);
$('plus').onclick = () => scaleTo(curW() * 1.15);
$('pct').onclick = () => scaleTo(BASE_W);
$('move').onclick = () => setLocked(!locked);
$('close').onclick = () => win?.close();
addEventListener('wheel', (e) => scaleTo(curW() * (e.deltaY < 0 ? 1.1 : 1 / 1.1)), { passive: true });

const frame = $('frame');
frame.addEventListener('mousedown', (e) => { if (e.button === 0 && e.target === frame) win?.startDragging(); });
frame.addEventListener('dblclick', () => setLocked(true));
addEventListener('resize', () => { renderer?.resize(innerWidth, innerHeight); updatePct(); });

if (win) {
  listen('overlay-toggle-lock', () => setLocked(!locked));
  listen('overlay-watch', (e) => { streamer = e.payload; ws.send({ t: 'watch', id: streamer.id }); });

  let saveTimer;
  const refreshGeom = async () => {
    const [p, s] = await Promise.all([win.outerPosition(), win.outerSize()]);
    geom = { x: p.x, y: p.y, w: s.width, h: s.height };
    updatePct();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const k = devicePixelRatio;
      localStorage.overlayGeom = JSON.stringify({ x: geom.x / k, y: geom.y / k, w: geom.w / k, h: geom.h / k });
    }, 400);
  };
  refreshGeom();
  win.onMoved(refreshGeom);
  win.onResized(refreshGeom);

  // A click-through window gets no mouse events, so hover is detected by polling the cursor
  // (one cheap IPC call per 100 ms). Only the toolbar itself stops being click-through.
  setInterval(async () => {
    if (!geom) return;
    const c = await cursorPosition();
    const x = c.x - geom.x, y = c.y - geom.y;
    const inside = x >= 0 && y >= 0 && x < geom.w && y < geom.h;
    body.classList.toggle('hover', inside);
    if (!locked) return;
    const r = bar.getBoundingClientRect(), k = devicePixelRatio;
    setIgnore(!(inside && x >= r.left * k && x <= r.right * k && y >= r.top * k && y <= r.bottom * k));
  }, 100);
} else {
  // Plain browser preview: normal hover events work.
  document.addEventListener('mouseenter', () => body.classList.add('hover'));
  document.addEventListener('mouseleave', () => body.classList.remove('hover'));
}

// ---------- stream ----------
let renderer = null, model = null, schema = null, view = null, lastFrame = 0;

async function load(hash, kind) {
  model = hash;
  renderer?.dispose();
  renderer = null;
  stage.replaceChildren(); // fresh canvas: WebGL contexts of different libraries can't share one
  show('Загрузка модели…');
  try {
    const bytes = await getModel(hash, (p) => show(`Загрузка модели… ${Math.round(p * 100)}%`));
    if (model !== hash) return;
    const canvas = document.createElement('canvas');
    stage.appendChild(canvas);
    const r = await createRenderer(kind, canvas, bytes);
    if (model !== hash) return r.dispose();
    renderer = r;
    renderer.resize(innerWidth, innerHeight);
    if (view) renderer.setView(view);
    if (schema) renderer.setSchema(schema);
    show('');
  } catch (e) {
    model = null;
    show('Не удалось открыть модель: ' + e.message);
  }
}

const ws = connect((m) => {
  if (m instanceof ArrayBuffer) { renderer?.frame(m); lastFrame = performance.now(); return; }
  switch (m.t) {
    case 'ready': ws.send({ t: 'watch', id: streamer.id }); show('Подключение…'); break;
    case 'live':
      if (m.model !== model) { schema = null; load(m.model, m.kind); } else show('');
      break;
    case 'schema': schema = m; renderer?.setSchema(m); break;
    case 'view': view = m; renderer?.setView(m); break;
    case 'offline': show(`${streamer.name} сейчас не в эфире`); break;
    case 'error': show(m.msg); break;
    case 'disconnected': show('Переподключение…'); break;
  }
});

// ---------- render loop: capped fps, drops to 5 fps when the stream is idle ----------
const fpsCap = +localStorage.fps || 30;
let last = performance.now();
function loop(now) {
  requestAnimationFrame(loop);
  if (!renderer || document.hidden) return;
  const interval = 1000 / (now - lastFrame > 3000 ? 5 : fpsCap);
  if (now - last < interval - 2) return;
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  renderer.render(dt);
}
requestAnimationFrame(loop);

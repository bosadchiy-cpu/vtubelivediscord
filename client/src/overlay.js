// Transparent always-on-top window that shows a friend's avatar live. One window per friend.
import { getCurrentWindow, availableMonitors, cursorPosition, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window';
import { listen, emit } from '@tauri-apps/api/event';
import { isTauri, invoke } from '@tauri-apps/api/core';
import { connect, getModel } from './api.js';
import { createRenderer, DEFAULT_VIEW, clampView, pacer, retries, onScreen, LOST } from './render/index.js';

// Outside Tauri (plain browser preview) the window controls are skipped.
const win = isTauri() ? getCurrentWindow() : null;
const q = new URLSearchParams(location.search);
const streamer = { id: +q.get('id'), name: q.get('name') };
const stage = document.getElementById('stage');
const msg = document.getElementById('msg');
// Connection and model report separately; without a connection the model's state does not matter.
const said = { link: '', model: '' };
const show = (t, what = 'link') => { said[what] = t; msg.textContent = said.link || said.model; };

// ---------- lock / move / scale ----------
const BASE_W = 360; // logical width shown as 100%
const body = document.body;
const bar = document.getElementById('bar');
const $ = (id) => document.getElementById(id);
let geom = null; // outer rect in physical pixels
let ignoring = null;
const setIgnore = (v) => { if (win && v !== ignoring) { ignoring = v; win.setIgnoreCursorEvents(v); } };

// 'locked': clicks go through to the desktop; 'move': drag the window; 'frame': drag/zoom the avatar inside it
let mode = 'locked';
const HINTS = { move: 'Перетащите окно · колесо — размер окна · двойной клик — готово', frame: 'Тяните аватар · колесо — приблизить · двойной клик — готово' };
function setMode(m) {
  mode = m;
  if (m !== 'frame') localStorage.overlayLocked = m === 'locked' ? '1' : '0';
  body.classList.toggle('unlocked', m === 'move');
  body.classList.toggle('framing', m === 'frame');
  $('hint').textContent = HINTS[m] ?? '';
  $('move').textContent = m === 'move' ? '✔' : '✥';
  $('move').title = m === 'move' ? 'Готово' : 'Переместить окно';
  $('framebtn').textContent = m === 'frame' ? '✔' : '🔍';
  $('framebtn').classList.toggle('on', m === 'frame');
  setIgnore(m === 'locked');
}
setMode(localStorage.overlayLocked === '1' ? 'locked' : 'move');
const setLocked = (v) => setMode(v ? 'locked' : 'move');

// ---------- framing: the streamer's choice, unless the friend set their own ----------
let streamerView = null, myView = null;
const myKey = 'myview:' + streamer.id;
try { myView = JSON.parse(localStorage[myKey]); } catch {}
const effView = () => ({ ...DEFAULT_VIEW, ...(myView ?? streamerView) });
function applyView() {
  renderer?.setView(effView());
  $('reset').hidden = !myView;
}
function setMyView(v) {
  myView = clampView(v);
  localStorage[myKey] = JSON.stringify(myView);
  applyView();
}
$('reset').onclick = () => { myView = null; localStorage.removeItem(myKey); applyView(); };

// ---------- always on top (the Rust side also keeps it above the taskbar), one setting for all avatar windows ----------
let onTop = localStorage.overlayOnTop !== '0';
async function setOnTop(v) {
  onTop = v;
  $('top').classList.toggle('on', v);
  $('top').title = v ? 'Поверх всех окон: вкл' : 'Поверх всех окон: выкл (панель задач и окна закрывают аватар)';
  if (!win) return;
  await win.setAlwaysOnTop(v);
  await invoke('set_on_top', { on: v });
}
setOnTop(onTop);
const toggleTop = () => { localStorage.overlayOnTop = onTop ? '0' : '1'; setOnTop(!onTop); };
$('top').onclick = toggleTop;
addEventListener('storage', () => { if (onTop !== (localStorage.overlayOnTop !== '0')) setOnTop(!onTop); }); // changed in another window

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
$('move').onclick = () => setMode(mode === 'move' ? 'locked' : 'move');
$('framebtn').onclick = () => setMode(mode === 'frame' ? 'locked' : 'frame');
$('close').onclick = () => win?.close();
addEventListener('wheel', (e) => {
  const zoomIn = e.deltaY < 0;
  if (mode === 'frame') { const v = effView(); setMyView({ ...v, h: v.h * (zoomIn ? 1 / 1.1 : 1.1) }); }
  else scaleTo(curW() * (zoomIn ? 1.1 : 1 / 1.1));
}, { passive: true });

const frame = $('frame');
let pan = null;
frame.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target !== frame) return;
  if (mode === 'move') return win?.startDragging();
  pan = { x: e.clientX, y: e.clientY, v: effView() };
  frame.setPointerCapture(e.pointerId);
});
frame.addEventListener('pointermove', (e) => {
  if (!pan) return;
  const k = pan.v.h / innerHeight; // model heights per pixel
  setMyView({ ...pan.v, cx: pan.v.cx - (e.clientX - pan.x) * k, cy: pan.v.cy + (e.clientY - pan.y) * k });
});
frame.addEventListener('pointerup', () => { pan = null; });
frame.addEventListener('dblclick', () => setMode('locked'));
addEventListener('resize', () => { renderer?.resize(innerWidth, innerHeight); updatePct(); });

if (win) {
  // win.listen: a plain listen() also hears what is sent to the other windows.
  // One window decides for all: windows in different states would only swap them.
  win.listen('overlay-toggle-lock', () => emit('overlay-lock', mode !== 'locked'));
  listen('overlay-lock', (e) => setLocked(e.payload));
  win.listen('overlay-toggle-top', toggleTop);
  win.listen('overlay-watch', () => { win.unminimize(); ws.send({ t: 'watch', id: streamer.id }); });

  const geomKey = 'overlayGeom:' + streamer.id;
  let saveTimer;
  const refreshGeom = async () => {
    const [p, s] = await Promise.all([win.outerPosition(), win.outerSize()]);
    if (p.x <= -32000) return; // minimized: not a place
    geom = { x: p.x, y: p.y, w: s.width, h: s.height };
    updatePct();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const k = devicePixelRatio;
      localStorage.overlayGeom = localStorage[geomKey] = JSON.stringify({ x: geom.x / k, y: geom.y / k, w: geom.w / k, h: geom.h / k, rect: geom });
    }, 400);
  };
  // main.js opens the window only near its last place: logical pixels are ambiguous with several monitors.
  const restore = async () => {
    const g = JSON.parse(localStorage[geomKey] ?? localStorage.overlayGeom ?? 'null'), px = (v) => Math.round(v * devicePixelRatio);
    const r = g?.rect ?? (g && { x: px(g.x), y: px(g.y), w: px(g.w), h: px(g.h) }); // no rect: saved by 1.5.0
    if (!r || !onScreen(r, await availableMonitors())) return;
    const at = new PhysicalPosition(r.x, r.y);
    await win.setPosition(at);
    await win.setSize(new PhysicalSize(r.w, r.h));
    await win.setPosition(at); // again: a monitor with another scale resizes and shifts the window
  };
  restore().finally(() => {
    refreshGeom();
    win.onMoved(refreshGeom);
    win.onResized(refreshGeom);
  });

  // A click-through window gets no mouse events, so hover is detected by polling the cursor
  // (one cheap IPC call per 100 ms). Only the toolbar itself stops being click-through.
  setInterval(async () => {
    if (!geom) return;
    const c = await cursorPosition();
    const x = c.x - geom.x, y = c.y - geom.y;
    const inside = x >= 0 && y >= 0 && x < geom.w && y < geom.h;
    body.classList.toggle('hover', inside);
    if (mode !== 'locked') return;
    const r = bar.getBoundingClientRect(), k = devicePixelRatio;
    setIgnore(!(inside && x >= r.left * k && x <= r.right * k && y >= r.top * k && y <= r.bottom * k));
  }, 100);
} else {
  // Plain browser preview: normal hover events work.
  document.addEventListener('mouseenter', () => body.classList.add('hover'));
  document.addEventListener('mouseleave', () => body.classList.remove('hover'));
}

// ---------- stream ----------
let renderer = null, model = null, schema = null, lastFrame = 0, loadRev = 0, pause = null;

// rev, not the hash: A -> B -> A quickly must not leave two canvases or an orphan renderer.
async function load(hash, kind, again = false) {
  if (!again) pause = retries();
  model = hash;
  const rev = ++loadRev;
  const clear = () => {
    renderer?.dispose();
    renderer = null;
    stage.replaceChildren(); // fresh canvas: WebGL contexts of different libraries can't share one
  };
  const failed = (text) => {
    if (rev !== loadRev) return;
    clear();
    model = null; // the next 'live' message starts over
    const wait = pause();
    if (wait) setTimeout(() => rev === loadRev && load(hash, kind, true), wait * 1000);
    $('retry').hidden = !!wait;
    $('retry').onclick = () => load(hash, kind);
    show(`Не удалось показать модель: ${text}\n` + (wait ? `Ещё попытка через ${wait} с` : 'Наведите мышь и нажмите «Повторить»'), 'model');
  };
  clear();
  $('retry').hidden = true;
  show('Загрузка модели…', 'model');
  try {
    const bytes = await getModel(hash, (p) => rev === loadRev && show(`Загрузка модели… ${Math.round(p * 100)}%`, 'model'));
    if (rev !== loadRev) return;
    const canvas = document.createElement('canvas');
    stage.replaceChildren(canvas);
    const r = await createRenderer(kind, canvas, bytes, () => failed(LOST));
    if (rev !== loadRev) return r.dispose();
    renderer = r;
    renderer.resize(innerWidth, innerHeight);
    renderer.setView(effView());
    if (schema) renderer.setSchema(schema);
    show('', 'model');
  } catch (e) {
    failed(e.message);
  }
}

const ws = connect((m) => {
  if (m instanceof ArrayBuffer) { renderer?.frame(m); lastFrame = performance.now(); return; }
  switch (m.t) {
    case 'ready': ws.send({ t: 'watch', id: streamer.id }); show('Подключение…'); break;
    case 'live':
      show('');
      if (m.model !== model) { schema = null; load(m.model, m.kind); }
      break;
    case 'schema': schema = m; renderer?.setSchema(m); break;
    case 'view': streamerView = m; applyView(); break;
    case 'offline': show(`${streamer.name} сейчас не в эфире`); break;
    case 'error': show(m.msg); break;
    case 'disconnected': show('Переподключение…'); break;
  }
});

// ---------- render loop: capped fps, drops to 5 fps when the stream is idle ----------
// The streamer's rate, unless the viewer chose one in the main window's settings.
let myFps = +localStorage.fps;
addEventListener('storage', () => { myFps = +localStorage.fps; });
const due = pacer();
let last = performance.now();
function loop(now) {
  requestAnimationFrame(loop);
  if (!renderer || document.hidden) return;
  if (!due(now, now - lastFrame > 3000 ? 5 : myFps || Math.min(60, Math.max(30, +schema?.meta?.fps || 30)))) return;
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  renderer.render(dt);
}
requestAnimationFrame(loop);

// «Трекинг» page: built once and re-attached on every app render, so live meters and the WebGL
// preview keep their state; updates touch only the affected nodes.
import { invoke, isTauri } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open } from '@tauri-apps/plugin-dialog';
import { h } from '../dom.js';
import { getModel, session } from '../api.js';
import { createRenderer, clampView, viewControls, retries, LOST } from '../render/index.js';
import { buttons, defaults, poses, v3extra } from './motion.js';
import * as FL from './index.js';

const SLIDERS = [
  ['smooth', 'Сглаживание', 100, 'Больше — плавнее, но с задержкой'],
  ['brows', 'Брови: усиление', 200, '100% — как на лице; больше — заметнее, меньше — спокойнее'],
  ['expr', 'Мимика: усиление', 200, 'Рот, щёки, глаза. 100% — как на лице, больше — заметнее'],
  ['auto', 'Авто-эмоции: сила', 100, 'Улыбка с прищуром → радость, нахмуренность → злость и т. д. 0% — выключено'],
  ['autoSens', 'Авто-эмоции: чувствительность', 200, 'Больше — эмоция включается от меньшего движения лица'],
  ['mouth', 'Рот и речь: усиление', 200, 'Открытие рта, губы «О/У», зубы. Больше — рот заметнее при разговоре'],
  ['jaw', 'Порог открытия рта', 35, 'Если рот приоткрывается в тишине — увеличьте'],
  ['head', 'Движение головы', 100, ''],
  ['eyes', 'Движение глаз', 100, ''],
];
const FLAGS = [['hands', 'Трекинг рук и пальцев (веб-камера)'], ['body', 'Трекинг корпуса по голове (веб-камера)'], ['invertX', 'Лево ↔ право наоборот (голова, корпус, глаза, мимика, руки)'], ['invertY', 'Кивок ↕ наоборот'], ['invertZ', 'Наклон наоборот'], ['arms', 'Опустить руки аватара'], ['reverseArms', 'Развернуть руки в VSeeFace, если они подняты']];
const TITLES = { SoftSmileLive: 'Лёгкая улыбка', LaughLive: 'Смех', CuriousLive: 'Интерес', IrritatedLive: 'Раздражение', GloatingLive: 'Злорадство', SuspiciousLive: 'Подозрение', DisapprovalLive: 'Неодобрение', PoutLive: 'Обида', SmirkLiveLeft: 'Ухмылка', SmirkLiveRight: 'Ухмылка', SkepticalLiveLeft: 'Недоверие', SkepticalLiveRight: 'Недоверие', SoftSmile: 'Лёгкая улыбка', Smirk: 'Ухмылка', Curious: 'Интерес', Skeptical: 'Недоверие', Pout: 'Обида', Shy: 'Смущение', Sleepy: 'Сонливость', Peaceful: 'Покой', Panic: 'Испуг', Laugh: 'Смех', WinkLeft: 'Подмигнуть левым', WinkRight: 'Подмигнуть правым', Extra: 'Зажмуриться', JoyFull: 'Радость', AngryFull: 'Злость', SurprisedFull: 'Удивление', FunFull: 'Веселье', SorrowFull: 'Грусть', Yawn: 'Зевок' };
const EMOTIONS = [
  ['soft', 'Лёгкая улыбка', 'слабая улыбка'], ['joy', 'Радость', 'улыбка + щёки + прищур'], ['laugh', 'Смех', 'радость + открытый рот'],
  ['smirkL', 'Ухмылка ←', 'левый уголок выше'], ['smirkR', 'Ухмылка →', 'правый уголок выше'], ['doubtL', 'Недоверие ←', 'левая бровь выше'],
  ['doubtR', 'Недоверие →', 'правая бровь выше'], ['curious', 'Интерес', 'брови вверх + лёгкая улыбка'], ['surprised', 'Удивление', 'брови вверх + глаза шире + рот открыт'],
  ['irritated', 'Раздражение', 'брови вниз'], ['angry', 'Злость', 'брови вниз + нос или верхняя губа вверх'], ['gloating', 'Злорадство', 'брови вниз + улыбка без щёк'],
  ['sorrow', 'Грусть', 'брови домиком подолгу или с уголками вниз, хмурый прищур'], ['suspicious', 'Подозрение', 'прищур + поворот головы'], ['disapproval', 'Неодобрение', 'сжатые губы'],
  ['pout', 'Обида', 'губы трубочкой'], ['yawn', 'Зевок', 'рот широко открыт + глаза прикрыты, дольше полсекунды'],
];
const METERS = { mouth: 'Рот', voice: 'Голос → рот', smile: 'Улыбка', brow: 'Брови ↑', browDown: 'Брови ↓', wide: 'Глаза шире', squint: 'Прищур, щёки', sneer: 'Нос, уголки ↓', lips: 'Губы', blink: 'Моргание', gazeX: 'Взгляд ↔', gazeY: 'Взгляд ↕', autoWeight: 'Авто-эмоция', hands: 'Руки в кадре' };
const PW = 360, PH = 480;
const CALIBRATE = 'Смотрите прямо, рот закрыт, не говорите';
// Head and shoulders, centred on the model's head bone; a dragged / zoomed framing is kept per model.
const autoView = () => { const head = preview.r?.capabilities.head; return { cx: head?.cx ?? 0, cy: (head?.cy ?? 0.86) - 0.02, h: 0.42 }; };
const viewKey = () => 'flView:' + preview.key;
const getView = () => { try { return { ...autoView(), ...JSON.parse(localStorage[viewKey()]) }; } catch { return autoView(); } };
function setPreviewView(v, keep = true) {
  if (keep) localStorage[viewKey()] = JSON.stringify(v); else localStorage.removeItem(viewKey());
  preview.r?.setView(clampView(v));
  preview.r?.render(0);
}

let ctx = null; // { selModel, toast } from main.js
let root = null;
const ui = {};

// ---------- preview: the avatar driven by the same frames that go out ----------
const preview = { key: undefined, rev: 0, r: null, names: '', drawn: 0, pause: retries(), local: localStorage.previewVrm || null };
async function showPreview() {
  const m = ctx.selModel();
  const want = preview.local ? 'file:' + preview.local : m?.kind === 'vrm' ? m.hash : null;
  if (want === preview.key) return;
  const rev = ++preview.rev;
  preview.key = want;
  ui.profile.textContent = '';
  ui.returnModel.hidden = !preview.local;
  preview.r?.dispose();
  preview.r = null;
  preview.names = '';
  if (!want) return ui.preview.replaceChildren(h('span.muted', { style: 'padding:14px;text-align:center' }, m?.kind === 'live2d'
    ? 'В эфире выбрана Live2D-модель. Веб-камера работает только с VRM: для Live2D эфир берёт мимику из VTube Studio.'
    : m ? 'Выберите VRM-модель на странице «Эфир» или откройте файл с диска' : 'Откройте VRM-модель кнопкой «Проверить VRM с диска»'));
  const note = h('span.muted', {}, 'Загрузка модели…');
  ui.preview.replaceChildren(note);
  try {
    const bytes = preview.local ? await invoke('read_model', { path: preview.local }) : await getModel(m.hash, (p) => { note.textContent = `Загрузка модели… ${Math.round(p * 100)}%`; });
    if (rev !== preview.rev) return;
    const canvas = h('canvas');
    const r = await createRenderer('vrm', canvas, bytes, () => broken(rev, LOST), 2048);
    if (rev !== preview.rev) return r.dispose();
    ui.preview.replaceChildren(canvas);
    r.resize(PW, PH);
    preview.r = r;
    r.setView(getView());
    r.render(0);
    FL.prefs.mouths = r.mouths([...poses, ...v3extra.filter((n) => n.endsWith('Manual'))]); // room for speech under the buttons
    FL.savePrefs();
    const c = r.capabilities;
    const source = preview.local ? 'С диска · ' + preview.local.split(/[\\/]/).pop() : 'Модель эфира';
    ui.profile.textContent = source + ' · ARKit ' + c.arkit + '/52 · Взгляд — ' + c.gaze +
      ' · Эмоции ' + c.poses + '/' + poses.length + (c.v3 ? ' · Слои v3 ' + c.v3 + '/' + v3extra.length : '') + (preview.local ? ' · Только превью' : '') +
      (c.v3 && !FL.prefs.mapV3 ? ' · Это модель v3 или новее: включите «расширенную мимику» ниже' : '');
  } catch (e) {
    broken(rev, e.message ?? e);
  }
}
function broken(rev, why) {
  if (rev !== preview.rev) return;
  const wait = preview.pause(), again = () => { preview.key = undefined; showPreview(); };
  ui.preview.replaceChildren(h('span.muted', { style: 'padding:14px;text-align:center' }, `Не удалось показать модель: ${why}. `,
    wait ? `Ещё попытка через ${wait} с` : h('button.btn', { onclick: () => { preview.pause = retries(); again(); } }, 'Повторить')));
  if (wait) setTimeout(() => { if (rev === preview.rev) again(); }, wait * 1000);
}
// A window in the tray or minimised still counts as visible for the page (document.hidden stays false).
let shown = true;
if (isTauri()) setInterval(async () => {
  const w = getCurrentWindow(), was = shown;
  shown = await w.isVisible() && !(await w.isMinimized());
  if (shown && !was && root?.isConnected) refresh(); // what was left out meanwhile
}, 1000);
function drawPreview(out) {
  const r = preview.r;
  if (!r || !ui.preview.isConnected || !shown) return;
  const names = Object.keys(out.blends), bones = FL.previewBones(out), key = names.join() + '|' + bones.join();
  if (key !== preview.names) { preview.names = key; r.setSchema(FL.previewSchema(names, bones)); }
  r.frame(FL.previewFrame(out));
  const now = performance.now();
  // Drawing takes time from the tracker, and that must come first: some 15 drawings a second without a graphics card, 5 for 3 detections on a slow one.
  const pause = FL.state.mode !== 'camera' ? 0 : FL.state.delegate === 'CPU' ? Math.max(50, FL.state.ms) : FL.state.ms > 33 ? FL.state.ms * 0.6 : 0;
  if (now - preview.drawn < pause || !FL.acceptFrame(now, preview.drawn, FL.prefs.rate)) return;
  r.render(Math.min((now - preview.drawn) / 1000, 0.1));
  preview.drawn = now;
}

// ---------- status ----------
function statusText() {
  const s = FL.state, u = s.ui;
  if (s.mode === 'loading') return ['warn', 'Запуск', 'Разрешите доступ к камере · загрузка трекера'];
  if (s.mode === 'demo') return ['live', 'Тест', 'Поворот головы, взгляд, улыбка, моргание, рот, брови'];
  if (s.waiting) return ['warn', 'Жду камеру', 'Трекинг продолжится сам, когда она заработает'];
  if (s.mode === 'camera') {
    if (!u || u.cal) return ['warn', 'Калибровка', !u?.tx ? 'Поместите лицо в центр кадра' : u.wait ? 'Откройте глаза, закройте рот и помолчите' : CALIBRATE];
    if (!u.ok) return ['warn', 'Пауза', 'Лицо вне кадра'];
    if (u.learning > 0 && u.learning < 1) return ['warn', 'Диапазон ' + Math.round(u.learning * 100) + '%', 'Поднимите и нахмурьте брови, широко раскройте глаза, прищурьтесь, улыбнитесь, сморщите нос, надуйте и сожмите губы'];
    return ['live', 'Трекинг', s.pose ? 'Эмоция · ' + (TITLES[s.pose] || s.pose) : 'Мимика по лицу'];
  }
  return ['', 'Выключено', 'Камера выключена'];
}

function targetsHelp() {
  const p = FL.prefs, port = FL.linkPort();
  if (!p.toLink && !p.toVsf) return 'Вывод выключен: аватар двигается только в превью.';
  const lines = [];
  if (p.toLink) lines.push(session.token ? `Vtubster получает мимику сам (порт ${port}). Эфир запускается отдельно на странице «Эфир».` : `Vtubster получает мимику сам (порт ${port}). Чтобы показывать аватар друзьям, войдите в аккаунт: эфир запускается на странице «Эфир».`);
  if (p.toVsf) lines.push(`VSeeFace: Settings → General settings → OSC/VMC → VMC receiver, порт ${FL.VSF_PORT}. Камеру в VSeeFace не выбирайте — её использует Vtubster.`);
  if (p.toLink && p.toVsf) lines.push(`Отправку VMC из VSeeFace (Send data) выключите, иначе на порт ${port} придут два источника.`);
  else if (p.toVsf) lines.push(`Чтобы мимика шла в эфир через VSeeFace, включите в нём Send data на порт ${port}.`);
  return lines.join(' ');
}

function refresh() {
  if (!root) return;
  const s = FL.state, on = s.mode !== 'off';
  const [dot, state, hud] = statusText();
  ui.dot.className = 'dot ' + dot;
  ui.state.textContent = state;
  ui.hud.textContent = hud;
  ui.start.textContent = on && s.mode !== 'demo' ? 'Выключить камеру' : 'Включить камеру';
  ui.start.className = 'btn ' + (on && s.mode !== 'demo' ? '' : 'primary');
  ui.start.disabled = s.mode === 'demo';
  ui.demo.disabled = on;
  ui.cal.disabled = s.mode !== 'camera';
  ui.learn.disabled = s.mode !== 'camera';
  ui.forget.hidden = !FL.prefs.range;
  ui.device.disabled = on;
  ui.v3.querySelector('input').disabled = on;
  for (const b of ui.poses.children) {
    b.disabled = s.mode !== 'camera';
    b.classList.toggle('on', b.dataset.name === s.pose);
  }
  ui.msg.textContent = s.error || s.info || '';
  ui.msg.className = s.error ? 'err' : 'muted';
  ui.help.textContent = targetsHelp();
  ui.linkLabel.textContent = `Vtubster · порт ${FL.linkPort()}`;
  if (!on) ui.sent.textContent = 'Нет потока';
  setMeters(s.ui);
  micInfo();
  fpsInfo();
}
function setMeters(u) {
  for (const k in METERS) {
    const p = Math.round(100 * (u?.[k] || 0)) + '%';
    ui['m' + k].style.width = p;
    ui['v' + k].textContent = p;
  }
  const sc = u?.scores || {}, top = Math.max(0, ...Object.values(sc));
  for (const row of ui.map) {
    const x = sc[row.dataset.k] || 0, p = Math.round(100 * x) + '%';
    row.querySelector('i').style.width = p;
    row.querySelector('output').textContent = p;
    row.classList.toggle('lead', x > 0.05 && x === top);
  }
  ui.vautoWeight.textContent = u?.autoPose ? (TITLES[u.autoPose] || u.autoPose) + ' ' + Math.round(100 * u.autoWeight) + '%' : '—';
}

// The live level, so that a muted or wrong microphone is seen at once.
function micInfo() {
  const s = FL.state, mic = s.ui?.mic;
  ui.micInfo.textContent = !FL.prefs.voice ? ''
    : !mic && s.micNote ? s.micNote
    : !s.ui ? 'Уровень появится, когда включите камеру.'
    : (s.micNote ? s.micNote + ' ' : '') + (mic?.live ? `Микрофон: ${Math.round(mic.db)} дБ` : 'Микрофон молчит, рот пока по камере. Скажите что-нибудь. Если не поможет, включите микрофон или выберите другой.');
}

// ---------- OBS window: the same frames, at the chosen rate ----------
let obsOpen = false, obsSent = 0;
// One after another, like the avatar window in main.js: two quick clicks would open two windows with one label.
let opening = Promise.resolve();
const openObs = () => { opening = opening.then(showObs).catch((e) => ctx.toast('Не удалось открыть окно: ' + (e?.message || e), { error: true })); };
async function showObs() {
  if (!isTauri()) return ctx.toast('Окно для OBS работает только в приложении', { error: true });
  const existing = await WebviewWindow.getByLabel('obs');
  if (existing) { await existing.unminimize(); return existing.setFocus(); }
  const m = ctx.selModel();
  const src = preview.local ? 'file=' + encodeURIComponent(preview.local) : m?.kind === 'vrm' ? 'hash=' + m.hash : null;
  if (!src) return ctx.toast('Сначала откройте VRM-модель в превью', { error: true });
  // The title before 1.7.0: OBS finds a saved source by it, with a new one it may put another window of the program on air.
  const w = new WebviewWindow('obs', { url: 'obs.html?' + src, title: 'Avatar Link — OBS', width: 540, height: 720, resizable: true });
  obsOpen = true;
  w.once('tauri://destroyed', () => { obsOpen = false; });
  await new Promise((resolve, reject) => { w.once('tauri://created', resolve); w.once('tauri://error', (e) => { obsOpen = false; reject(e.payload); }); });
}

FL.pushRate();
if (isTauri()) {
  listen('obs-ready', () => { obsOpen = true; });
  listen('obs-closed', () => { obsOpen = false; });
  WebviewWindow.getByLabel('obs').then((w) => { if (w) obsOpen = true; }); // it outlives a reload of this page
}

FL.subscribe((e) => {
  if (e.frame) {
    const now = performance.now();
    // mode 'off': the neutral frame that ends the tracking must arrive, or the avatar freezes in its last pose.
    if (obsOpen && (FL.state.mode === 'off' || FL.acceptFrame(now, obsSent, FL.prefs.rate))) { obsSent = now; emitTo('obs', 'obs-frame', { ...e.frame, rate: FL.prefs.rate }).catch(() => {}); }
    return drawPreview(e.frame);
  }
  if (!root) return;
  if (e.devices) fillCameras();
  // Every write composes the page, even in the tray. refresh() catches up when the window or this page is back.
  if (!shown || !root.isConnected) return;
  if (e.ui) {
    setMeters(e.ui);
    micInfo();
    const t = FL.targets();
    ui.sent.textContent = e.ui.tx ? (t.list?.length ? 'VMC · отправка' : 'Только превью') : 'Пауза';
    const [dot, state, hud] = statusText();
    ui.dot.className = 'dot ' + dot; ui.state.textContent = state; ui.hud.textContent = hud;
    return;
  }
  if (e.fps != null || e.cam != null) fpsInfo();
  if (e.status) refresh();
});

// Shows what the camera promises vs what actually gets processed, and why they may differ.
function fpsInfo() {
  const s = FL.state, want = FL.prefs.fps;
  if (s.mode !== 'camera') { ui.fps.textContent = '— FPS'; ui.fpsHint.textContent = ''; return; }
  ui.fps.textContent = `Камера ${s.camFps || '—'} к/с (приходит ${s.camReal || '—'}) · обработка ${s.fps || '—'} FPS · ${s.ms || '—'} мс/кадр${s.delegate ? ' · ' + s.delegate : ''}${s.exposure ? ' · выдержка ' + s.exposure + ' мс' : ''}`;
  ui.fpsHint.textContent = s.camFps && s.camFps < want - 1
    ? `Камера не отдаёт ${want} к/с в этом режиме — выберите меньшую частоту или другую камеру.`
    : s.fps && s.camFps && s.fps < s.camFps * 0.75
      ? (s.camReal && s.camReal < s.camFps * 0.75
        ? `Камера обещает ${s.camFps} к/с, а присылает ${s.camReal}. `
          + (!FL.prefs.holdFps ? 'Обычно это от темноты: включите «Держать частоту» или добавьте света.'
            : s.noHold ? 'Укоротить выдержку не получилось. Добавьте света на лицо, выключите «Low light compensation» в программе камеры или выберите меньшую частоту.'
            : s.exposure ? 'Выдержка уже короткая, дело не в ней. Попробуйте другой порт USB или выберите меньшую частоту.'
            : 'Проверяю выдержку…')
        : s.ms > 1000 / s.camFps
          ? `Трекер тратит ${s.ms} мс на кадр — больше, чем есть между кадрами. Закройте тяжёлые программы или выберите меньшую частоту.`
          : 'Компьютер не успевает забирать кадры. Закройте тяжёлые программы или выберите меньшую частоту.')
      : '';
}

async function fillCameras() {
  const fill = (el, list, chosen) => {
    el.replaceChildren(el.options[0], ...list.map((c) => h('option', { value: c.id }, c.label)));
    el.value = list.some((c) => c.id === chosen) ? chosen : '';
  };
  try { fill(ui.device, await FL.cameras(), FL.prefs.device); } catch {}
  try { fill(ui.mic, await FL.microphones(), FL.prefs.mic); } catch {}
}

function rebuild() {
  const fresh = build();
  root.replaceWith(fresh);
  root = fresh;
  preview.key = undefined;
  showPreview();
  refresh();
  fillCameras();
}
function build() {
  const p = FL.prefs;
  const knob = ([k, label, max, hint]) => {
    const out = h('output', {}, p[k] + '%');
    return h('label.field', {}, h('span.muted', {}, label, ' · ', out),
      h('input', { type: 'range', min: 0, max, value: p[k], title: hint, oninput: (e) => { p[k] = +e.target.value; out.textContent = p[k] + '%'; FL.savePrefs(); } }));
  };
  const check = (k, label, extra) => h('label.check', {}, h('input', { type: 'checkbox', checked: p[k], onchange: (e) => { p[k] = e.target.checked; FL.savePrefs(); extra?.(); refresh(); } }), ' ', label);

  ui.dot = h('span.dot');
  ui.state = h('b', {}, '');
  ui.hud = h('span.muted', {}, '');
  ui.fps = h('span.muted', {}, '— FPS');
  ui.fpsHint = h('span.muted', { style: 'font-size:12px' }, '');
  const choice = (label, list, value, set) => h('div.seg', { role: 'radiogroup', 'aria-label': label }, list.map((n) => h('button', {
    class: value === n ? 'on' : '', role: 'radio', 'aria-checked': String(value === n),
    onclick: ({ currentTarget: on }) => { for (const b of on.parentNode.children) { b.classList.toggle('on', b === on); b.setAttribute('aria-checked', String(b === on)); } set(n); },
  }, n + ' FPS')));
  ui.sent = h('span.muted', {}, 'Нет потока');
  ui.preview = h('div.preview.fl-preview');
  viewControls(ui.preview, getView, setPreviewView, () => (localStorage.removeItem(viewKey()), autoView()));
  ui.profile = h('p.muted', { style: 'font-size:12px;overflow-wrap:anywhere', role: 'status' });
  ui.returnModel = h('button.btn', { hidden: true, onclick: () => { preview.local = null; localStorage.removeItem('previewVrm'); showPreview(); } }, 'Вернуться к модели эфира');
  ui.start = h('button.btn.primary', { onclick: () => FL.startCamera() }, 'Включить камеру');
  ui.cal = h('button.btn', { onclick: () => FL.calibrate(), title: 'Две секунды: ' + CALIBRATE.toLowerCase() }, 'Калибровка');
  ui.learn = h('button.btn', { onclick: () => FL.learnRange(), title: '8 секунд: покажите все движения лица в полную силу — трекер подстроит чувствительность под вас' }, 'Мой диапазон');
  ui.forget = h('button.btn', { onclick: () => FL.forgetRange(), title: 'Вернуть стандартный диапазон для веб-камеры' }, 'Сбросить диапазон');
  ui.demo = h('button.btn', { onclick: () => FL.startDemo(), title: '6 секунд тестовых движений без камеры' }, '▷ Тест без камеры');
  ui.device = h('select.input', { onchange: (e) => { p.device = e.target.value; FL.savePrefs(); } }, h('option', { value: '' }, 'Основная камера'));
  ui.mic = h('select.input', { onchange: (e) => { p.mic = e.target.value; FL.savePrefs(); FL.voiceChanged(); } }, h('option', { value: '' }, 'Микрофон Windows по умолчанию'));
  ui.micInfo = h('p.muted', { style: 'font-size:12px;margin:-8px 0 10px' }, '');
  ui.msg = h('p.muted', { role: 'status' }, '');
  ui.help = h('p.muted', { style: 'font-size:12px' }, '');
  ui.linkLabel = h('span', {}, '');
  ui.poses = h('div.presets', {}, ['', ...buttons].map((name) => h('button.btn', { 'data-name': name, onclick: () => FL.setPose(name) }, name ? TITLES[name] || name : 'По лицу')));
  ui.poses.children[0].dataset.name = '';

  const meters = h('div.fl-meters', {}, Object.entries(METERS).map(([k, label]) => {
    ui['v' + k] = h('output', {}, '0%');
    ui['m' + k] = h('i');
    return h('div', {}, h('span.muted', {}, label, ' ', ui['v' + k]), h('div.progress', {}, ui['m' + k]));
  }));

  const sliders = h('div', {}, SLIDERS.map(knob));
  const preset = (sens, strength, fps) => { Object.assign(p, { autoSens: sens, auto: strength }); FL.setRate(fps); rebuild(); };
  const reset = h('button.btn', { onclick: () => { Object.assign(p, defaults, { range: p.range, mouths: p.mouths }); FL.savePrefs(); FL.voiceChanged(); rebuild(); } }, 'Сбросить');

  return h('div.fl', {},
    h('div.page-head', {}, h('h1', {}, 'Трекинг лица'), h('span.muted', {}, 'Веб-камера на этом ПК · MediaPipe · видео никуда не отправляется')),
    h('div.fl-grid', {},
      h('div', {},
        h('div.panel', {},
          h('div.fl-stage', {},
            ui.preview,
            h('div.fl-side', {},
              h('div.status', {}, ui.dot, ui.state), ui.hud, ui.fps, ui.sent,
              h('div.fl-buttons', {}, ui.start, ui.cal, ui.learn, ui.forget, ui.demo),
              h('label.field', {}, h('span.muted', {}, 'Камера'), ui.device),
              h('div.field', {}, h('span.muted', {}, 'Частота камеры · меняется на лету'), choice('Частота камеры', FL.FPS_CHOICES, p.fps, FL.setFps)),
              ui.fpsHint,
              check('holdFps', 'Держать частоту: укорачивать выдержку камеры', () => { if (!FL.prefs.holdFps) FL.releaseExposure(); }),
              h('button.btn', { onclick: async () => {
                if (!isTauri()) return ctx.toast('Открыть файл можно только в приложении', { error: true });
                const path = await open({ multiple: false, filters: [{ name: 'VRM', extensions: ['vrm'] }] }).catch(() => null);
                if (path) { preview.key = null; preview.local = path; localStorage.previewVrm = path; showPreview(); }
              } }, 'Проверить VRM с диска'),
              h('span.muted', { style: 'font-size:12px' }, 'Файл не загружается на сервер'),
              h('button.btn', { onclick: openObs, title: 'Окно с аватаром на зелёном фоне' }, 'Окно для OBS'),
              h('span.muted', { style: 'font-size:12px' }, 'В OBS: «Захват окна», метод захвата «Windows 10 (1903 и выше)», фильтр «Хромакей». Окно не сворачивайте.'))),
          ui.profile, ui.returnModel, ui.msg),
        h('h2', {}, 'Сигналы'),
        h('div.panel', {}, meters),
        h('h2', {}, 'Карта выражений'),
        h('p.muted', { style: 'font-size:12px;margin-top:-4px' }, 'Сколько каждое сочетание набирает прямо сейчас. Эмоция включается, когда её полоса заметно выше остальных; порог двигает «Чувствительность».'),
        h('div.panel.fl-meters', {}, ui.map = EMOTIONS.map(([k, title, recipe]) => {
          const bar = h('i', { style: 'width:0' }), out = h('output', {}, '0%');
          return h('div', { 'data-k': k, title: recipe }, h('span.muted', {}, title, ' ', out), h('div.progress', {}, bar), h('span.muted', { style: 'font-size:11px' }, recipe));
        }))),
      h('div', {},
        h('h2', {}, 'Куда отправлять'),
        h('div.panel', {},
          check('toLink', ui.linkLabel),
          check('toVsf', `VSeeFace · 127.0.0.1:${FL.VSF_PORT}`),
          ui.help),
        h('h2', {}, 'Профиль модели'),
        h('div.panel', {}, ui.v3 = check('mapV3', 'Модель Avatar Link v3 и новее · расширенная мимика (100 каналов)', () => { preview.key = undefined; showPreview(); }),
          h('p.muted', { style: 'font-size:12px;margin:4px 0 0' }, 'Включайте, только если Avatar Link v3, v4 или v5 стоит и в превью, и у получателя (VSeeFace, эфир). Меняется при выключенной камере.')),
        h('h2', {}, 'Рот при речи'),
        h('div.panel', {}, check('voice', 'Открывать рот по голосу (микрофон) в дополнение к камере', () => FL.voiceChanged()),
          h('label.field', {}, h('span.muted', {}, 'Микрофон'), ui.mic), ui.micInfo,
          h('p.muted', { style: 'font-size:12px;margin:4px 0 0' }, 'Громкая речь открывает рот шире, чем видит камера; громкость сама подстраивается под микрофон и шум комнаты. Рот, открытый на камере, открыт и у аватара, даже если микрофон ничего не слышит. Губы, улыбка и эмоции остаются по камере. Когда лицо хорошо видно, по одной камере рот точнее. Ползунки «Рот и речь» и «Порог» работают и здесь. Звук никуда не передаётся. Без наушников рот откроет и звук из колонок.')),
        h('h2', {}, 'Плавность и мимика'),
        h('div.panel', {}, h('div.seg', { style: 'margin-bottom:10px' },
          h('button', { onclick: () => preset(100, 60, 30), title: 'Чувствительность авто-эмоций 100%, сила 60%, плавность 30 FPS' }, 'Обычный'),
          h('button', { onclick: () => preset(150, 90, 60), title: 'Чувствительность авто-эмоций 150%, сила 90%, плавность 60 FPS' }, 'Стримерский')),
          h('div.field', {}, h('span.muted', {}, 'Плавность аватара'), choice('Плавность аватара', FL.RATE_CHOICES, p.rate, FL.setRate),
            h('span.muted', { style: 'font-size:12px' }, 'Аватар двигается с этой частотой, даже если камера даёт меньше кадров.')), sliders, h('div', { style: 'display:flex;justify-content:space-between;align-items:center' }, h('span.muted', { style: 'font-size:12px' }, 'Меняется сразу, без перезапуска'), reset)),
        h('h2', {}, 'Ориентация'),
        h('div.panel.fl-flags', {}, FLAGS.map(([k, label]) => check(k, label)),
          h('p.muted', { style: 'font-size:12px;margin:4px 0 0' }, 'Без «наоборот» аватар повторяет вас как зеркало. В VSeeFace «Лево ↔ право» меняет только голову, а корпус туда не передаётся.')))),
    h('h2', {}, 'Ручные эмоции'),
    h('p.muted', { style: 'font-size:12px;margin-top:-4px' }, 'Плавно сменяют мимику по лицу, пока выбраны. Повторный клик — обратно к лицу. Без ARKit-форм в модели работают Радость, Злость, Грусть, Веселье и Удивление.'),
    ui.poses,
    h('p.muted', { style: 'font-size:12px;margin-top:18px' }, 'Обработка на этом ПК: в сеть уходят только повороты головы, корпуса и рук и веса мимики, и только когда идёт эфир. Видео и звук не передаются.'));
}

export function trackingPage(c) {
  ctx = c;
  if (!root) root = build();
  refresh();
  showPreview();
  fillCameras();
  return root;
}

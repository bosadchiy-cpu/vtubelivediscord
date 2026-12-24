// «Трекинг» page: built once and re-attached on every app render, so live meters and the WebGL
// preview keep their state; updates touch only the affected nodes.
import { invoke, isTauri } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { open } from '@tauri-apps/plugin-dialog';
import { h } from '../dom.js';
import { getModel, session } from '../api.js';
import { createRenderer, clampView, viewControls } from '../render/index.js';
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
const FLAGS = [['hands', 'Трекинг рук и пальцев (веб-камера)'], ['invertX', 'Поворот ↔ наоборот'], ['invertY', 'Кивок ↕ наоборот'], ['invertZ', 'Наклон наоборот'], ['arms', 'Опустить руки аватара'], ['reverseArms', 'Развернуть руки в VSeeFace, если они подняты']];
const TITLES = { SoftSmileLive: 'Лёгкая улыбка', LaughLive: 'Смех', CuriousLive: 'Интерес', IrritatedLive: 'Раздражение', GloatingLive: 'Злорадство', SuspiciousLive: 'Подозрение', DisapprovalLive: 'Неодобрение', PoutLive: 'Обида', SmirkLiveLeft: 'Ухмылка', SmirkLiveRight: 'Ухмылка', SkepticalLiveLeft: 'Недоверие', SkepticalLiveRight: 'Недоверие', SoftSmile: 'Лёгкая улыбка', Smirk: 'Ухмылка', Curious: 'Интерес', Skeptical: 'Недоверие', Pout: 'Обида', Shy: 'Смущение', Sleepy: 'Сонливость', Peaceful: 'Покой', Panic: 'Испуг', Laugh: 'Смех', WinkLeft: 'Подмигнуть левым', WinkRight: 'Подмигнуть правым', Extra: 'Зажмуриться', JoyFull: 'Радость', AngryFull: 'Злость', SurprisedFull: 'Удивление', FunFull: 'Веселье', SorrowFull: 'Грусть', Yawn: 'Зевок' };
const EMOTIONS = [
  ['soft', 'Лёгкая улыбка', 'слабая улыбка'], ['joy', 'Радость', 'улыбка + щёки + прищур'], ['laugh', 'Смех', 'радость + открытый рот'],
  ['smirkL', 'Ухмылка ←', 'левый уголок выше'], ['smirkR', 'Ухмылка →', 'правый уголок выше'], ['doubtL', 'Недоверие ←', 'левая бровь выше'],
  ['doubtR', 'Недоверие →', 'правая бровь выше'], ['curious', 'Интерес', 'брови вверх + лёгкая улыбка'], ['surprised', 'Удивление', 'брови вверх + глаза шире + рот открыт'],
  ['irritated', 'Раздражение', 'брови вниз'], ['angry', 'Злость', 'брови вниз + нос'], ['gloating', 'Злорадство', 'брови вниз + улыбка без щёк'],
  ['sorrow', 'Грусть', 'брови домиком + уголки вниз'], ['suspicious', 'Подозрение', 'прищур + поворот головы'], ['disapproval', 'Неодобрение', 'сжатые губы'],
  ['pout', 'Обида', 'губы трубочкой'], ['yawn', 'Зевок', 'рот широко открыт + глаза прикрыты, дольше полсекунды'],
];
const METERS = { mouth: 'Рот', voice: 'Голос → рот', smile: 'Улыбка', brow: 'Брови ↑', browDown: 'Брови ↓', wide: 'Глаза шире', squint: 'Прищур, щёки', sneer: 'Нос, уголки ↓', lips: 'Губы', blink: 'Моргание', gazeX: 'Взгляд ↔', gazeY: 'Взгляд ↕', autoWeight: 'Авто-эмоция', hands: 'Руки в кадре' };
const PW = 360, PH = 480;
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
const preview = { key: undefined, rev: 0, r: null, names: '', drawn: 0, local: localStorage.previewVrm || null };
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
  ui.preview.replaceChildren(h('span.muted', {}, 'Загрузка модели…'));
  try {
    const bytes = preview.local ? await invoke('read_model', { path: preview.local }) : await getModel(m.hash);
    if (rev !== preview.rev) return;
    const canvas = h('canvas');
    const r = await createRenderer('vrm', canvas, bytes);
    if (rev !== preview.rev) return r.dispose();
    ui.preview.replaceChildren(canvas);
    r.resize(PW, PH);
    preview.r = r;
    r.setView(getView());
    r.render(0);
    const c = r.capabilities;
    const source = preview.local ? 'С диска · ' + preview.local.split(/[\\/]/).pop() : 'Модель эфира';
    ui.profile.textContent = source + ' · ARKit ' + c.arkit + '/52 · Взгляд — ' + c.gaze +
      ' · Эмоции ' + c.poses + '/' + poses.length + (c.v3 ? ' · Слои v3 ' + c.v3 + '/' + v3extra.length : '') + (preview.local ? ' · Только превью' : '') +
      (c.v3 && !FL.prefs.mapV3 ? ' · Это модель v3 или новее: включите «расширенную мимику» ниже' : '');
  } catch (e) {
    if (rev === preview.rev) ui.preview.replaceChildren(h('span.muted', {}, 'Не удалось открыть модель: ' + e.message));
  }
}
function drawPreview(out) {
  const r = preview.r;
  if (!r || !ui.preview.isConnected || document.hidden) return;
  const names = Object.keys(out.blends), bones = FL.previewBones(out), key = names.join() + '|' + bones.join();
  if (key !== preview.names) { preview.names = key; r.setSchema(FL.previewSchema(names, bones)); }
  r.frame(FL.previewFrame(out));
  const now = performance.now();
  if (now - preview.drawn < 33) return; // 30 FPS is plenty for a check
  r.render(Math.min((now - preview.drawn) / 1000, 0.1));
  preview.drawn = now;
}

// ---------- status ----------
function statusText() {
  const s = FL.state, u = s.ui;
  if (s.mode === 'loading') return ['warn', 'Запуск', 'Разрешите доступ к камере · загрузка трекера'];
  if (s.mode === 'demo') return ['live', 'Тест', 'Поворот головы, взгляд, улыбка, моргание, рот, брови'];
  if (s.mode === 'camera') {
    if (!u || u.cal) return ['warn', 'Калибровка', !u?.tx ? 'Поместите лицо в центр кадра' : u.wait ? 'Откройте глаза и расслабьте рот' : 'Смотрите прямо · рот закрыт'];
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
  if (p.toLink) lines.push(session.token ? `Avatar Link получает мимику сам (порт ${port}). Эфир запускается отдельно на странице «Эфир».` : `Avatar Link получает мимику сам (порт ${port}). Чтобы показывать аватар друзьям, войдите в аккаунт: эфир запускается на странице «Эфир».`);
  if (p.toVsf) lines.push(`VSeeFace: Settings → General settings → OSC/VMC → VMC receiver, порт ${FL.VSF_PORT}. Камеру в VSeeFace не выбирайте — её использует Avatar Link.`);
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
  ui.linkLabel.textContent = `Avatar Link · порт ${FL.linkPort()}`;
  if (!on) { ui.sent.textContent = 'Нет потока'; setMeters(null); }
  fpsInfo();
}
function setMeters(u) {
  for (const k in METERS) {
    const p = Math.round(100 * (u?.[k] || 0)) + '%';
    ui['m' + k].style.width = p;
    ui['v' + k].textContent = p;
  }
}

// ---------- OBS window: the same frames, 30 per second ----------
let obsOpen = false, obsSent = 0;
async function openObs() {
  if (!isTauri()) return ctx.toast('Окно для OBS работает только в приложении', { error: true });
  const existing = await WebviewWindow.getByLabel('obs');
  if (existing) return existing.setFocus();
  const m = ctx.selModel();
  const src = preview.local ? 'file=' + encodeURIComponent(preview.local) : m?.kind === 'vrm' ? 'hash=' + m.hash : null;
  if (!src) return ctx.toast('Сначала откройте VRM-модель в превью', { error: true });
  const w = new WebviewWindow('obs', { url: 'obs.html?' + src, title: 'Avatar Link — OBS', width: 540, height: 720, resizable: true });
  obsOpen = true;
  w.once('tauri://destroyed', () => { obsOpen = false; });
  w.once('tauri://error', (e) => { obsOpen = false; ctx.toast('Не удалось открыть окно: ' + e.payload, { error: true }); });
}

if (isTauri()) {
  listen('obs-ready', () => { obsOpen = true; });
  listen('obs-closed', () => { obsOpen = false; });
}

FL.subscribe((e) => {
  if (e.frame) {
    const now = performance.now();
    if (obsOpen && now - obsSent >= 33) { obsSent = now; emitTo('obs', 'obs-frame', e.frame).catch(() => {}); }
    return drawPreview(e.frame);
  }
  if (!root) return;
  if (e.ui) {
    setMeters(e.ui);
    const sc = e.ui.scores || {}, top = Math.max(0, ...Object.values(sc));
    for (const row of ui.map) {
      const x = sc[row.dataset.k] || 0, p = Math.round(100 * x) + '%';
      row.querySelector('i').style.width = p;
      row.querySelector('output').textContent = p;
      row.classList.toggle('lead', x > 0.05 && x === top);
    }
    ui.vautoWeight.textContent = e.ui.autoPose ? (TITLES[e.ui.autoPose] || e.ui.autoPose) + ' ' + Math.round(100 * e.ui.autoWeight) + '%' : '—';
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
        ? `Камера обещает ${s.camFps} к/с, а присылает ${s.camReal}. Это настройка самой камеры: выключите «Low light compensation» / автоэкспозицию с приоритетом выдержки (Параметры Windows → Камеры или программа производителя) или выберите другую камеру.`
        : s.ms > 1000 / s.camFps
          ? `Трекер тратит ${s.ms} мс на кадр — больше, чем есть между кадрами. Закройте тяжёлые программы или выберите меньшую частоту.`
          : 'Кадров меньше ожидаемого. Пришлите разработчику эту строку целиком.')
      : '';
}

async function fillCameras() {
  try {
    const list = await FL.cameras();
    if (list.length) {
      ui.device.replaceChildren(h('option', { value: '' }, 'Основная камера'), ...list.map((c) => h('option', { value: c.id }, c.label)));
      ui.device.value = list.some((c) => c.id === FL.prefs.device) ? FL.prefs.device : '';
    }
  } catch {}
  try {
    const list = await FL.microphones();
    if (!list.length) return;
    ui.mic.replaceChildren(h('option', { value: '' }, 'Микрофон Windows по умолчанию'), ...list.map((c) => h('option', { value: c.id }, c.label)));
    ui.mic.value = list.some((c) => c.id === FL.prefs.mic) ? FL.prefs.mic : '';
  } catch {}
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
  const rate = h('div.seg', { role: 'radiogroup', 'aria-label': 'Частота камеры' }, FL.FPS_CHOICES.map((n) => h('button', {
    class: p.fps === n ? 'on' : '', role: 'radio', 'aria-checked': String(p.fps === n),
    onclick: (e) => { for (const b of rate.children) { b.classList.toggle('on', b === e.currentTarget); b.setAttribute('aria-checked', String(b === e.currentTarget)); } FL.setFps(n); },
  }, n + ' FPS')));
  ui.sent = h('span.muted', {}, 'Нет потока');
  ui.preview = h('div.preview.fl-preview');
  viewControls(ui.preview, getView, setPreviewView, () => (localStorage.removeItem(viewKey()), autoView()));
  ui.profile = h('p.muted', { style: 'font-size:12px;overflow-wrap:anywhere', role: 'status' });
  ui.returnModel = h('button.btn', { hidden: true, onclick: () => { preview.local = null; localStorage.removeItem('previewVrm'); showPreview(); } }, 'Вернуться к модели эфира');
  ui.start = h('button.btn.primary', { onclick: () => FL.startCamera() }, 'Включить камеру');
  ui.cal = h('button.btn', { onclick: () => FL.calibrate(), title: 'Две секунды смотрите прямо, рот закрыт' }, 'Калибровка');
  ui.learn = h('button.btn', { onclick: () => FL.learnRange(), title: '8 секунд: покажите все движения лица в полную силу — трекер подстроит чувствительность под вас' }, 'Мой диапазон');
  ui.forget = h('button.btn', { onclick: () => FL.forgetRange(), title: 'Вернуть стандартный диапазон для веб-камеры' }, 'Сбросить диапазон');
  ui.demo = h('button.btn', { onclick: () => FL.startDemo(), title: '6 секунд тестовых движений без камеры' }, '▷ Тест без камеры');
  ui.device = h('select.input', { onchange: (e) => { p.device = e.target.value; FL.savePrefs(); } }, h('option', { value: '' }, 'Основная камера'));
  ui.mic = h('select.input', { onchange: (e) => { p.mic = e.target.value; FL.savePrefs(); FL.voiceChanged(); } }, h('option', { value: '' }, 'Микрофон Windows по умолчанию'));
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
  const preset = (sens, strength) => { Object.assign(p, { autoSens: sens, auto: strength }); FL.savePrefs(); const fresh = build(); root.replaceWith(fresh); root = fresh; preview.key = undefined; showPreview(); refresh(); };
  const reset = h('button.btn', { onclick: () => { Object.assign(p, defaults, { range: p.range }); FL.savePrefs(); FL.voiceChanged(); const fresh = build(); root.replaceWith(fresh); root = fresh; preview.key = undefined; showPreview(); refresh(); } }, 'Сбросить');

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
              h('div.field', {}, h('span.muted', {}, 'Частота камеры · меняется на лету'), rate),
              ui.fpsHint,
              check('holdFps', 'Держать частоту: укорачивать выдержку камеры', () => { if (!FL.prefs.holdFps) FL.releaseExposure(); }),
              h('button.btn', { onclick: async () => {
                if (!isTauri()) return ctx.toast('Открыть файл можно только в приложении', { error: true });
                const path = await open({ multiple: false, filters: [{ name: 'VRM', extensions: ['vrm'] }] }).catch(() => null);
                if (path) { preview.key = null; preview.local = path; localStorage.previewVrm = path; showPreview(); }
              } }, 'Проверить VRM с диска'),
              h('span.muted', { style: 'font-size:12px' }, 'Файл не загружается на сервер'),
              h('button.btn', { onclick: openObs, title: 'Окно с аватаром на зелёном фоне: в OBS добавьте «Захват окна» и фильтр «Хромакей»' }, 'Окно для OBS'))),
          ui.profile, ui.returnModel, ui.msg),
        h('h2', {}, 'Сигналы'),
        h('div.panel', {}, meters),
        h('h2', {}, 'Карта выражений'),
        h('p.muted', { style: 'font-size:12px;margin-top:-4px' }, 'Сколько каждое сочетание набирает прямо сейчас. Эмоция включается, когда её полоса заметно выше остальных; порог двигает «Чувствительность».'),
        h('div.panel.fl-meters', {}, ui.map = EMOTIONS.map(([k, title, recipe]) => {
          const bar = h('i'), out = h('output', {}, '0%');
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
        h('div.panel', {}, check('voice', 'Открывать рот по голосу (микрофон), а не по камере', () => FL.voiceChanged()),
          h('label.field', {}, h('span.muted', {}, 'Микрофон'), ui.mic),
          h('p.muted', { style: 'font-size:12px;margin:4px 0 0' }, 'Челюсть открывается по громкости речи, сама подстраивается под микрофон и шум комнаты. Губы, улыбка и эмоции остаются по камере; широко открытый рот без звука (удивление, зевок) камера тоже покажет. Ползунки «Рот и речь» и «Порог» работают и здесь. Звук никуда не передаётся. Без наушников рот откроет и звук из колонок.')),
        h('h2', {}, 'Плавность и мимика'),
        h('div.panel', {}, h('div.seg', { style: 'margin-bottom:10px' },
          h('button', { onclick: () => preset(100, 60), title: 'Чувствительность авто-эмоций 100%, сила 60%' }, 'Обычный'),
          h('button', { onclick: () => preset(150, 90), title: 'Чувствительность авто-эмоций 150%, сила 90%' }, 'Стримерский')), sliders, h('div', { style: 'display:flex;justify-content:space-between;align-items:center' }, h('span.muted', { style: 'font-size:12px' }, 'Меняется сразу, без перезапуска'), reset)),
        h('h2', {}, 'Ориентация'),
        h('div.panel.fl-flags', {}, FLAGS.map(([k, label]) => check(k, label))))),
    h('h2', {}, 'Ручные эмоции'),
    h('p.muted', { style: 'font-size:12px;margin-top:-4px' }, 'Плавно сменяют мимику по лицу, пока выбраны. Повторный клик — обратно к лицу. Без ARKit-форм в модели работают Радость, Злость, Грусть, Веселье и Удивление.'),
    ui.poses,
    h('p.muted', { style: 'font-size:12px;margin-top:18px' }, 'Обработка на этом ПК: в сеть уходят только углы головы и веса мимики, и только когда идёт эфир. Видео и звук не передаются.'));
}

export function trackingPage(c) {
  ctx = c;
  if (!root) root = build();
  refresh();
  showPreview();
  fillCameras();
  return root;
}

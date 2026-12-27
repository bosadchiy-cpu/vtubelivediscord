import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, emitTo } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import { check } from '@tauri-apps/plugin-updater';
import { getVersion } from '@tauri-apps/api/app';
import { WebviewWindow, getAllWebviewWindows } from '@tauri-apps/api/webviewWindow';
import { availableMonitors } from '@tauri-apps/api/window';
import { api, upload, connect, session, mailState, nickOf, loginOf, formerName, thumbUrl, avatarUrl, fmtSize, getModel, keepModel } from './api.js';
import { makeThumb, createRenderer, DEFAULT_VIEW, clampView, retries, beside, LOST } from './render/index.js';
import { h, squarePng } from './dom.js';
import * as FL from './facelink/index.js';
import { trackingPage } from './facelink/panel.js';

const app = document.getElementById('app');

function toast(text, { error = false, action } = {}) {
  const t = h('div.toast', { class: error ? 'error' : '' }, h('span', {}, text), action && h('button.btn.primary', { onclick: () => { action.run(); t.remove(); } }, action.label));
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), action || error ? 9000 : 4500);
}
// In the app the dialog plugin replaces confirm() with an async one: always await it. Rust errors are plain strings, without .message.
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message ?? e, { error: true }); } };

const hue = (s) => [...s].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 7);
const pictures = new Map(); // hash -> Promise<object URL>, so re-renders don't refetch
function fill(box, hash, load) {
  if (!pictures.has(hash)) pictures.set(hash, load(hash).catch(() => { pictures.delete(hash); return null; }));
  pictures.get(hash).then((u) => u && box.replaceChildren(h('img', { src: u, alt: '' })));
  return box;
}
/** The user's picture; the first letter while it loads or if there is none. */
function avatar(u, cls = '') {
  const box = h('div.ava', { class: cls, style: `background:linear-gradient(135deg,hsl(${hue(u.tag)} 60% 50%),hsl(${(hue(u.tag) + 50) % 360} 60% 40%))` }, nickOf(u)[0].toUpperCase());
  return u.ava ? fill(box, u.ava, avatarUrl) : box;
}

// ---------- state ----------
const S = {
  page: 'friends',
  friends: [],
  models: [],
  uploading: null,
  watching: new Map(), // friend's id -> the friend and g, the place their window was opened at
  stream: { gen: 0, on: false, state: 'stopped', msg: '', viewers: 0 },
  settings: false,
  mail: null, // { mail, pending }; null: the server has no mail
  mailForm: '', // 'set' or 'remove'
  savingAva: false,
  version: '',
  update: null, // downloaded and verified, waits for a click
  updating: '', // what the update check is doing right now
};
let ws = null;

// ---------- auth ----------
const spam = (address = '') => `Письма не видно? Проверьте${address} папку «Спам». Код действует 15 минут. Новый можно запросить раз в минуту, не больше 5 раз в день.`;
const DOWN = 'Почта на сервере сейчас не работает, письмо может не прийти. Попробуйте позже.';
const mailDown = (state) => !!state && state !== 'ok' && state !== 'checking';
const codeInput = () => h('input.input', { name: 'code', required: true, inputMode: 'numeric', autocomplete: 'one-time-code', placeholder: '8 цифр', 'aria-label': 'Код из письма' });
function renderAuth(mode = 'login', error = '', typed = {}) {
  const isReg = mode === 'register', isForgot = mode === 'forgot', isReset = mode === 'reset';
  // Unknown until the server answers: shown then, without a re-render that would drop what is being typed.
  const mail = h('div.field', { hidden: true }, h('label', {}, 'Почта (необязательно)'), h('input.input', { name: 'mail', type: 'email', value: typed.mail ?? '', maxLength: 254, autocomplete: 'email' }),
    h('div.muted', { style: 'font-size:12px' }, 'Нужна, только чтобы восстановить пароль, если вы его забудете.'));
  const forgot = h('button.link', { type: 'button', hidden: true, onclick: () => renderAuth('forgot', '', { tag: form.elements.tag.value }) }, 'Забыли пароль?');
  const down = h('p.muted', { hidden: true, role: 'status', style: 'font-size:13px' }, DOWN);
  let timer;
  const askMail = async (later) => {
    clearTimeout(timer);
    const again = (ms) => { timer = setTimeout(() => form.isConnected && askMail(), ms); };
    let state = '';
    try { state = await mailState(); if (later) again(later); } catch { again(5000); } // the server may be back soon
    mail.hidden = forgot.hidden = !state;
    down.hidden = !mailDown(state);
  };
  const sendCode = (tag) => api('POST', '/api/forgot', { tag });
  const err = h('div.err', { role: 'alert' }, error);
  // The server never says that it is too early for a new code, so the button waits: a minute and the 2 s the letter may be put off.
  const resend = isReset && h('button.btn', { type: 'button', style: 'width:100%;margin-top:8px', onclick: guard(async () => {
    resend.disabled = true;
    try { await sendCode(typed.tag); } catch (e) { resend.disabled = false; throw e; }
    form.elements.code.value = err.textContent = '';
    toast('Запрос на новый код отправлен');
    asked();
  }) });
  const asked = () => {
    const end = Date.now() + 65_000;
    const tick = () => {
      const left = Math.ceil((end - Date.now()) / 1000);
      resend.disabled = left > 0;
      resend.textContent = left > 0 ? `Отправить ещё раз через ${left} с` : 'Отправить код ещё раз';
      if (left > 0 && form.isConnected) setTimeout(tick, 1000);
    };
    tick();
    askMail(15_000); // by then the server knows whether the letter went out
  };
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      const f = new FormData(form);
      session.server = String(f.get('server') || session.server);
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      err.textContent = '';
      try {
        if (isForgot) { await sendCode(f.get('tag')); return renderAuth('reset', '', { tag: f.get('tag') }); }
        const address = mail.hidden ? '' : String(f.get('mail') ?? '').trim();
        const r = isReg
          ? await api('POST', '/api/register', { name: f.get('name'), password: f.get('password'), ...(address && { mail: address }) })
          : isReset ? await api('POST', '/api/reset', { tag: typed.tag, code: f.get('code'), password: f.get('password') })
          : await api('POST', '/api/login', { tag: f.get('tag'), password: f.get('password') });
        session.token = r.token;
        session.user = r.user;
        localStorage.removeItem('offline');
        if (isReg) toast(`Ваш ник: ${loginOf(r.user)} — по нему вас найдут друзья`);
        if (isReset) toast('Пароль изменён. На других устройствах войдите с новым');
        boot();
        if (address) openSettings(); // the code is typed there
      } catch (e) {
        if (!isReset) return renderAuth(mode, e.message, { name: f.get('name'), tag: f.get('tag'), mail: f.get('mail') });
        err.textContent = e.message; // the new password stays: it is the code that is wrong
        btn.disabled = false;
        form.elements.code.focus();
        form.elements.code.select();
      }
    },
  },
    isReg
      ? h('div.field', {}, h('label', {}, 'Ник'), h('input.input', { name: 'name', value: typed.name ?? '', required: true, minLength: 2, maxLength: 24, autocomplete: 'username', placeholder: 'Например, Mika' }))
      : isReset
      ? [h('p', {}, `Если к аккаунту ${typed.tag} привязана подтверждённая почта, туда отправлен код.`), h('p.muted', { style: 'font-size:12px' }, spam()),
        h('div.field', {}, h('label', {}, 'Код из письма'), codeInput())]
      : h('div.field', {}, h('label', {}, 'Ник'), h('input.input', { name: 'tag', value: typed.tag ?? '', required: true, autocomplete: 'username' })),
    isForgot
      ? h('p.muted', { style: 'font-size:12px' }, 'Пришлём код на почту, которую вы подтвердили в профиле. Если почты в профиле нет, восстановить пароль нельзя.')
      : h('div.field', {}, h('label', {}, isReset ? 'Новый пароль' : 'Пароль'), h('input.input', { name: 'password', type: 'password', required: true, minLength: 8, autocomplete: isReg || isReset ? 'new-password' : 'current-password' })),
    isReg && mail,
    mode === 'login' && forgot,
    (isForgot || isReset) && down,
    err,
    h('button.btn.primary', { type: 'submit', style: 'width:100%;padding:11px' }, { register: 'Создать аккаунт', forgot: 'Отправить код', reset: 'Сменить пароль и войти' }[mode] ?? 'Войти'),
    resend,
    h('details', {}, h('summary', {}, 'Сервер'), h('input.input', { name: 'server', value: session.server, placeholder: 'https://avatar.example.com', onchange: (e) => { session.server = e.target.value || session.server; askMail(); } })),
    !isForgot && !isReset && [
      h('button.btn', { type: 'button', style: 'width:100%;margin-top:14px', onclick: () => { localStorage.offline = '1'; S.page = 'tracking'; render(); } }, 'Без входа — только трекинг'),
      h('p.muted', { style: 'font-size:12px;text-align:center;margin:6px 0 0' }, 'Камера, превью и вывод в VSeeFace без аккаунта. Друзьям и эфиру нужен вход.'),
    ],
  );
  app.replaceChildren(h('div.auth', {}, h('div.auth-card', {},
    h('div.logo', {}, h('img', { src: '/logo.svg', alt: '' }), 'Vtubster'),
    h('div.tabs', { role: 'tablist' },
      h('button', { type: 'button', class: !isReg ? 'on' : '', onclick: () => renderAuth('login') }, 'Вход'),
      h('button', { type: 'button', class: isReg ? 'on' : '', onclick: () => renderAuth('register') }, 'Регистрация')),
    form)));
  [...form.querySelectorAll('input:not([name=mail])')].find((i) => !i.value)?.focus();
  if (isReset) asked(); else askMail();
}

function logout() {
  FL.stop(); // the camera must not keep running for a signed-out user
  ws?.close();
  ws = null;
  if (isTauri()) invoke('stop_stream');
  api('POST', '/api/logout').catch(() => {});
  session.token = '';
  session.user = null;
  localStorage.removeItem('offline');
  closeOverlays();
  if (isTauri()) WebviewWindow.getByLabel('obs').then((w) => w?.close()).catch(() => {});
  Object.assign(S, { page: 'friends', friends: [], models: [], uploading: null, watching: new Map(), settings: false, mail: null, mailForm: '', addTag: '' });
  drawMail();
  Object.assign(S.stream, { on: false, state: 'stopped', msg: '', viewers: 0 });
  pictures.clear();
  renderAuth();
}
addEventListener('logout', () => { if (session.token) { session.token = ''; toast('Сессия истекла, войдите снова', { error: true }); logout(); } });

// ---------- data ----------
async function loadFriends() {
  const prev = new Map(S.friends.map((f) => [f.id, f]));
  S.friends = await api('GET', '/api/friends');
  for (const f of S.friends) {
    const p = prev.get(f.id);
    if (f.live && p && !p.live) toast(`${nickOf(f)} начал эфир`, { action: { label: 'Смотреть', run: () => watch(f) } });
    if (f.status === 'incoming' && !p) toast(`${nickOf(f)} хочет добавить вас в друзья`, { action: { label: 'Открыть', run: () => go('friends') } });
  }
  render();
}
// The stored user may come from an older version, and the picture may have been changed on another PC.
async function loadMe() {
  const { token } = session, me = await api('GET', '/api/me');
  if (token !== session.token) return;
  session.user = me;
  render();
}
async function loadModels() {
  S.models = await api('GET', '/api/models');
  render();
}

function boot() {
  ws?.close();
  ws = connect((m) => {
    if (m.t === 'friends' || m.t === 'ready') loadFriends().catch(() => {});
    if (m.t === 'ready') { sendView(); loadMe().catch(() => {}); loadModels().catch(() => {}); } // the server keeps framing in memory only
  });
  loadFriends().catch((e) => toast(e.message, { error: true }));
  loadModels().catch(() => {});
  loadMail().then(() => { if (S.mail?.pending && !S.mail.mail && !S.settings) toast('Почта не подтверждена', { action: { label: 'Ввести код', run: openSettings } }); }, () => {});
  render();
}

const go = (page) => { S.page = page; render(); };

// ---------- watching ----------
// A window per friend. One after another: two quick clicks would open two windows with one label, and only one of them could be closed.
let opening = Promise.resolve();
const watch = (f) => { opening = opening.then(() => openOverlay(f)).catch((e) => toast('Не удалось открыть окно: ' + (e?.message || e), { error: true })); };
const overlayOf = (id) => `overlay-${id}`;
// overlay.js saves the place of each friend's window and, for friends not watched yet, the last place of any.
function savedGeom(key) {
  let g = null;
  try { g = JSON.parse(localStorage[key] || 'null'); } catch {}
  return g?.h < 40 ? null : g; // versions up to 1.5.0 could save the strip that Windows makes of a minimized window
}
const rectOf = (g) => g.rect ?? Object.fromEntries(['x', 'y', 'w', 'h'].map((k) => [k, Math.round(g[k] * devicePixelRatio)]));
async function openOverlay(f) {
  const existing = await WebviewWindow.getByLabel(overlayOf(f.id)), closed = () => { S.watching.delete(f.id); render(); };
  if (existing) {
    S.watching.set(f.id, { ...S.watching.get(f.id), ...f });
    render();
    existing.once('tauri://destroyed', closed); // this page may have been reloaded since the window was opened
    return emitTo(overlayOf(f.id), 'overlay-watch');
  }
  const key = `overlayGeom:${f.id}`;
  let g = savedGeom(key) ?? savedGeom('overlayGeom') ?? { w: 360, h: 480, x: screen.availWidth - 400, y: screen.availHeight - 520 };
  const taken = [...S.watching.values()].map((o) => rectOf(savedGeom(`overlayGeom:${o.id}`) ?? o.g ?? g));
  const r = rectOf(g), at = beside(r, taken, await availableMonitors());
  if (at !== r) localStorage[key] = JSON.stringify(g = { ...g, x: at.x / devicePixelRatio, rect: at });
  S.watching.set(f.id, { ...f, g });
  render();
  // Bring the window (it has no taskbar button) onto this screen: the monitor it stood on may be unplugged.
  // If that monitor is still there, overlay.js puts the window back exactly.
  const left = screen.availLeft ?? 0, top = screen.availTop ?? 0;
  g = { ...g, x: Math.min(Math.max(g.x, left - g.w + 80), left + screen.availWidth - 80), y: Math.min(Math.max(g.y, top), top + screen.availHeight - 80) };
  if (!localStorage.overlayGeom) localStorage.overlayLocked = '0'; // first time: let them place it
  const w = new WebviewWindow(overlayOf(f.id), {
    url: `overlay.html?id=${f.id}&name=${encodeURIComponent(nickOf(f))}`,
    title: `Vtubster — ${nickOf(f)}`,
    transparent: true, decorations: false, alwaysOnTop: localStorage.overlayOnTop !== '0', skipTaskbar: true, shadow: false, minimizable: false,
    resizable: true, focus: false, width: g.w, height: g.h, x: g.x, y: g.y,
  });
  w.once('tauri://destroyed', closed);
  await new Promise((resolve, reject) => { w.once('tauri://created', resolve); w.once('tauri://error', (e) => { closed(); reject(e.payload); }); });
}
const closeOverlays = async () => { for (const w of await getAllWebviewWindows()) if (w.label.startsWith('overlay-')) w.close(); };
/** To one window; it passes the change on to the others. */
const tellOverlays = (event) => emitTo(overlayOf([...S.watching.keys()][0]), event);

// ---------- pages ----------
function friendRow(f) {
  const state = f.live ? 'live' : f.online ? 'online' : '';
  const acts = {
    friend: [
      f.live && h('button.btn.live', { onclick: () => watch(f) }, S.watching.has(f.id) ? 'Смотрите' : 'Смотреть'),
      h('button.btn.danger', { title: 'Удалить из друзей', onclick: guard(async () => { if (await confirm(`Удалить ${nickOf(f)} из друзей?`)) { await api('DELETE', `/api/friends/${f.id}`); await loadFriends(); } }) }, 'Удалить'),
    ],
    incoming: [
      h('button.btn.primary', { onclick: guard(async () => { await api('POST', `/api/friends/${f.id}/accept`); await loadFriends(); }) }, 'Принять'),
      h('button.btn', { onclick: guard(async () => { await api('DELETE', `/api/friends/${f.id}`); await loadFriends(); }) }, 'Отклонить'),
    ],
    outgoing: [h('button.btn', { onclick: guard(async () => { await api('DELETE', `/api/friends/${f.id}`); await loadFriends(); }) }, 'Отменить')],
  }[f.status];
  const sub = { friend: f.live ? h('span.is-live', {}, '● В эфире') : f.online ? h('span.is-online', {}, 'В сети') : 'Не в сети', incoming: 'Хочет добавить вас в друзья', outgoing: 'Заявка отправлена' }[f.status];
  return h('div.row', { class: f.live ? 'live' : '' }, avatar(f, state), h('div.who', {}, h('b', {}, nickOf(f)), h('div', {}, sub)), h('div.acts', {}, acts));
}

function pageFriends() {
  const input = h('input.input', { value: S.addTag ?? '', oninput: (e) => { S.addTag = e.target.value; }, placeholder: 'Ник друга', 'aria-label': 'Ник друга', required: true });
  const add = h('form.add', {
    onsubmit: guard(async (e) => {
      e.preventDefault();
      const r = await api('POST', '/api/friends', { tag: input.value.trim() });
      toast(r.status === 'friend' ? 'Теперь вы друзья!' : 'Заявка отправлена');
      input.value = S.addTag = '';
      await loadFriends();
    }),
  }, input, h('button.btn.primary', {}, 'Добавить'));

  const by = (pred) => S.friends.filter(pred).sort((a, b) => nickOf(a).localeCompare(nickOf(b)));
  const groups = [
    ['Заявки в друзья', by((f) => f.status === 'incoming')],
    ['В эфире', by((f) => f.status === 'friend' && f.live)],
    ['В сети', by((f) => f.status === 'friend' && f.online && !f.live)],
    ['Не в сети', by((f) => f.status === 'friend' && !f.online)],
    ['Отправленные заявки', by((f) => f.status === 'outgoing')],
  ];
  return [
    h('div.page-head', {}, h('h1', {}, 'Друзья'), add),
    S.friends.length
      ? groups.filter(([, l]) => l.length).map(([title, l]) => [h('h2', {}, `${title} — ${l.length}`), h('div.list', {}, l.map(friendRow))])
      : h('div.empty', { style: 'margin-top:24px' }, h('b', {}, 'Пока никого нет'), `Отправьте другу свой ник ${loginOf(session.user)} или добавьте его по нику.`),
  ];
}

const thumb = (m) => fill(h('div.thumb', {}, m.kind === 'vrm' ? '3D' : '2D'), m.hash, thumbUrl);
const badge = (m) => h('span.badge', {}, m.kind === 'vrm' ? 'VRM' : 'Live2D');

const addModel = guard(async () => {
  const path = await open({ multiple: false, filters: [{ name: 'VRM или Live2D (.model3.json)', extensions: ['vrm', 'json'] }] });
  if (!path) return;
  const low = path.toLowerCase();
  const kind = low.endsWith('.vrm') ? 'vrm' : low.endsWith('.model3.json') ? 'live2d' : null;
  if (!kind) throw new Error('Нужен файл .vrm или .model3.json из папки Live2D-модели');
  const name = path.split(/[\\/]/).pop().replace(/\.(vrm|model3\.json)$/i, '');
  const step = (stage, p = 0) => { S.uploading = { name, stage, p }; render(); };
  try {
    step('Чтение файла…');
    const bytes = await invoke('read_model', { path });
    step('Проверка модели…');
    const png = await makeThumb(kind, bytes).catch((e) => { throw new Error('Модель не открывается: ' + e.message); });
    step('Загрузка', 0);
    const m = await upload(`/api/models?kind=${kind}&name=${encodeURIComponent(name)}`, bytes, (p) => step('Загрузка', p));
    // Another size = the server repacked the Live2D archive.
    if (m.size === bytes.byteLength) await keepModel(m.hash, bytes).catch(() => {});
    await upload(`/api/models/${m.hash}/thumb`, png).catch(() => {});
    toast(`«${name}» добавлена в библиотеку`);
  } finally {
    S.uploading = null;
    render();
    await loadModels().catch(() => {}); // must not replace the upload error
  }
});

function pageLibrary() {
  const up = S.uploading;
  return [
    h('div.page-head', {}, h('h1', {}, 'Библиотека моделей'), h('span.muted', {}, 'Друзья скачивают модель автоматически, когда открывают ваш эфир')),
    h('div.grid', {},
      h('button.card.addcard', { onclick: addModel, disabled: !!up }, h('div', {}, h('div.plus', {}, '+'), h('b', {}, 'Добавить модель'), h('div', { style: 'font-size:12px;margin-top:6px' }, '.vrm или .model3.json'))),
      up && h('div.card', {}, h('div.thumb', {}, '…'), h('div.info', {}, h('b', {}, up.name), h('span', {}, up.stage + (up.stage === 'Загрузка' ? ` ${Math.round(up.p * 100)}%` : '')), h('div.progress', {}, h('i', { style: `width:${up.p * 100}%` })))),
      S.models.map((m) => h('div.card', {},
        thumb(m), badge(m),
        h('button.del', { title: 'Удалить', onclick: guard(async () => { if (await confirm(`Удалить «${m.name}» с сервера?`)) { await api('DELETE', `/api/models/${m.hash}`); await loadModels(); } }) }, '✕'),
        h('div.info', {}, h('b', {}, m.name), h('span', {}, fmtSize(m.size))),
        h('div', { style: 'padding:0 12px 12px' }, h('button.btn', { style: 'width:100%', disabled: S.stream.on && m.hash !== selModel()?.hash, title: S.stream.on ? 'Во время эфира модель не меняется' : '', onclick: () => { localStorage.streamModel = m.hash; go('stream'); } }, 'В эфир')),
      ))),
  ];
}

const STATUS = { live: ['live', 'В эфире'], conflict: ['warn', ''], waiting: ['warn', ''], auth: ['warn', ''], connecting: ['warn', ''], error: ['', ''], stopped: ['', 'Эфир выключен'] };

// ---------- framing: what the friend sees ----------
const PW = 240, PH = 320; // same 3:4 aspect as the friend's overlay window, so the preview is exact
const PRESETS = [['Во весь рост', DEFAULT_VIEW], ['По пояс', { cx: 0, cy: 0.7, h: 0.65 }], ['Плечи', { cx: 0, cy: 0.82, h: 0.38 }], ['Лицо', { cx: 0, cy: 0.9, h: 0.2 }]];
const selModel = () => S.models.find((m) => m.hash === localStorage.streamModel) ?? S.models[0];
function viewOf(hash) {
  try { return { ...DEFAULT_VIEW, ...JSON.parse(localStorage['view:' + hash]) }; } catch { return { ...DEFAULT_VIEW }; }
}
// The zoom slider is logarithmic and inverted: right = bigger avatar = smaller visible height.
const zoomToUi = (h) => Math.round((100 * Math.log(h / 2)) / Math.log(0.05));
const zoomFromUi = (u) => 2 * 0.05 ** (u / 100);
const SLIDERS = [
  ['h', 'Масштаб', 0, 100, 1, zoomToUi, zoomFromUi],
  ['cy', 'Высота кадра', -0.5, 1.5, 0.01, (x) => x, (x) => x],
  ['cx', 'Влево / вправо', -1, 1, 0.01, (x) => x, (x) => x],
];

let viewTimer = null;
function sendView() {
  if (!S.stream.on) return; // startStream() sends it; another PC of this account may be the one on air
  if (viewTimer) return; // throttle: dragging fires dozens of changes per second
  viewTimer = setTimeout(() => {
    viewTimer = null;
    const m = selModel();
    if (m) ws?.send({ t: 'view', ...viewOf(m.hash) });
  }, 100);
}

function setView(v) {
  const m = selModel();
  if (!m) return;
  v = clampView(v);
  localStorage['view:' + m.hash] = JSON.stringify(v);
  if (preview.r) { preview.r.setView(v); preview.r.render(0); }
  for (const [k, , , , , toUi] of SLIDERS) { const i = document.getElementById('view-' + k); if (i) i.value = toUi(v[k]); }
  sendView();
}

// One persistent preview: render() rebuilds the page, but this node (and its WebGL context) is reused.
const preview = { hash: null, r: null, rev: 0, pause: null, el: h('div.preview', { title: 'Тяните мышкой, колесо — масштаб' }) };
let drag = null;
preview.el.addEventListener('pointerdown', (e) => {
  drag = { x: e.clientX, y: e.clientY, v: viewOf(selModel().hash) };
  preview.el.setPointerCapture(e.pointerId);
});
preview.el.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const k = drag.v.h / PH; // model heights per pixel
  setView({ ...drag.v, cx: drag.v.cx - (e.clientX - drag.x) * k, cy: drag.v.cy + (e.clientY - drag.y) * k });
});
preview.el.addEventListener('pointerup', () => { drag = null; });
preview.el.addEventListener('wheel', (e) => {
  e.preventDefault();
  const v = viewOf(selModel().hash);
  setView({ ...v, h: v.h * (e.deltaY < 0 ? 1 / 1.1 : 1.1) });
}, { passive: false });

async function showPreview(m, again = false) {
  if (preview.hash === m.hash && !again) return;
  if (!again) preview.pause = retries();
  preview.hash = m.hash;
  const rev = ++preview.rev;
  preview.r?.dispose();
  preview.r = null;
  const note = h('span.muted', {}, 'Загрузка…');
  preview.el.replaceChildren(note);
  const failed = (text) => {
    if (rev !== preview.rev) return;
    preview.r?.dispose();
    preview.r = null;
    preview.el.replaceChildren(h('div', { style: 'text-align:center;padding:0 12px' }, h('p.muted', {}, 'Не удалось показать модель: ' + text),
      h('button.btn', { onpointerdown: (ev) => ev.stopPropagation(), onclick: () => { preview.hash = null; showPreview(m); } }, 'Повторить')));
  };
  const lost = () => {
    failed(LOST);
    const wait = preview.pause();
    if (wait) setTimeout(() => rev === preview.rev && showPreview(m, true), wait * 1000);
  };
  try {
    const bytes = await getModel(m.hash, (p) => { note.textContent = `Загрузка… ${Math.round(p * 100)}%`; });
    if (rev !== preview.rev) return;
    const canvas = h('canvas');
    const r = await createRenderer(m.kind, canvas, bytes, lost, 2048);
    if (rev !== preview.rev) return r.dispose();
    preview.r = r;
    preview.el.replaceChildren(canvas);
    r.resize(PW, PH);
    r.setView(viewOf(m.hash));
    r.render(0);
  } catch (e) {
    failed(e.message);
  }
}

function framingPanel(m) {
  showPreview(m);
  const v = viewOf(m.hash);
  return h('div.framing', {},
    preview.el,
    h('div.framing-ctl', {},
      h('div.presets', {}, PRESETS.map(([name, pv]) => h('button.btn', { onclick: () => setView(pv) }, name))),
      SLIDERS.map(([k, label, min, max, step, toUi, fromUi]) => h('label.field', {}, h('span.muted', {}, label),
        h('input', { type: 'range', id: 'view-' + k, min, max, step, value: toUi(v[k]), oninput: (e) => setView({ ...viewOf(m.hash), [k]: fromUi(+e.target.value) }) }))),
      h('p.muted', { style: 'font-size:12px' }, 'Тяните превью мышкой, колесо — масштаб. Рамка — это окно друга: что за ней, он не увидит. Меняется сразу, даже во время эфира.')));
}

function pageStream() {
  if (!S.models.length) {
    return [h('h1', {}, 'Эфир'), h('div.empty', { style: 'margin-top:24px' }, h('b', {}, 'Нет моделей'), 'Сначала добавьте модель в библиотеку.', h('div', { style: 'margin-top:14px' }, h('button.btn.primary', { onclick: () => go('library') }, 'Открыть библиотеку')))];
  }
  const sel = selModel();
  const st = S.stream;
  const port = h('input.input', { type: 'number', min: 1024, max: 65535, value: localStorage.vmcPort || 39539, style: 'width:110px', disabled: st.on, 'aria-label': 'Порт VMC', oninput: (e) => { localStorage.vmcPort = e.target.value; } });
  const webcam = FL.state.mode !== 'off' && FL.prefs.toLink;
  const source = sel.kind === 'vrm' && webcam
    ? h('div.source', {}, h('div', { style: 'flex:1' }, h('b', {}, 'Источник: веб-камера на этом ПК'),
        h('p.muted', {}, 'Мимика идёт со страницы «Трекинг». Отправку VMC из VSeeFace на этот порт выключите.')),
      h('label', { class: 'field' }, h('span.muted', {}, 'Порт VMC'), port))
    : sel.kind === 'vrm'
    ? h('div.source', {}, h('div', { style: 'flex:1' }, h('b', {}, 'Источник: VSeeFace / Warudo / VNyan (протокол VMC)'),
        h('ol', {}, h('li', {}, 'В VSeeFace: ', h('b', {}, 'Settings → General settings → OSC/VMC Protocol → Send data'), ' включить'),
          h('li', {}, 'IP ', h('b', {}, '127.0.0.1'), ', порт как справа'),
          h('li', {}, 'В VSeeFace должна быть загружена та же модель'),
          h('li', {}, 'Или без VSeeFace: ', h('a', { href: '#', onclick: (e) => { e.preventDefault(); go('tracking'); } }, 'веб-камера на странице «Трекинг»')))),
      h('label', { class: 'field' }, h('span.muted', {}, 'Порт VMC'), port))
    : h('div.source', {}, h('div', {}, h('b', {}, 'Источник: VTube Studio'),
        h('ol', {}, h('li', {}, 'В VTube Studio: ', h('b', {}, 'Настройки → Start API'), ' (порт 8001)'),
          h('li', {}, 'При первом запуске нажмите ', h('b', {}, 'Allow'), ' в окне VTube Studio: там программа названа прежним именем, Avatar Link'),
          h('li', {}, 'В VTube Studio должна быть загружена та же модель'))));
  const [dot, fixed] = STATUS[st.state] ?? ['', ''];
  return [
    h('h1', {}, 'Эфир'),
    h('p.muted', {}, 'Здесь вы показываете друзьям свой аватар. Чтобы смотреть друга, эфир запускать не нужно: нажмите «Смотреть» рядом с ним в списке друзей.'),
    h('h2', {}, 'Модель'),
    h('div.picks', { role: 'radiogroup', 'aria-label': 'Модель для эфира' }, S.models.map((m) => h('div.card.pick', {
      class: m.hash === sel.hash ? 'on' : '', role: 'radio', 'aria-checked': String(m.hash === sel.hash), 'aria-disabled': String(st.on), tabIndex: 0,
      onclick: () => { if (!st.on) { localStorage.streamModel = m.hash; render(); } },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } },
    }, thumb(m), badge(m), h('div.info', {}, h('b', {}, m.name))))),
    h('h2', {}, 'Что видит друг'),
    framingPanel(sel),
    h('h2', {}, 'Трекинг'),
    h('div.panel', {}, source),
    h('div.golive', {},
      st.on
        ? h('button.btn.big', { onclick: guard(() => invoke('stop_stream')) }, 'Остановить эфир')
        : h('button.btn.primary.big', { onclick: guard(() => startStream(sel, +port.value)) }, 'Начать эфир'),
      h('div.status', { role: 'status' }, h('span.dot', { class: dot }), fixed || st.msg),
      st.on && h('div.viewers', {}, `Зрителей: ${st.viewers}`)),
  ];
}

async function startStream(m, vmcPort) {
  if (S.stream.on) return; // a second click on a busy page
  if (!isTauri()) throw new Error('Эфир работает только в приложении');
  const portOk = vmcPort >= 1024 && vmcPort <= 65535;
  if (m.kind === 'vrm' && !portOk) throw new Error('Порт должен быть от 1024 до 65535');
  Object.assign(S.stream, { on: true, state: 'connecting', msg: 'Подключение…', viewers: 0, starting: true, early: null, lastToast: '' });
  sendView();
  try {
    S.stream.gen = await invoke('start_stream', { cfg: { server: session.server, token: session.token, model: m.hash, kind: m.kind, vmcPort: portOk ? vmcPort : 39539 } });
  } catch (e) {
    Object.assign(S.stream, { on: false, state: 'stopped', msg: '' });
    render();
    throw e;
  } finally {
    S.stream.starting = false;
  }
  // A status that arrived before the call returned its generation (e.g. a port error right away).
  if (S.stream.early?.gen === S.stream.gen) streamStatus(S.stream.early);
  render();
}
function streamStatus(p) {
  Object.assign(S.stream, { state: p.state, msg: p.msg, on: p.state !== 'stopped' });
  // The sender retries on its own: one toast per distinct problem, not one per retry.
  if ((p.state === 'error' || p.state === 'conflict') && p.msg !== S.stream.lastToast) toast(p.msg, { error: true });
  if (p.state === 'live') S.stream.lastToast = '';
  else if (p.state === 'error' || p.state === 'conflict') S.stream.lastToast = p.msg;
  render();
}
if (isTauri()) {
  invoke('stop_stream'); // a new page knows nothing of a stream that still runs
  listen('quit', () => FL.stop()); // gives the camera its automatic exposure back
  listen('stream-status', ({ payload: p }) => {
    if (p.gen === S.stream.gen) streamStatus(p);
    else if (S.stream.starting && p.gen > S.stream.gen) S.stream.early = p;
  });
  listen('stream-viewers', ({ payload: p }) => {
    if (p.gen !== S.stream.gen) return;
    S.stream.viewers = p.n;
    // Only the counter changes: a full re-render would cut off a slider drag on this page.
    const el = app.querySelector('.viewers');
    if (el) el.textContent = `Зрителей: ${p.n}`;
    else render();
  });
}

// ---------- updates ----------
// Checked at start and every 4 hours. The download shows only in the settings; installing closes the app
// for a few seconds, so it waits for a click. The updater refuses a file not signed with our key.
let checking = null;
const updateButton = () => h('button.btn.update', { onclick: checkNow, disabled: !!S.updating }, S.updating || 'Проверить обновления');
const updating = (text) => { S.updating = text; app.querySelector('.update')?.replaceWith(updateButton()); };
const findUpdate = () => (checking ??= (async () => {
  if (S.update) return true;
  updating('Проверяю…');
  const u = await check({ timeout: 30_000 });
  if (!u) return false;
  let got = 0, all = 0;
  updating(`Скачиваю ${u.version}…`);
  await u.download(({ event, data }) => {
    if (event === 'Started') all = data.contentLength;
    if (event !== 'Progress') return;
    got += data.chunkLength;
    const text = all ? `Скачиваю ${u.version}: ${Math.floor((got / all) * 100)}%` : S.updating;
    if (text !== S.updating) updating(text);
  }, { timeout: 30 * 60_000 });
  S.update = u;
  return true;
})().finally(() => { checking = null; updating(''); if (S.update) render(); }));
const checkNow = async () => {
  try { if (!(await findUpdate())) toast('У вас последняя версия'); } catch (err) { console.warn(err); toast('Не удалось проверить или скачать обновление. Проверьте интернет и попробуйте ещё раз', { error: true }); }
};
const installUpdate = async () => {
  const u = S.update;
  S.update = null; // the bar goes away: no second click
  FL.stop(); // the camera needs a moment to get its automatic exposure back
  await new Promise((r) => setTimeout(r, 500));
  try { await u.install(); } catch (err) {
    toast(`Обновление не установилось: ${err?.message || err}. Разрешите Vtubster в антивирусе, перезагрузите компьютер и попробуйте ещё раз`, { error: true });
    for (const w of await getAllWebviewWindows()) w.show(); // the updater hides them all before it starts the installer
  }
};
const updateBar = () => S.update && h('div.watchbar', { role: 'status' },
  h('b', {}, `Готово обновление ${S.update.version}`),
  S.stream.on && h('span.muted', {}, 'Эфир прервётся, после перезапуска начните его снова'),
  h('button.btn.primary', { onclick: installUpdate }, 'Обновить и перезапустить'));
if (isTauri()) {
  getVersion().then((v) => { S.version = v; });
  const quiet = () => findUpdate().catch((e) => console.warn('update check:', e));
  quiet();
  setInterval(quiet, 4 * 3600_000);
}

// One input for good: render() rebuilds the page while the file dialog is open.
const picker = h('input', { type: 'file', accept: 'image/*', onchange: () => { const [file] = picker.files; picker.value = ''; if (file) saveAva(file); } });
const saveAva = guard(async (file) => {
  const { token } = session;
  S.savingAva = true;
  render();
  try {
    const me = file ? await upload('/api/me/avatar', await squarePng(file, 256)) : await api('DELETE', '/api/me/avatar');
    if (token === session.token) session.user = me;
  } finally {
    S.savingAva = false;
    render();
  }
});
// ---------- mail for a forgotten password ----------
// One node for good: render() rebuilds the page at any moment and must not drop what is being typed.
const mailBox = h('div.mail');
const mailNote = h('p.muted', { hidden: true, role: 'status' }, DOWN);
async function loadMail() {
  const { token } = session, state = await mailState();
  const mail = state ? await api('GET', '/api/me/mail') : null;
  if (token !== session.token) return;
  mailNote.hidden = !mailDown(state);
  if (JSON.stringify(mail) === JSON.stringify(S.mail)) return; // a redraw drops what is typed
  S.mail = mail;
  drawMail();
}
let mailTimer;
/** Now and once more when the server knows whether the last letter went out. */
const checkMail = () => {
  clearTimeout(mailTimer);
  mailTimer = setTimeout(() => S.settings && loadMail().catch(() => {}), 15_000);
  loadMail().catch(() => {});
};
const mailForm = (form) => { S.mailForm = form; drawMail(); };
const mailCall = async (method, path, body) => {
  Object.assign(S.mail, await api(method, '/api/me/mail' + path, body));
  mailForm('');
  checkMail();
};
/** A form that cannot be sent twice at once. */
const once = (fn, ...kids) => {
  const form = h('form', { onsubmit: guard(async (e) => {
    e.preventDefault();
    const btn = form.querySelector('.primary, .danger');
    btn.disabled = true;
    try { await fn(Object.fromEntries(new FormData(form))); } finally { btn.disabled = false; }
  }) }, kids);
  return form;
};
function drawMail() {
  const m = S.mail, note = (text) => h('p.muted', {}, text);
  if (!m) return mailBox.replaceChildren();
  const cancel = h('button.btn', { type: 'button', onclick: () => mailForm('') }, 'Отмена');
  const password = h('div.field', {}, h('label', {}, 'Пароль от аккаунта'), h('input.input', { name: 'password', type: 'password', required: true, autocomplete: 'current-password', 'aria-label': 'Пароль от аккаунта' }));
  const edit = (label) => h('button.btn', { type: 'button', onclick: () => { mailForm('set'); mailBox.querySelector('input').focus(); } }, label);
  const remove = h('button.btn.danger', { type: 'button', onclick: () => { mailForm('remove'); mailBox.querySelector('input').focus(); } }, 'Убрать');
  // Without a confirmed address there is nothing to go back to: then «Убрать» is the way out.
  const keep = h('button.btn', { type: 'button', onclick: guard(() => mailCall('DELETE', '', { pending: true })) }, 'Отменить замену');
  const resend = h('button.btn', { type: 'button', onclick: guard(async () => { resend.disabled = true; try { await api('POST', '/api/me/mail/send'); toast('Новый код отправлен'); } finally { resend.disabled = false; checkMail(); } }) }, 'Отправить код ещё раз');
  mailBox.replaceChildren(...[
    mailNote,
    m.mail && h('div', {}, m.mail, h('span.is-ok', {}, ' — подтверждена')),
    !m.mail && !m.pending && h('div', {}, 'Почта не указана'),
    m.mail ? note('Если забудете пароль, сюда придёт код для нового.') : note('Без подтверждённой почты восстановить забытый пароль невозможно.'),
    S.mailForm === 'set' ? once((f) => mailCall('PUT', '', { mail: f.mail.trim(), password: f.password }),
      h('div.field', {}, h('label', {}, m.mail ? 'Новая почта' : 'Почта'), h('input.input', { name: 'mail', type: 'email', required: true, maxLength: 254, autocomplete: 'email', 'aria-label': 'Почта' })),
      password, h('div.acts', {}, h('button.btn.primary', {}, 'Отправить код'), cancel))
    : S.mailForm === 'remove' ? once((f) => mailCall('DELETE', '', { password: f.password }),
      note(`Убрать ${[m.mail, m.pending].filter(Boolean).join(' и ')}? Без почты восстановить забытый пароль будет невозможно.`), password, h('div.acts', {}, h('button.btn.danger', {}, 'Убрать почту'), cancel))
    : m.pending ? [m.mail && h('div.acts', { style: 'margin-bottom:14px' }, remove), once(async (f) => { await mailCall('POST', '/confirm', { code: f.code }); toast('Почта подтверждена'); },
      h('div', {}, m.pending, h('span.muted', {}, ' — не подтверждена')), note(`Введите код из письма. ${spam(', верно ли написан адрес, и')}`),
      h('div.field', {}, codeInput()), h('div.acts', {}, h('button.btn.primary', {}, 'Подтвердить'), resend, edit('Изменить'), m.mail ? keep : remove))]
    : h('div.acts', {}, edit(m.mail ? 'Изменить' : 'Указать почту'), m.mail && remove),
  ].flat().filter(Boolean));
}
const openSettings = () => { S.settings = true; mailForm(''); render(); if (session.user) checkMail(); };
const closeSettings = () => { S.settings = false; mailForm(''); render(); };

const profile = (me) => [
  h('h2', {}, 'Профиль'),
  h('div.profile', {}, avatar(me, 'big'), h('div', {}, h('b', {}, nickOf(me)),
    // An older server sends no `ava` and stores no pictures.
    me.ava !== undefined && h('div.acts', {},
      h('button.btn', { disabled: S.savingAva, onclick: () => picker.click() }, S.savingAva ? 'Сохраняю…' : 'Выбрать картинку'),
      me.ava && h('button.btn.danger', { disabled: S.savingAva, onclick: () => saveAva(null) }, 'Убрать')))),
  formerName(me) && h('p.muted', { style: 'font-size:12px' }, `Ник ${formerName(me)} остался у аккаунта, который создан раньше, поэтому к вашему добавлены цифры.`),
  mailBox,
];

function settingsModal() {
  const fps = localStorage.fps ?? '';
  return h('div.modal', { onclick: (e) => e.target === e.currentTarget && closeSettings() }, h('div.panel', { role: 'dialog', 'aria-label': 'Настройки' },
    h('h1', {}, 'Настройки'),
    session.user && profile(session.user),
    h('h2', {}, 'Частота кадров аватара друга'),
    h('div.seg', {}, [['', 'Как у друга'], ['30', '30 FPS'], ['60', '60 FPS']].map(([n, label]) => h('button', { class: fps === n ? 'on' : '', onclick: () => { if (n) localStorage.fps = n; else localStorage.removeItem('fps'); render(); } }, label))),
    h('p.muted', { style: 'font-size:12px' }, 'Меняется сразу. 60 FPS плавнее, но сильнее нагружает видеокарту.'),
    h('h2', {}, 'Сервер'),
    h('div', { style: 'overflow-wrap:anywhere' }, session.server),
    isTauri() && h('h2', {}, 'Версия'),
    isTauri() && h('div', { style: 'display:flex;gap:12px;align-items:center' }, S.version, !S.update && updateButton()),
    updateBar(),
    h('p.muted', { style: 'font-size:12px' }, 'Закрытие главного окна сворачивает приложение в трей: эфир и окно друга продолжают работать.'),
    h('div', { style: 'display:flex;gap:8px;margin-top:20px' }, session.token ? h('button.btn.danger', { onclick: () => { S.settings = false; logout(); } }, 'Выйти из аккаунта') : h('button.btn', { onclick: () => { S.settings = false; logout(); } }, 'Войти или зарегистрироваться'), h('button.btn.primary', { style: 'margin-left:auto', onclick: closeSettings }, 'Готово'))));
}

const offline = () => !session.token && localStorage.offline === '1';

function render() {
  if (!session.token && !offline()) return;
  if (offline()) S.page = 'tracking'; // friends, library and stream need the server
  const incoming = S.friends.filter((f) => f.status === 'incoming').length;
  const nav = (id, label, extra) => h('button.nav', { class: S.page === id ? 'on' : '', onclick: () => go(id) }, label, extra);
  const me = session.user ?? { tag: 'Без входа#' };
  const main = h('main.main', {},
    updateBar(),
    S.watching.size > 0 && h('div.watchbar', {}, h('span.dot.live'), h('b', {}, `Вы смотрите: ${[...S.watching.values()].map(nickOf).join(', ')}`),
      h('button.btn', { onclick: () => tellOverlays('overlay-toggle-lock') }, 'Закрепить / переместить'),
      h('button.btn', { 'aria-pressed': String(localStorage.overlayOnTop !== '0'), onclick: () => { tellOverlays('overlay-toggle-top'); setTimeout(render, 150); } },
        localStorage.overlayOnTop !== '0' ? 'Поверх окон: вкл' : 'Поверх окон: выкл'),
      h('button.btn', { onclick: closeOverlays }, S.watching.size > 1 ? 'Закрыть все' : 'Закрыть'),
      h('span.muted', { style: 'flex-basis:100%;font-size:12px' }, 'Не видно поверх игры? Включите в игре режим «в окне без рамки».')),
    { friends: pageFriends, library: pageLibrary, stream: pageStream, tracking: () => trackingPage({ selModel, toast }) }[S.page]());
  const scroll = app.querySelector('.main')?.scrollTop ?? 0;
  const a = document.activeElement, key = a && app.contains(a) && a.matches('input:not([type=range]),textarea') && a.getAttribute('aria-label');
  const caret = key && [a.selectionStart, a.selectionEnd];
  app.replaceChildren(h('div.shell', {},
    h('aside.side', {},
      h('div.logo', {}, h('img', { src: '/logo.svg', alt: '' }), 'Vtubster'),
      !offline() && nav('friends', 'Друзья', incoming ? h('span.count', {}, incoming) : null),
      !offline() && nav('library', 'Библиотека'),
      !offline() && nav('stream', 'Эфир', S.stream.on ? h('span.dot', { class: S.stream.state === 'live' ? 'live' : 'warn' }) : null),
      nav('tracking', 'Трекинг', FL.state.mode !== 'off' ? h('span.dot.ok') : null),
      h('div.me', {}, session.user ? h('button.self', { title: 'Профиль', 'aria-label': 'Профиль', onclick: openSettings }, avatar(me, 'online')) : avatar(me, 'online'),
        h('div.nick', { style: 'flex:1;min-width:0', title: nickOf(me) }, nickOf(me)),
        session.user && h('button', { title: 'Скопировать ник', 'aria-label': 'Скопировать ник', onclick: () => navigator.clipboard.writeText(loginOf(me)).then(() => toast('Ник скопирован'), () => toast('Не удалось скопировать', { error: true })) }, '⧉'),
        h('button', { title: 'Настройки', 'aria-label': 'Настройки', onclick: openSettings }, '⚙'))),
    main,
    S.settings && settingsModal()));
  app.querySelector('.main').scrollTop = scroll;
  const again = key && app.querySelector(`[aria-label="${key}"]`);
  if (again) { again.focus(); try { again.setSelectionRange(...caret); } catch {} }
}
addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && S.settings) closeSettings();
  if (e.key === 'F5' || (e.ctrlKey && e.code === 'KeyR')) e.preventDefault(); // a reload would cut off the camera and the stream
});
// The page menu offers a reload too; text fields keep theirs for copy and paste.
addEventListener('contextmenu', (e) => { if (!e.target.matches(':read-write')) e.preventDefault(); });

// Tracking start/stop changes the nav dot and the Stream page source text.
FL.subscribe((e) => { if (e.status) render(); });
// Once: models cached before 1.3.1 may be Live2D archives with the streamer's whole folder (since
// trimmed on the server). Drop them; the trimmed ones download again on the next watch.
if (!localStorage.modelCache131) caches.delete('models').then(() => { localStorage.modelCache131 = '1'; }, () => {});
session.token && session.user ? boot() : offline() ? render() : renderAuth();

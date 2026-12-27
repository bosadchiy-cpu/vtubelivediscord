// Server access shared by the main window and the overlay (same origin => same localStorage).
export const session = {
  get server() { return localStorage.server || import.meta.env.VITE_SERVER || 'http://localhost:3000'; },
  set server(v) { localStorage.server = v.trim().replace(/\/+$/, ''); },
  get token() { return localStorage.token || ''; },
  set token(v) { v ? (localStorage.token = v) : localStorage.removeItem('token'); },
  get user() { try { return JSON.parse(localStorage.user); } catch { return null; } },
  set user(v) { v ? (localStorage.user = JSON.stringify(v)) : localStorage.removeItem('user'); },
};

/** Without digits. Servers and stored sign-ins from before the nicks have only the tag "Ник#1234". */
export const nickOf = (u) => u.nick ?? u.tag.replace(/#\d*$/, '');
/** What finds this account on its server: an old server needs the digits. */
export const loginOf = (u) => u.nick ?? u.tag;
/** The name before the nicks came, if an older account holds it and this one got digits; otherwise ''. */
export const formerName = (u) => { const name = nickOf({ tag: u.tag }); return name === nickOf(u) ? '' : name; };

const OFFLINE = 'Сервер недоступен. Проверьте интернет, VPN, дату и время на компьютере'; // a wrong date breaks HTTPS

// A new connection to the server sometimes hangs without an error (measured: 14 of 40; it stays hung for 21 s), and
// fetch has no time limit of its own. `first` ms for the headers, then `stall` ms between two pieces of data.
async function once(url, init, { first = 5000, stall = 12_000 } = {}, onProgress) {
  const ctl = new AbortController();
  let timer;
  const limit = (ms) => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), ms); };
  try {
    limit(first);
    const r = await fetch(url, { ...init, signal: ctl.signal });
    const total = +r.headers.get('content-length') || 0, reader = r.body.getReader(), parts = [];
    let got = 0;
    for (;;) {
      limit(stall);
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      if (total) onProgress?.(got / total);
    }
    if (total && got !== total) throw new Error('Файл скачан не полностью');
    return { ok: r.ok, status: r.status, blob: new Blob(parts) };
  } finally {
    clearTimeout(timer);
  }
}

/** GET with retries. A 4xx is an answer, not a failure; a 5xx (server restarting) is returned only by the last try. */
async function get(url, init, { tries = 5, ...limits } = {}, onProgress) {
  for (let i = 1; ; i++) {
    try {
      const r = await once(url, init, limits, onProgress);
      if (r.status < 500 || i >= tries) return r;
    } catch {
      if (i >= tries) throw new Error(OFFLINE);
    }
    onProgress?.(0); // shortcut: starts from zero, use Range requests if long downloads keep being cut
    await new Promise((r) => setTimeout(r, 500 * i));
  }
}

// What changes data is sent only once, so a connection that works is opened first; the browser then reuses it.
const warmUp = (limits) => get(`${session.server}/health`, {}, limits);

export async function api(method, path, body, limits) {
  const { token } = session, url = session.server + path; // read now: logout() clears the token right after its call
  const init = { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) };
  let r, j = {};
  if (method === 'GET') r = await get(url, init, limits);
  else {
    await warmUp(limits);
    try { r = await once(url, init, { first: 30_000 }); } catch { throw new Error(OFFLINE); }
  }
  try { j = JSON.parse(await r.blob.text()); } catch {}
  if (r.status === 401 && token && token === session.token && path !== '/api/login') window.dispatchEvent(new Event('logout'));
  if (!r.ok) throw new Error(j.error || `Ошибка ${r.status}`);
  return j;
}

/** What the server says about its mail: 'ok', 'checking' or what is wrong; '' if it has none or is too old to know. */
export async function mailState() {
  const { mail } = await api('GET', '/health');
  return !mail || mail === 'off' ? '' : mail;
}

// XHR because fetch has no upload progress. No limit on the total time: a large model over a slow uplink takes minutes.
export async function upload(path, body, onProgress, { stall = 60_000, answer = 120_000, ...limits } = {}) {
  await warmUp(limits);
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    let timer;
    const limit = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => { reject(new Error('Загрузка остановилась. Проверьте интернет и попробуйте ещё раз')); x.abort(); }, ms);
    };
    x.open('PUT', session.server + path);
    x.setRequestHeader('Authorization', `Bearer ${session.token}`);
    x.upload.onprogress = (e) => {
      limit(e.loaded < e.total ? stall : answer); // all sent: the server still receives the tail and checks the file
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    };
    x.onload = () => {
      let j = {}; try { j = JSON.parse(x.responseText); } catch {}
      x.status < 300 ? resolve(j) : reject(new Error(j.error || `Ошибка ${x.status}`));
    };
    x.onerror = () => reject(new Error(OFFLINE));
    x.onloadend = () => clearTimeout(timer);
    limit(stall);
    x.send(body);
  });
}

const cached = (name, url) => caches.open(name).then((c) => c.match(url)).catch(() => null); // a broken cache = not cached
/** Room is made first: keys() lists the oldest entry first, the newest 30 stay. */
async function keep(name, url, blob) {
  const cache = await caches.open(name);
  for (const old of (await cache.keys()).slice(0, -29)) await cache.delete(old);
  await cache.put(url, new Response(blob));
}

// no-store: two windows loading one file would wait for each other in the HTTP cache.
const getFile = (url, limits, onProgress) => get(url, { headers: { Authorization: `Bearer ${session.token}` }, cache: 'no-store' }, limits, onProgress);
const modelUrl = (hash) => `${session.server}/api/models/${hash}`;
/** Keeps a model that was just uploaded from this PC, so showing it does not download it back. */
export const keepModel = (hash, bytes) => keep('models', modelUrl(hash), new Blob([bytes]));

/** Model bytes by content hash; cached since the hash pins the content. */
export async function getModel(hash, onProgress, limits) {
  const url = modelUrl(hash);
  const hit = await cached('models', url);
  if (hit) return hit.arrayBuffer();
  const r = await getFile(url, limits, onProgress);
  if (!r.ok) throw new Error('Модель недоступна');
  await keep('models', url, r.blob).catch(() => {}); // a full disk must not hide a model that did arrive
  return r.blob.arrayBuffer();
}

async function pictureUrl(store, url, limits) {
  const hit = await cached(store, url);
  if (hit) return URL.createObjectURL(await hit.blob());
  const r = await getFile(url, limits);
  if (!r.ok) return null;
  await keep(store, url, r.blob).catch(() => {});
  return URL.createObjectURL(r.blob);
}
export const thumbUrl = (hash, limits) => pictureUrl('thumbs', `${modelUrl(hash)}/thumb`, limits);
export const avatarUrl = (hash, limits) => pictureUrl('avatars', `${session.server}/api/avatars/${hash}`, limits);

/** Auto-reconnecting control socket. `ready` must stay within 5 s: servers before 1.6.0 answer a later sign-in with 4001, a logout. */
export function connect(onMessage, { ready = 5000, ping = 15_000 } = {}) {
  let ws, live, timer, delay = 500, beat = Date.now();
  // Without the handlers: a dead link reports its close late or never.
  const drop = () => { clearTimeout(timer); live = false; if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; ws.close(); } };
  const open = () => {
    drop();
    ws = new WebSocket(session.server.replace(/^http/, 'ws') + '/ws');
    timer = setTimeout(again, ready);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', token: session.token }));
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return onMessage(e.data);
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'ready') { clearTimeout(timer); live = true; delay = 500; }
      onMessage(m);
    };
    ws.onclose = (e) => {
      if (e.code === 4001) { close(); return window.dispatchEvent(new Event('logout')); }
      clearTimeout(timer);
      live = false;
      timer = setTimeout(open, (delay = Math.min(delay * 2, 10000)));
      onMessage({ t: 'disconnected' });
    };
  };
  const again = () => { open(); onMessage({ t: 'disconnected' }); };
  const close = () => { drop(); clearInterval(pulse); window.removeEventListener('online', again); };
  // Windows notices a dead link only when something is sent; the server ignores the message.
  const pulse = setInterval(() => {
    const slept = Date.now() - beat > 120_000; // well over a minute: a hidden window may get its timers only that often
    beat = Date.now();
    if (slept) again();
    else if (live) ws.send('{"t":"ping"}');
  }, ping);
  window.addEventListener('online', again);
  open();
  return {
    send: (m) => ws.readyState === 1 && ws.send(JSON.stringify(m)),
    close,
  };
}

export const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' МБ' : Math.ceil(b / 1024) + ' КБ');

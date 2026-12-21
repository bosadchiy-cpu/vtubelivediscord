// Server access shared by the main window and the overlay (same origin => same localStorage).
export const session = {
  get server() { return localStorage.server || import.meta.env.VITE_SERVER || 'http://localhost:3000'; },
  set server(v) { localStorage.server = v.trim().replace(/\/+$/, ''); },
  get token() { return localStorage.token || ''; },
  set token(v) { v ? (localStorage.token = v) : localStorage.removeItem('token'); },
  get user() { try { return JSON.parse(localStorage.user); } catch { return null; } },
  set user(v) { v ? (localStorage.user = JSON.stringify(v)) : localStorage.removeItem('user'); },
};

export async function api(method, path, body) {
  let r;
  try {
    r = await fetch(session.server + path, {
      method,
      headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Сервер недоступен');
  }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && session.token && path !== '/api/login') window.dispatchEvent(new Event('logout'));
  if (!r.ok) throw new Error(j.error || `Ошибка ${r.status}`);
  return j;
}

// XHR because fetch has no upload progress.
export function upload(path, body, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', session.server + path);
    x.setRequestHeader('Authorization', `Bearer ${session.token}`);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    x.onload = () => {
      let j = {}; try { j = JSON.parse(x.responseText); } catch {}
      x.status < 300 ? resolve(j) : reject(new Error(j.error || `Ошибка ${x.status}`));
    };
    x.onerror = () => reject(new Error('Сервер недоступен'));
    x.send(body);
  });
}

/** Model bytes by content hash; cached forever since the hash pins the content. */
export async function getModel(hash, onProgress) {
  const url = `${session.server}/api/models/${hash}`;
  const cache = await caches.open('models');
  const hit = await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const r = await fetch(url, { headers: { Authorization: `Bearer ${session.token}` } });
  if (!r.ok) throw new Error('Модель недоступна');
  const total = +r.headers.get('content-length') || 0;
  const reader = r.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (total) onProgress?.(got / total);
  }
  const blob = new Blob(parts);
  await cache.put(url, new Response(blob));
  return blob.arrayBuffer();
}

export async function thumbUrl(hash) {
  const url = `${session.server}/api/models/${hash}/thumb`;
  const cache = await caches.open('thumbs');
  let r = await cache.match(url);
  if (!r) {
    r = await fetch(url, { headers: { Authorization: `Bearer ${session.token}` } });
    if (!r.ok) return null;
    await cache.put(url, r.clone());
  }
  return URL.createObjectURL(await r.blob());
}

/** Auto-reconnecting control socket. */
export function connect(onMessage) {
  let ws, closed = false, delay = 500, timer = null;
  const open = () => {
    if (closed) return; // closed (logout) while a reconnect was pending

    ws = new WebSocket(session.server.replace(/^http/, 'ws') + '/ws');
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => ws.send(JSON.stringify({ t: 'auth', token: session.token }));
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return onMessage(e.data);
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'ready') delay = 500;
      onMessage(m);
    };
    ws.onclose = (e) => {
      if (closed) return;
      if (e.code === 4001) return window.dispatchEvent(new Event('logout'));
      timer = setTimeout(open, (delay = Math.min(delay * 2, 10000)));
      onMessage({ t: 'disconnected' });
    };
  };
  open();
  return {
    send: (m) => ws.readyState === 1 && ws.send(JSON.stringify(m)),
    close: () => { closed = true; clearTimeout(timer); ws.close(); },
  };
}

export const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' МБ' : Math.ceil(b / 1024) + ' КБ');

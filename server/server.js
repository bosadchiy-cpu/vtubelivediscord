// Avatar Link server: accounts, friends by tag, model storage, live tracking relay.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { trimLive2d, trimStoredLive2d } from './live2d.js';

const PORT = +(process.env.PORT ?? 3000);
const DATA = process.env.DATA_DIR || './data';
const MAX_MODEL = 200 * 1024 * 1024;
const MAX_THUMB = 512 * 1024;
const MAX_MODELS_PER_USER = 30;
const MAX_BYTES_PER_USER = 1024 * 1024 * 1024; // all of one account's models together
fs.rmSync(path.join(DATA, 'tmp'), { recursive: true, force: true }); // uploads cut off by a restart
for (const d of ['models', 'thumbs', 'tmp']) fs.mkdirSync(path.join(DATA, d), { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'db.sqlite'));
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, disc INTEGER NOT NULL, pass TEXT NOT NULL, created INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS users_tag ON users(name COLLATE NOCASE, disc);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS friends(a INTEGER NOT NULL, b INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY(a, b));
CREATE INDEX IF NOT EXISTS friends_b ON friends(b);
CREATE TABLE IF NOT EXISTS models(owner INTEGER NOT NULL, hash TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(owner, hash));
CREATE INDEX IF NOT EXISTS models_hash ON models(hash);
`);
const st = {};
const q = (sql) => (st[sql] ??= db.prepare(sql));
// Archives uploaded by clients before 1.3.0 may hold the rest of the user's folder: keep only the model.
// Counts only (no names) go to /health, so a redeploy can be checked from outside.
const live2d = trimStoredLive2d(db, path.join(DATA, 'models'));
if (live2d.trimmed || live2d.failed) console.log(`live2d: trimmed ${live2d.trimmed} archive(s), ${live2d.failed} failed`);

const scrypt = promisify(crypto.scrypt);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tagOf = (u) => `${u.name}#${String(u.disc).padStart(4, '0')}`;
const pub = (u) => ({ id: u.id, tag: tagOf(u) });

async function hashPass(p) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + (await scrypt(p, salt, 32)).toString('hex');
}
// Same work for an unknown tag as for a wrong password, so timing does not reveal which tags exist.
const DUMMY = '00000000000000000000000000000000:' + '0'.repeat(64);
async function checkPass(p, stored = DUMMY) {
  const [salt, h] = stored.split(':');
  const got = await scrypt(p, Buffer.from(salt, 'hex'), 32);
  return crypto.timingSafeEqual(got, Buffer.from(h, 'hex'));
}
function newSession(uid) {
  const token = crypto.randomBytes(32).toString('base64url');
  q('INSERT INTO sessions VALUES(?,?,?)').run(sha(token), uid, Date.now());
  return token;
}
function userByToken(token) {
  if (!token) return null;
  return q('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user WHERE s.token = ?').get(sha(token)) ?? null;
}
// COLLATE NOCASE folds only Latin letters, so names are compared here.
const sameTag = (name, disc) => q('SELECT * FROM users WHERE disc = ?').all(disc).filter((u) => u.name.toLowerCase() === name.toLowerCase());
function userByTag(tag) {
  const t = String(tag ?? '').trim().match(/^(.+)#(\d{1,4})$/);
  const l = t ? sameTag(t[1], +t[2]) : [];
  return l.find((u) => u.name === t[1]) ?? (l.length === 1 ? l[0] : undefined); // old accounts may differ only by case: never guess
}
const areFriends = (a, b) =>
  !!q("SELECT 1 FROM friends WHERE status='ok' AND ((a=? AND b=?) OR (a=? AND b=?))").get(a, b, b, a);
const friendIds = (uid) =>
  q("SELECT CASE WHEN a=? THEN b ELSE a END AS id FROM friends WHERE status='ok' AND (a=? OR b=?)").all(uid, uid, uid).map((r) => r.id);

// shortcut: in-memory rate limit, resets on restart and is per-process; move to a shared store if you run several instances.
const hits = new Map();
function limited(ip, max = 20, windowMs = 10 * 60_000) {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.t > windowMs) return hits.set(ip, { t: now, n: 1 }), false;
  return ++h.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now - h.t > 600_000) hits.delete(k); }, 600_000).unref();

// ---------- live state ----------
const sockets = new Map();  // uid -> Set<ws>
const lives = new Map();    // uid -> { ws, model, kind, schema }
const watchers = new Map(); // streamer uid -> Set<ws>
const views = new Map();    // streamer uid -> framing message (JSON), kept across stream restarts

// A client that stopped reading is dropped before its queue eats the memory; it reconnects and gets the current state.
const post = (w, msg) => (w.bufferedAmount > 1024 * 1024 ? w.terminate() : w.send(msg));
const sendTo = (uid, msg) => { for (const w of sockets.get(uid) ?? []) post(w, msg); };
const notifyFriends = (uid) => { for (const f of friendIds(uid)) sendTo(f, '{"t":"friends"}'); };
function sendViewers(uid) {
  const l = lives.get(uid);
  if (l) post(l.ws, JSON.stringify({ t: 'viewers', n: watchers.get(uid)?.size ?? 0 }));
}
function unwatch(ws) {
  const id = ws.watching;
  if (id == null) return;
  ws.watching = null;
  const set = watchers.get(id);
  if (!set) return;
  set.delete(ws);
  if (!set.size) watchers.delete(id);
  sendViewers(id);
}
function endLive(uid, ws) {
  if (lives.get(uid)?.ws !== ws) return;
  lives.delete(uid);
  for (const w of watchers.get(uid) ?? []) post(w, '{"t":"offline"}');
  notifyFriends(uid);
}
function dropWatchersBetween(a, b) {
  for (const [s, v] of [[a, b], [b, a]]) for (const w of [...(watchers.get(s) ?? [])]) if (w.user === v) { unwatch(w); post(w, '{"t":"offline"}'); }
}

// ---------- http ----------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
};
function send(res, code, body, headers = {}) {
  const json = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(code, { ...CORS, 'Content-Type': 'application/json', ...headers });
  res.end(json);
}
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const fail = (code, msg) => { throw new HttpError(code, msg); };

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 16_384) fail(413, 'Слишком большой запрос'); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { fail(400, 'Неверный JSON'); }
}
// Streams the body to a temp file, hashing as it goes; enforces the size cap while reading.
// pipeline() tears every stream down on any error (client abort, full disk), so nothing leaks or crashes.
async function receiveFile(req, max) {
  if (+req.headers['content-length'] > max) fail(413, 'Файл слишком большой');
  const tmp = path.join(DATA, 'tmp', crypto.randomUUID());
  const hash = crypto.createHash('sha256');
  let size = 0; let head = Buffer.alloc(0);
  try {
    await pipeline(req, async function* (src) {
      for await (const c of src) {
        size += c.length;
        if (size > max) fail(413, 'Файл слишком большой');
        if (head.length < 4) head = Buffer.concat([head, c.subarray(0, 4)]);
        hash.update(c);
        yield c;
      }
    }, fs.createWriteStream(tmp));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e instanceof HttpError ? e : e.code === 'ENOSPC' ? new HttpError(507, 'На сервере закончилось место') : e;
  }
  return { tmp, size, head, hash: hash.digest('hex') };
}
function serveFile(res, file, type) {
  fs.stat(file, (err, s) => {
    if (err) return send(res, 404, { error: 'Нет файла' });
    res.writeHead(200, { ...CORS, 'Content-Type': type, 'Content-Length': s.size, 'Cache-Control': 'private, max-age=31536000, immutable' });
    pipeline(fs.createReadStream(file), res).catch(() => res.destroy()); // client gone or file deleted meanwhile
  });
}
const usedBytes = (uid, except = '') => q('SELECT COALESCE(SUM(size), 0) AS n FROM models WHERE owner = ? AND hash != ?').get(uid, except).n;
const canReadModel = (uid, hash) =>
  q('SELECT owner FROM models WHERE hash = ?').all(hash).some((r) => r.owner === uid || areFriends(uid, r.owner));

const NAME_RE = /^[\p{L}\p{N}_.-]{2,24}$/u;
const MAGIC = { vrm: 'glTF', live2d: 'PK\x03\x04' };

async function route(req, res, url, ip) {
  const p = url.pathname;
  const m = req.method;
  if (m === 'OPTIONS') return send(res, 204, undefined, { 'Access-Control-Max-Age': '7200' });
  if (p === '/health') return send(res, 200, { ok: true, live2d });

  if (m === 'POST' && (p === '/api/register' || p === '/api/login')) {
    if (limited(ip)) fail(429, 'Слишком много попыток, подождите');
    const b = await readJson(req);
    const pass = String(b.password ?? '');
    if (pass.length < 8 || pass.length > 128) fail(400, 'Пароль: от 8 до 128 символов');
    if (p === '/api/register') {
      const name = String(b.name ?? '').trim();
      if (!NAME_RE.test(name)) fail(400, 'Ник: 2–24 символа, буквы, цифры, _ . -');
      const hashed = await hashPass(pass);
      for (let i = 0; i < 50; i++) {
        const disc = crypto.randomInt(1, 10000);
        if (sameTag(name, disc).length) continue;
        try {
          const id = Number(q('INSERT INTO users(name, disc, pass, created) VALUES(?,?,?,?)').run(name, disc, hashed, Date.now()).lastInsertRowid);
          return send(res, 200, { token: newSession(id), user: pub({ id, name, disc }) });
        } catch (e) { if (!String(e.message).includes('UNIQUE')) throw e; }
      }
      fail(409, 'Этот ник занят, выберите другой');
    }
    const u = userByTag(b.tag);
    if (!(await checkPass(pass, u?.pass)) || !u) fail(401, 'Неверный тег или пароль');
    return send(res, 200, { token: newSession(u.id), user: pub(u) });
  }

  const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
  const me = userByToken(token);
  if (!me) fail(401, 'Нужно войти');

  if (m === 'GET' && p === '/api/me') return send(res, 200, pub(me));
  if (m === 'POST' && p === '/api/logout') { q('DELETE FROM sessions WHERE token = ?').run(sha(token)); return send(res, 200, {}); }

  if (m === 'GET' && p === '/api/friends') {
    const rows = q(`SELECT f.a, f.status, u.id, u.name, u.disc FROM friends f
      JOIN users u ON u.id = CASE WHEN f.a = ? THEN f.b ELSE f.a END WHERE f.a = ? OR f.b = ?`).all(me.id, me.id, me.id);
    return send(res, 200, rows.map((r) => ({
      ...pub(r),
      status: r.status === 'ok' ? 'friend' : r.a === me.id ? 'outgoing' : 'incoming',
      online: r.status === 'ok' && sockets.has(r.id),
      live: r.status === 'ok' && lives.has(r.id),
    })));
  }
  if (m === 'POST' && p === '/api/friends') {
    if (limited(ip + ' friends', 60)) fail(429, 'Слишком много запросов, подождите');
    const u = userByTag((await readJson(req)).tag);
    if (!u) fail(404, 'Пользователь с таким тегом не найден');
    if (u.id === me.id) fail(400, 'Это ваш собственный тег');
    if (areFriends(me.id, u.id)) return send(res, 200, { status: 'friend' });
    const theirs = q('SELECT status FROM friends WHERE a = ? AND b = ?').get(u.id, me.id);
    if (theirs) q("UPDATE friends SET status = 'ok' WHERE a = ? AND b = ?").run(u.id, me.id);
    else q("INSERT OR IGNORE INTO friends VALUES(?, ?, 'pending')").run(me.id, u.id);
    sendTo(u.id, '{"t":"friends"}'); sendTo(me.id, '{"t":"friends"}');
    return send(res, 200, { status: theirs ? 'friend' : 'outgoing' });
  }
  let r;
  if (m === 'POST' && (r = p.match(/^\/api\/friends\/(\d+)\/accept$/))) {
    const other = +r[1];
    if (!q("UPDATE friends SET status = 'ok' WHERE a = ? AND b = ? AND status = 'pending'").run(other, me.id).changes) fail(404, 'Заявка не найдена');
    sendTo(other, '{"t":"friends"}'); sendTo(me.id, '{"t":"friends"}');
    return send(res, 200, {});
  }
  if (m === 'DELETE' && (r = p.match(/^\/api\/friends\/(\d+)$/))) {
    const other = +r[1];
    q('DELETE FROM friends WHERE (a = ? AND b = ?) OR (a = ? AND b = ?)').run(me.id, other, other, me.id);
    dropWatchersBetween(me.id, other);
    sendTo(other, '{"t":"friends"}'); sendTo(me.id, '{"t":"friends"}');
    return send(res, 200, {});
  }

  if (m === 'GET' && p === '/api/models') {
    return send(res, 200, q('SELECT hash, kind, name, size, created FROM models WHERE owner = ? ORDER BY created DESC').all(me.id));
  }
  if (m === 'PUT' && p === '/api/models') {
    const kind = url.searchParams.get('kind');
    const name = String(url.searchParams.get('name') ?? '').trim().slice(0, 64) || 'Модель';
    if (!MAGIC[kind]) fail(400, 'Неизвестный формат');
    if (q('SELECT COUNT(*) AS n FROM models WHERE owner = ?').get(me.id).n >= MAX_MODELS_PER_USER) fail(400, `Не больше ${MAX_MODELS_PER_USER} моделей`);
    const full = 'Место для моделей закончилось (1 ГБ на аккаунт). Удалите ненужные модели.';
    if (usedBytes(me.id) + (+req.headers['content-length'] || 0) > MAX_BYTES_PER_USER) fail(400, full);
    const f = await receiveFile(req, MAX_MODEL);
    if (f.head.toString('latin1') !== MAGIC[kind]) { fs.rmSync(f.tmp, { force: true }); fail(400, 'Файл не похож на модель этого формата'); }
    if (kind === 'live2d') {
      // Older clients zip the whole folder: store only the model's own files.
      let out = null;
      try { out = trimLive2d(fs.readFileSync(f.tmp)); } catch {}
      if (out) { fs.writeFileSync(f.tmp, out); Object.assign(f, { size: out.length, hash: crypto.createHash('sha256').update(out).digest('hex') }); }
    }
    // Checked again after the upload: parallel uploads all passed the first check.
    const again = q('SELECT COUNT(*) AS n FROM models WHERE owner = ? AND hash != ?').get(me.id, f.hash).n;
    if (again >= MAX_MODELS_PER_USER || usedBytes(me.id, f.hash) + f.size > MAX_BYTES_PER_USER) {
      fs.rmSync(f.tmp, { force: true });
      fail(400, again >= MAX_MODELS_PER_USER ? `Не больше ${MAX_MODELS_PER_USER} моделей` : full);
    }
    const dest = path.join(DATA, 'models', f.hash);
    if (fs.existsSync(dest)) fs.rmSync(f.tmp, { force: true }); else fs.renameSync(f.tmp, dest);
    q('INSERT OR REPLACE INTO models VALUES(?,?,?,?,?,?)').run(me.id, f.hash, kind, name, f.size, Date.now());
    return send(res, 200, { hash: f.hash, kind, name, size: f.size });
  }
  if ((r = p.match(/^\/api\/models\/([0-9a-f]{64})(\/thumb)?$/))) {
    const [, hash, thumb] = r;
    if (m === 'GET') {
      if (!canReadModel(me.id, hash)) fail(404, 'Модель недоступна');
      return thumb ? serveFile(res, path.join(DATA, 'thumbs', hash + '.png'), 'image/png') : serveFile(res, path.join(DATA, 'models', hash), 'application/octet-stream');
    }
    const own = q('SELECT 1 FROM models WHERE owner = ? AND hash = ?').get(me.id, hash);
    if (!own) fail(404, 'Модель не найдена');
    if (m === 'PUT' && thumb) {
      const f = await receiveFile(req, MAX_THUMB);
      if (f.head.toString('latin1') !== '\x89PNG') { fs.rmSync(f.tmp, { force: true }); fail(400, 'Нужен PNG'); }
      fs.renameSync(f.tmp, path.join(DATA, 'thumbs', hash + '.png'));
      return send(res, 200, {});
    }
    if (m === 'DELETE' && !thumb) {
      q('DELETE FROM models WHERE owner = ? AND hash = ?').run(me.id, hash);
      if (!q('SELECT 1 FROM models WHERE hash = ?').get(hash)) {
        fs.rmSync(path.join(DATA, 'models', hash), { force: true });
        fs.rmSync(path.join(DATA, 'thumbs', hash + '.png'), { force: true });
      }
      return send(res, 200, {});
    }
  }
  fail(404, 'Не найдено');
}

const server = http.createServer(async (req, res) => {
  // The proxy (Traefik) appends the address it saw; anything before it was sent by the client and can be forged.
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',').at(-1).trim();
  try { await route(req, res, new URL(req.url, 'http://x'), ip); }
  catch (e) {
    const known = e instanceof HttpError; // other errors have text codes ('ECONNRESET' when an upload is cut), not an HTTP status
    if (!known) console.error(e);
    // An unread request body would otherwise be taken for the next request on this connection.
    if (!res.headersSent) send(res, known ? e.code : 500, { error: known ? e.message : 'Ошибка сервера' }, req.complete ? {} : { Connection: 'close' });
    else res.destroy();
  }
});
// Large models over slow uplinks take longer than Node's default 5 minutes; headersTimeout still guards idle sockets.
server.requestTimeout = 60 * 60_000;

// ---------- websocket ----------
// Text = JSON control, binary = tracking frames relayed untouched to watchers.
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
server.on('upgrade', (req, sock, head) => {
  if (req.url.split('?')[0] !== '/ws') return sock.destroy();
  wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws));
});

wss.on('connection', (ws) => {
  ws.user = null; ws.watching = null; ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => ws.terminate()); // oversized or malformed frames: drop this client, never the server
  const authTimer = setTimeout(() => ws.user || ws.close(4000, 'auth timeout'), 5000); // 4001 would log the user out

  const handle = (data, isBinary) => {
    const uid = ws.user;
    if (isBinary) {
      if (uid == null || lives.get(uid)?.ws !== ws) return;
      // Slow viewers skip frames instead of buffering latency: 16 KB is about half a second at 60 FPS.
      for (const w of watchers.get(uid) ?? []) if (w.bufferedAmount < 16384) w.send(data, { binary: true });
      return;
    }
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (uid == null) {
      const u = msg.t === 'auth' && userByToken(String(msg.token));
      if (!u) return ws.close(4001, 'auth');
      clearTimeout(authTimer);
      ws.user = u.id;
      const first = !sockets.has(u.id);
      if (first) sockets.set(u.id, new Set());
      sockets.get(u.id).add(ws);
      ws.send('{"t":"ready"}');
      if (first) notifyFriends(u.id);
      return;
    }
    switch (msg.t) {
      case 'live': {
        const model = q('SELECT kind FROM models WHERE owner = ? AND hash = ?').get(uid, String(msg.model));
        if (!model) return post(ws, '{"t":"error","msg":"Модель не загружена на сервер"}');
        const prev = lives.get(uid);
        if (prev && prev.ws !== ws) prev.ws.close(4002, 'replaced');
        lives.set(uid, { ws, model: String(msg.model), kind: model.kind, schema: null });
        const live = JSON.stringify({ t: 'live', id: uid, model: String(msg.model), kind: model.kind });
        for (const w of watchers.get(uid) ?? []) post(w, live);
        notifyFriends(uid); sendViewers(uid);
        return;
      }
      case 'schema': {
        const l = lives.get(uid);
        if (l?.ws !== ws) return;
        l.schema = JSON.stringify({ t: 'schema', bones: msg.bones ?? [], blends: msg.blends ?? [], params: msg.params ?? [], v: msg.v | 0, meta: msg.meta ?? null });
        for (const w of watchers.get(uid) ?? []) post(w, l.schema);
        return;
      }
      case 'view': {
        const n = (x, lo, hi, d) => (Number.isFinite(+x) ? Math.min(hi, Math.max(lo, +x)) : d);
        const v = JSON.stringify({ t: 'view', cx: n(msg.cx, -1, 1, 0), cy: n(msg.cy, -0.5, 1.5, 0.5), h: n(msg.h, 0.1, 2, 1.1) });
        views.set(uid, v);
        for (const w of watchers.get(uid) ?? []) post(w, v);
        return;
      }
      case 'stop': return endLive(uid, ws);
      case 'watch': {
        const id = +msg.id;
        if (!areFriends(uid, id)) return post(ws, '{"t":"error","msg":"Вы не друзья"}');
        unwatch(ws);
        if (!watchers.has(id)) watchers.set(id, new Set());
        watchers.get(id).add(ws);
        ws.watching = id;
        const l = lives.get(id);
        post(ws, l ? JSON.stringify({ t: 'live', id, model: l.model, kind: l.kind }) : '{"t":"offline"}');
        if (l?.schema) post(ws, l.schema);
        if (views.has(id)) post(ws, views.get(id));
        sendViewers(id);
        return;
      }
      case 'unwatch': return unwatch(ws);
    }
  };
  ws.on('message', (data, isBinary) => {
    try { handle(data, isBinary); } catch (e) { console.error(e); ws.terminate(); }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    unwatch(ws);
    const uid = ws.user;
    if (uid == null) return;
    endLive(uid, ws);
    const set = sockets.get(uid);
    set?.delete(ws);
    if (set && !set.size) { sockets.delete(uid); notifyFriends(uid); }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 30_000).unref();

// Redeploy: tell clients to reconnect instead of letting Docker kill the process.
process.on('SIGTERM', () => {
  for (const ws of wss.clients) ws.close(1012, 'restart');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
});

server.listen(PORT, () => console.log(`avatar-link server on :${server.address().port}`));
export { server };

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { api, upload, connect, getModel, keepModel, avatarUrl, mailState, nickOf, loginOf, formerName, session } from '../src/api.js';

const { WebSocketServer } = createRequire(new URL('../../server/package.json', import.meta.url))('ws');
const limits = { tries: 3, first: 150, stall: 150 };
const until = async (ok) => { for (let i = 0; !ok(); i++) { assert.ok(i < 300, 'nothing happened in 3 s'); await new Promise((r) => setTimeout(r, 10)); } };

globalThis.localStorage = { token: 'secret', removeItem(k) { delete this[k]; } };
globalThis.window = new EventTarget();
const stores = new Map();
globalThis.caches = {
  open: async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    return { match: async (u) => m.get(u)?.clone(), put: async (u, r) => { m.delete(u); m.set(u, r); }, keys: async () => [...m.keys()], delete: async (u) => m.delete(u) };
  },
};

// Each path takes its next answer from `plan`; the last one stays. `log` lists what arrived.
const plan = new Map(), log = [];
const data = Buffer.alloc(300_000, 7);
const answers = {
  hang() {},
  headers(res) { res.writeHead(200, { 'Content-Length': data.length }); res.flushHeaders(); },
  half(res) { res.writeHead(200, { 'Content-Length': data.length }); res.write(data.subarray(0, 100_000)); },
  cut(res) { answers.half(res); setTimeout(() => res.destroy(), 30); },
  file(res) { res.writeHead(200, { 'Content-Length': data.length }); res.end(data); },
  json(res) { res.end('{"ok":true}'); },
  mailOff(res) { res.end('{"ok":true,"mail":"off"}'); },
  mailOk(res) { res.end('{"ok":true,"mail":"ok"}'); },
  mailBad(res) { res.end('{"ok":true,"mail":"auth"}'); },
  gone(res) { res.writeHead(404).end('{"error":"Не найдено"}'); },
  down(res) { res.writeHead(503).end(); },
  signedOut(res) { res.writeHead(401).end('{"error":"Нужно войти"}'); },
};
const server = http.createServer((req, res) => {
  log.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`.trim());
  const steps = plan.get(req.url) ?? ['json'];
  answers[steps.length > 1 ? steps.shift() : steps[0]](res);
});
let onSocket;
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => onSocket(ws));
before(async () => { await new Promise((r) => server.listen(0, '127.0.0.1', r)); session.server = `http://127.0.0.1:${server.address().port}`; });
after(() => { for (const ws of wss.clients) ws.terminate(); server.closeAllConnections(); server.close(); });
const seen = (text) => log.filter((l) => l.includes(text)).length;

for (const bad of ['hang', 'headers', 'half', 'cut', 'down']) {
  test(`model download starts over after: ${bad}`, async () => {
    plan.set(`/api/models/${bad}`, [bad, 'file']);
    const progress = [];
    assert.deepEqual(Buffer.from(await getModel(bad, (p) => progress.push(p), limits)), data);
    assert.equal(progress.at(-1), 1);
    await getModel(bad, null, limits);
    assert.equal(seen(`/models/${bad}`), 2, 'the second showing comes from the cache');
  });
}

test('a model that never arrives whole is an error and is not cached; 404 is final', async () => {
  plan.set('/api/models/broken', ['cut']);
  await assert.rejects(getModel('broken', null, { ...limits, tries: 2 }), /Сервер недоступен\. Проверьте интернет, VPN, дату и время/);
  assert.ok(!stores.get('models').has(`${session.server}/api/models/broken`));
  plan.set('/api/models/none', ['gone']);
  await assert.rejects(getModel('none', null, limits), /Модель недоступна/);
  assert.equal(seen('/models/none'), 1);
});

test('an uploaded model is served from the cache, which keeps the newest 30', async () => {
  for (let i = 0; i < 40; i++) await keepModel(`mine${i}`, new Uint8Array([i]));
  assert.deepEqual(new Uint8Array(await getModel('mine39')), new Uint8Array([39]));
  assert.equal(seen('mine'), 0);
  assert.equal(stores.get('models').size, 30);
  assert.ok(stores.get('models').has(`${session.server}/api/models/mine10`));
});

test('a profile picture is fetched once with the token; a refused one is just absent', async () => {
  plan.set('/api/avatars/face', ['file']);
  plan.set('/api/avatars/hidden', ['gone']);
  assert.match(await avatarUrl('face', limits), /^blob:/);
  assert.match(await avatarUrl('face', limits), /^blob:/);
  assert.deepEqual(log.filter((l) => l.includes('/avatars/')), ['GET /api/avatars/face Bearer secret']);
  assert.equal(await avatarUrl('hidden', limits), null);
});

test('only the nick is shown; an old server and an old stored sign-in have just the tag', () => {
  assert.deepEqual([{ tag: 'Мика#0042', nick: 'Мика0042' }, { tag: 'Мика#0042' }, { tag: 'Без входа#' }].map(nickOf), ['Мика0042', 'Мика', 'Без входа']);
  assert.deepEqual([{ tag: 'Мика#0042', nick: 'Мика0042' }, { tag: 'Мика#0042' }].map(loginOf), ['Мика0042', 'Мика#0042']);
  assert.deepEqual([{ tag: 'Мика#0042', nick: 'Мика0042' }, { tag: 'Мика#0042', nick: 'Мика' }, { tag: 'Мика#0042' }].map(formerName), ['Мика', '', '']);
});

test('GET is retried, POST waits for a working connection and is sent once', async () => {
  plan.set('/api/friends', ['hang', 'json']);
  assert.deepEqual(await api('GET', '/api/friends', undefined, limits), { ok: true });
  assert.equal(seen('GET /api/friends'), 2);
  plan.set('/health', ['hang', 'json']);
  plan.set('/api/logout', ['down']);
  const call = api('POST', '/api/logout', undefined, limits);
  session.token = ''; // logout() does this without waiting
  await assert.rejects(call, /Ошибка 503/);
  session.token = 'secret';
  assert.equal(seen('/health'), 2);
  assert.deepEqual(log.filter((l) => l.startsWith('POST')), ['POST /api/logout Bearer secret']);
});

test('mail is offered only if the server has it: not by an old one, not without a login', async () => {
  const says = [];
  for (const answer of ['json', 'mailOff', 'mailOk', 'mailBad']) { plan.set('/health', [answer]); says.push(await mailState()); }
  plan.delete('/health');
  assert.deepEqual(says, ['', '', 'ok', 'auth']);
});

test('401 logs out only the session that asked', async () => {
  let outs = 0;
  window.addEventListener('logout', () => outs++);
  plan.set('/api/me', ['signedOut']);
  await assert.rejects(api('GET', '/api/me', undefined, limits), /Нужно войти/);
  assert.equal(outs, 1);
  const old = api('GET', '/api/me', undefined, limits);
  session.token = 'new';
  await assert.rejects(old, /Нужно войти/);
  assert.equal(outs, 1);
});

test('upload lives as long as it moves and ends with an error when it stops', async () => {
  let x;
  globalThis.XMLHttpRequest = class {
    upload = {};
    constructor() { x = this; }
    open() {} setRequestHeader() {} send() { this.sent = true; }
    abort() { this.aborted = true; this.onloadend(); }
  };
  const start = () => { x = null; return upload('/api/models', data, null, { ...limits, stall: 100, answer: 200 }); };
  const slow = start();
  await until(() => x?.sent);
  for (let i = 1; i <= 5; i++) { await new Promise((r) => setTimeout(r, 50)); x.upload.onprogress({ lengthComputable: true, loaded: i, total: 5 }); }
  await new Promise((r) => setTimeout(r, 130)); // the answer may take longer than a stall
  Object.assign(x, { status: 200, responseText: '{"hash":"h"}' }); x.onload(); x.onloadend();
  assert.deepEqual(await slow, { hash: 'h' });
  assert.ok(!x.aborted);
  await assert.rejects(start(), /Загрузка остановилась/);
  assert.ok(x.aborted);
});

test('socket: silent server, ping, online, sleep, refusal, close', async (t) => {
  const got = [], says = [];
  let sockets = 0;
  onSocket = (ws) => {
    const n = ++sockets;
    ws.on('message', (d) => { const m = JSON.parse(d); got.push(`${n} ${m.t}`); if (m.t === 'auth' && n > 1) ws.send('{"t":"ready"}'); });
  };
  const c = connect((m) => says.push(m.t), { ready: 100, ping: 30 });
  await until(() => got.includes('2 ping'));
  assert.deepEqual(got.slice(0, 3), ['1 auth', '2 auth', '2 ping']);
  assert.deepEqual(says, ['disconnected', 'ready']);
  window.dispatchEvent(new Event('online'));
  await until(() => got.includes('3 ping'));
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 3_600_000);
  await until(() => got.includes('4 ping'));
  assert.equal(sockets, 4, 'one reconnect per reason');
  onSocket = (ws) => { sockets++; ws.close(1013); };
  for (const ws of wss.clients) ws.close(1012);
  await new Promise((r) => setTimeout(r, 1300)); // refused at 1 s, the next try 2 s later
  assert.equal(sockets, 5);
  c.close();
  window.dispatchEvent(new Event('online'));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sockets, 5);
});

test('socket: 4001 logs out and stays closed', async () => {
  let outs = 0, sockets = 0;
  window.addEventListener('logout', () => outs++);
  onSocket = (ws) => { sockets++; ws.close(4001); };
  connect(() => {}, { ready: 100, ping: 30 });
  await until(() => outs);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual([outs, sockets], [1, 1]);
});

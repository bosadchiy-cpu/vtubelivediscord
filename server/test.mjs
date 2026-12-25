// End-to-end self-check: register, friend by tag, upload, go live, relay a frame, unfriend.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'alink-'));
process.env.PORT = '0';
const { server } = await import('./server.js');
await new Promise((r) => server.listening ? r() : server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;

const api = async (token, method, p, body, raw) => {
  const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}` }, body: raw ?? (body && JSON.stringify(body)) });
  const j = r.headers.get('content-type')?.includes('json') ? await r.json() : await r.arrayBuffer();
  return { status: r.status, j };
};
const reg = (name) => api('', 'POST', '/api/register', { name, password: 'password123' }).then((r) => r.j);
const sock = (token) => new Promise((res) => {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  const inbox = [];
  ws.on('message', (d, bin) => inbox.push(bin ? d : JSON.parse(d)));
  ws.next = async (pred) => { for (let i = 0; i < 100; i++) { const k = inbox.findIndex(pred); if (k >= 0) return inbox.splice(k, 1)[0]; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timeout'); };
  ws.on('open', () => { ws.send(JSON.stringify({ t: 'auth', token })); ws.next((m) => m.t === 'ready').then(() => res(ws)); });
});

// A sign-in that is late, not wrong, must not log the user out (4001). Awaited at the end, it takes 5 s.
const late = new Promise((r) => new WebSocket(base.replace('http', 'ws') + '/ws').on('close', r));

const a = await reg('Alice'), b = await reg('Боб');
assert.match(a.user.tag, /^Alice#\d{4}$/);
assert.equal((await api('', 'POST', '/api/login', { tag: a.user.tag, password: 'wrongpass1' })).status, 401);
assert.equal((await api('', 'POST', '/api/login', { tag: a.user.tag.toLowerCase(), password: 'password123' })).status, 200);

// Not friends yet: cannot watch or download.
const vrm = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(100, 1)]);
assert.equal((await api(a.token, 'PUT', '/api/models?kind=live2d&name=x', null, vrm)).status, 400, 'magic check');
const up = await api(a.token, 'PUT', '/api/models?kind=vrm&name=Test', null, vrm);
assert.equal(up.status, 200);
const hash = up.j.hash;
assert.equal((await api(b.token, 'GET', `/api/models/${hash}`)).status, 404);

// Friend request + accept.
assert.equal((await api(a.token, 'POST', '/api/friends', { tag: b.user.tag })).j.status, 'outgoing');
assert.equal((await api(b.token, 'GET', '/api/friends')).j[0].status, 'incoming');
assert.equal((await api(b.token, 'POST', `/api/friends/${a.user.id}/accept`)).status, 200);
assert.equal((await api(b.token, 'GET', `/api/models/${hash}`)).j.byteLength, vrm.length);

// Live relay.
const wa = await sock(a.token), wb = await sock(b.token);
wb.send(JSON.stringify({ t: 'watch', id: a.user.id }));
await wb.next((m) => m.t === 'offline');
wa.send(JSON.stringify({ t: 'live', model: hash }));
assert.equal((await wb.next((m) => m.t === 'live')).kind, 'vrm');
assert.equal((await wa.next((m) => m.t === 'viewers')).n, 1);
wa.send(JSON.stringify({ t: 'view', cx: 0, cy: 0.8, h: 99 }));
const view = await wb.next((m) => m.t === 'view');
assert.deepEqual([view.cy, view.h], [0.8, 2], 'framing relayed and clamped');
wa.send(JSON.stringify({ t: 'schema', v: 1, bones: ['Head'], blends: ['A'] }));
assert.deepEqual((await wb.next((m) => m.t === 'schema')).bones, ['Head']);
wa.send(Buffer.from([1, 2, 3]));
assert.deepEqual([...(await wb.next(Buffer.isBuffer))], [1, 2, 3]);
assert.equal((await api(b.token, 'GET', '/api/friends')).j[0].live, true);

// A viewer joining later gets the current framing right away.
const wc = await sock(b.token);
wc.send(JSON.stringify({ t: 'watch', id: a.user.id }));
assert.equal((await wc.next((m) => m.t === 'view')).cy, 0.8, 'late viewer gets framing');
wc.close();

// A viewer that stopped reading is dropped, the others get everything.
const stuck = await sock(b.token);
stuck.send(JSON.stringify({ t: 'watch', id: a.user.id }));
await stuck.next((m) => m.t === 'schema');
const dropped = new Promise((r) => stuck.on('close', r));
stuck.pause();
for (let v = 2; v <= 150; v++) { wa.send(JSON.stringify({ t: 'schema', v, bones: ['x'.repeat(60_000)] })); await wb.next((m) => m.v === v); }
stuck.resume();
assert.equal(await dropped, 1006);

// Unfriend cuts the stream and access.
await api(b.token, 'DELETE', `/api/friends/${a.user.id}`);
await wb.next((m) => m.t === 'offline');
assert.equal((await api(b.token, 'GET', `/api/models/${hash}`)).status, 404);

// Broken paths and bodies cut in the middle (a closed app, a lost network) cannot either.
const auth = `Authorization: Bearer ${a.token}\r\nContent-Length: 1000\r\n\r\n`;
for (const bad of ['GET // HTTP/1.1\r\nHost: x\r\n\r\n', 'GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
  'POST /api/login HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{', `PUT /api/models?kind=vrm HTTP/1.1\r\nHost: x\r\n${auth}glTF`]) {
  const s = net.connect(server.address().port, '127.0.0.1', () => s.write(bad));
  s.on('error', () => {});
  await new Promise((r) => setTimeout(r, 100));
  s.destroy();
}
// Hostile clients cannot take the server down: null or number JSON, an oversized frame, an object that is no string.
for (const bad of ['null', '7', 'x'.repeat(70 * 1024), '{"t":"auth","token":{"toString":1}}']) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  ws.on('error', () => {});
  await new Promise((r) => ws.on('open', r));
  ws.send(bad);
  await new Promise((r) => setTimeout(r, 150));
  ws.terminate();
}
assert.equal((await fetch(base + '/health')).status, 200, 'server survives malformed WebSocket input');
assert.equal((await fetch(base + '/api/me', { method: 'OPTIONS' })).headers.get('access-control-max-age'), '7200');
assert.equal((await api('', 'POST', '/api/login', { tag: 'Nobody#0001', password: 'password123' })).status, 401);
assert.equal((await api(a.token, 'POST', '/api/friends', { tag: b.user.tag })).j.status, 'outgoing', 'unfriended: a new request');
assert.equal((await api(b.token, 'POST', '/api/friends', { tag: a.user.tag })).j.status, 'friend');
assert.equal((await api(a.token, 'POST', '/api/friends', { tag: b.user.tag })).j.status, 'friend', 'already friends stays friends');

// Live2D archives from old clients (whole folder, private photos) keep only the model's files.
const zlib = await import('node:zlib');
const { entries, trimLive2d, trimStoredLive2d } = await import('./live2d.js');
const zip = (files) => {
  const loc = [], cen = []; let off = 0;
  for (const [name, text, deflate] of files) {
    const raw = Buffer.from(text), data = deflate ? zlib.deflateRawSync(raw) : raw, n = Buffer.from(name);
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(deflate ? 8 : 0, 8);
    h.writeUInt32LE(zlib.crc32(raw), 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(deflate ? 8 : 0, 10);
    c.writeUInt32LE(zlib.crc32(raw), 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    loc.push(h, n, data); cen.push(c, n); off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(cen), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...loc, cd, e]);
};
const model3 = JSON.stringify({ Version: 3, FileReferences: { Moc: 'm.moc3', Textures: ['tex/0.png'], Motions: { Idle: [{ File: 'mo/i.motion3.json' }] } } });
const folder = zip([['m.model3.json', model3, true], ['m.moc3', 'MOC3data', false], ['tex/0.png', 'PNGtexture', false], ['mo/i.motion3.json', '{}', true],
  ['private/photo.jpg', 'my private photo', false], ['other/x.model3.json', '{}', true], ['notes.json', '{""secret"":1}', true]]);
const want = ['m.model3.json', 'm.moc3', 'tex/0.png', 'mo/i.motion3.json'];
const l2 = await api(a.token, 'PUT', '/api/models?kind=live2d&name=L2D', null, folder);
assert.equal(l2.status, 200);
const got = Buffer.from((await api(a.token, 'GET', `/api/models/${l2.j.hash}`)).j);
assert.deepEqual(entries(got).map((x) => x.name), want, 'upload keeps only the model files');
assert.ok(got.includes(Buffer.from('PNGtexture')) && !got.includes(Buffer.from('my private photo')));
assert.equal(l2.j.size, got.length);
// Crafted archives cannot fill the server's memory: a huge model3.json, packed or not, and entries that share their bytes.
const big = `{"FileReferences":[${'{},'.repeat(2_000_000)}{}]}`;
assert.throws(() => trimLive2d(zip([['m.model3.json', big, true]])), { code: 'ERR_BUFFER_TOO_LARGE' });
assert.throws(() => trimLive2d(zip([['m.model3.json', big, false]])), /too big/);
const one = zip([['m.model3.json', model3, true], ['m.moc3', 'x'.repeat(10000), false], ['notes.json', '{}', false]]);
const at = one.lastIndexOf('m.moc3') - 46, moc = one.subarray(at, at + 52), end = Buffer.from(one.subarray(-22));
end.writeUInt16LE(5, 10);
const shared = Buffer.concat([one.subarray(0, at), moc, moc, one.subarray(at, -22), end]);
assert.equal(entries(shared).length, 5);
assert.throws(() => trimLive2d(shared), /overlapping/);
// Archives already stored before this version are trimmed in place, once.
const { DatabaseSync } = await import('node:sqlite');
const db2 = new DatabaseSync(path.join(process.env.DATA_DIR, 'db.sqlite'));
const old = 'f'.repeat(64);
fs.writeFileSync(path.join(process.env.DATA_DIR, 'models', old), folder);
db2.prepare("INSERT INTO models VALUES(?, ?, 'live2d', 'Old', ?, ?)").run(a.user.id, old, folder.length, Date.now());
assert.deepEqual(trimStoredLive2d(db2, path.join(process.env.DATA_DIR, 'models')), { trimmed: 1, failed: 0 });
assert.deepEqual(trimStoredLive2d(db2, path.join(process.env.DATA_DIR, 'models')), { trimmed: 0, failed: 0 }, 'idempotent');
const stored = fs.readFileSync(path.join(process.env.DATA_DIR, 'models', old));
assert.deepEqual(entries(stored).map((x) => x.name), want);
assert.equal(db2.prepare('SELECT size FROM models WHERE hash = ?').get(old).size, stored.length);

// Tags ignore the case in any alphabet; accounts that already differ only by case are found by the exact tag only.
const login = async (tag) => { const r = await api('', 'POST', '/api/login', { tag, password: 'password123' }); return r.j.user?.id ?? r.status; };
const mika = (await reg('Мика')).user, num = mika.tag.slice(-5);
assert.equal(await login('мИКА' + num), mika.id);
assert.equal((await api(a.token, 'POST', '/api/friends', { tag: 'мика' + num })).j.status, 'outgoing');
const twin = Number(db2.prepare("INSERT INTO users(name, disc, pass, created) SELECT 'мика', disc, pass, 0 FROM users WHERE id = ?").run(mika.id).lastInsertRowid);
assert.deepEqual([await login('Мика' + num), await login('мика' + num), await login('МИКА' + num)], [mika.id, twin, 401]);
db2.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9999) INSERT INTO users(name, disc, pass, created) SELECT 'Жук', i, '', 0 FROM n");
assert.match((await reg('жук')).error, /занят/, 'no new account that differs only by case');
db2.close();
assert.equal(await late, 4000);

wa.close(); wb.close(); server.close();
console.log('server ok');
process.exit(0);

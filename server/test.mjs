// End-to-end self-check: register, friend by nick, upload, go live, relay a frame, unfriend.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { inspect } from 'node:util';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { GMAIL } from './mail.js';
import { fake } from './fake-smtp.mjs';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'alink-'));
process.env.PORT = '0';
delete process.env.SMTP_USER; delete process.env.SMTP_PASS; // never the real mail
const { server } = await import('./server.js');
await new Promise((r) => server.listening ? r() : server.once('listening', r));
let base = `http://127.0.0.1:${server.address().port}`;

let ip = 0; // every call from another address: only the test of the limit wants the limit
const api = async (token, method, p, body, raw, from = `test${++ip}`) => {
  const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': from }, body: raw ?? (body && JSON.stringify(body)) });
  const j = r.headers.get('content-type')?.includes('json') ? await r.json() : await r.arrayBuffer();
  return { status: r.status, j, type: r.headers.get('content-type'), sniff: r.headers.get('x-content-type-options') };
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

// Without a mail login there is no trace of the mail routes, and an address is not kept.
assert.equal((await (await fetch(base + '/health')).json()).mail, 'off');
for (const [p, body] of [['forgot', { tag: 'Alice' }], ['reset', { tag: 'Alice', code: '1', password: 'password123' }]]) assert.equal((await api('', 'POST', '/api/' + p, body)).status, 401);
for (const [m, p] of [['GET', ''], ['PUT', ''], ['DELETE', ''], ['POST', '/send'], ['POST', '/confirm']]) assert.equal((await api(a.token, m, '/api/me/mail' + p, m === 'GET' ? null : {})).status, 404);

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
const db2 = new DatabaseSync(path.join(process.env.DATA_DIR, 'db.sqlite'));
const old = 'f'.repeat(64);
fs.writeFileSync(path.join(process.env.DATA_DIR, 'models', old), folder);
db2.prepare("INSERT INTO models VALUES(?, ?, 'live2d', 'Old', ?, ?)").run(a.user.id, old, folder.length, Date.now());
assert.deepEqual(trimStoredLive2d(db2, path.join(process.env.DATA_DIR, 'models')), { trimmed: 1, failed: 0 });
assert.deepEqual(trimStoredLive2d(db2, path.join(process.env.DATA_DIR, 'models')), { trimmed: 0, failed: 0 }, 'idempotent');
const stored = fs.readFileSync(path.join(process.env.DATA_DIR, 'models', old));
assert.deepEqual(entries(stored).map((x) => x.name), want);
assert.equal(db2.prepare('SELECT size FROM models WHERE hash = ?').get(old).size, stored.length);

db2.close();

// Nicks are unique in any alphabet, ignoring case; two at the same moment: one wins.
const login = async (tag) => { const r = await api('', 'POST', '/api/login', { tag, password: 'password123' }); return r.j.user?.id ?? r.status; };
const add = async (who, tag) => { const r = await api(who.token, 'POST', '/api/friends', { tag }); return r.j.status ?? r.status; };
assert.deepEqual([a.user.nick, b.user.nick, a.user.ava], ['Alice', 'Боб', null]);
for (const [first, ...same] of [['Мика', 'мИКА', 'МИКА'], ['Straße', 'STRASSE'], ['Йод', 'И\u0306од']]) {
  const u = await reg(first);
  assert.equal(u.user.nick, first);
  for (const n of same) {
    assert.match((await reg(n)).error, /Этот ник занят/, n);
    assert.equal(await login(n), u.user.id, n);
  }
  assert.equal(await login(u.user.tag), u.user.id);
}
const race = await Promise.all(['Гонка', 'гонка', 'ГОНКА', 'гОнка'].map((name) => api('', 'POST', '/api/register', { name, password: 'password123' })));
assert.deepEqual(race.map((r) => r.status).sort(), [200, 409, 409, 409]);
// No copy that looks the same: invisible letters, letters of two alphabets, full-width letters.
await reg('Мила');
for (const n of ['Мила\u3164', 'Мила\u115f', '\u3164\u3164']) assert.match((await reg(n)).error, /2–24 символа/, escape(n));
for (const n of ['Mила', 'Μила', 'MИЛA']) assert.match((await reg(n)).error, /похож/, escape(n));
// Alphabets and digits mix freely; a copy made of look-alikes is taken.
for (const n of ['DJ_Лера', 'Лера2024', 'Кот.Cat-7']) assert.equal((await reg(n)).user?.nick, n);
await reg('Рома');
for (const n of ['Marla', 'Maria', 'Артём', 'Артем']) assert.equal((await reg(n)).user?.nick, n);
for (const n of ['Poma', 'POMA', 'Р0ма', 'Кот.Саt-7', 'Mar1a', 'M\u0410R\u0406A', 'Арт\u00ebм']) assert.match((await reg(n)).error, /похож/, escape(n));
const mila = (await reg('Ｍila')).user;
assert.equal(mila.nick, 'Mila');
assert.deepEqual([await login('Ｍila'), await login('mila')], [mila.id, mila.id], 'found as it was typed');
assert.match((await reg('mila')).error, /занят/);
assert.equal((await api('', 'POST', '/api/login', { tag: 'Alice', password: 'wrongpass1' })).status, 401);
const tries = [];
for (let n = 0; n < 21; n++) tries.push((await api('', 'POST', '/api/login', { tag: 'Alice', password: 'short' }, undefined, 'one address')).status);
assert.deepEqual([tries[19], tries[20]], [400, 429]);

// Pictures: own, friends', of open requests both ways; gone when nobody uses them; only PNG 256 x 256.
const png = (w = 256, h = 256, fill = 0) => { const x = Buffer.alloc(100, fill); x.write('\x89PNG\r\n\x1a\n\0\0\0\rIHDR', 'latin1'); x.writeUInt32BE(w, 16); x.writeUInt32BE(h, 20); return x; };
const [p, fr, inn, out, alien] = await Promise.all(['Pic', 'Friend', 'Incoming', 'Outgoing', 'Alien'].map(reg));
await add(p, 'Friend'); await add(fr, 'Pic'); await add(inn, 'Pic'); await add(p, 'Outgoing');
const setPic = (u, body) => api(u.token, 'PUT', '/api/me/avatar', null, body);
for (const bad of [png(257), png(256, 60000), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('\x89PNG', 'latin1')]) assert.equal((await setPic(p, bad)).status, 400);
assert.equal((await setPic(p, Buffer.concat([png(), Buffer.alloc(600 * 1024)]))).status, 413);
assert.deepEqual(fs.readdirSync(path.join(process.env.DATA_DIR, 'tmp')), [], 'refused uploads leave nothing');
const wf = await sock(fr.token), wo = await sock(out.token), wn = await sock(alien.token);
let news = 0; wn.on('message', () => news++);
const set = await setPic(p, png());
assert.deepEqual([set.status, set.j.nick, set.j.ava.length], [200, 'Pic', 64]);
await wf.next((m) => m.t === 'friends'); await wo.next((m) => m.t === 'friends');
assert.equal(news, 0);
const pic = (u, hash) => api(u?.token ?? '', 'GET', `/api/avatars/${hash}`);
const seenBy = async (hash) => (await Promise.all([p, fr, inn, out, alien, null].map((u) => pic(u, hash)))).map((r) => r.status);
assert.deepEqual(await seenBy(set.j.ava), [200, 200, 200, 200, 404, 401]);
const file = await pic(fr, set.j.ava);
assert.deepEqual([file.type, file.sniff, Buffer.from(file.j).equals(png())], ['image/png', 'nosniff', true]);
assert.equal((await api(fr.token, 'GET', '/api/friends')).j[0].ava, set.j.ava);
assert.equal((await api(p.token, 'GET', '/api/me')).j.ava, set.j.ava);
const files = () => fs.readdirSync(path.join(process.env.DATA_DIR, 'avatars')).length;
assert.equal((await setPic(alien, png())).j.ava, set.j.ava);
assert.equal(files(), 1, 'one file for two people');
const next = (await setPic(p, png(256, 256, 1))).j.ava;
assert.equal(files(), 2, 'the first one is still in use');
assert.deepEqual([(await pic(fr, set.j.ava)).status, (await pic(alien, set.j.ava)).status], [404, 200]);
await api(alien.token, 'DELETE', '/api/me/avatar');
assert.equal(files(), 1);
await api(p.token, 'DELETE', `/api/friends/${fr.user.id}`);
assert.deepEqual(await seenBy(next), [200, 404, 200, 200, 404, 401]);
assert.equal((await api(p.token, 'DELETE', '/api/me/avatar')).j.ava, null);
assert.equal(files(), 0);
wf.close(); wo.close(); wn.close();

// A database filled by the last server with digits (its code from git), then two starts of this one.
const here = (f) => pathToFileURL(path.join(import.meta.dirname, f)).href;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'alink-'));
const oldCode = path.join(process.env.DATA_DIR, 'old.mjs');
fs.writeFileSync(oldCode, execFileSync('git', ['show', '5f60753:server/server.js'], { cwd: import.meta.dirname, encoding: 'utf8' })
  .replace("from 'ws'", `from '${import.meta.resolve('ws')}'`).replace("'./live2d.js'", `'${here('live2d.js')}'`));
const start = async (url) => { const s = (await import(url)).server; if (!s.listening) await new Promise((r) => s.once('listening', r)); base = `http://127.0.0.1:${s.address().port}`; return s; };
const before = await start(pathToFileURL(oldCode).href);
const m1 = await reg('Мика'), m2 = await reg('мика'), m3 = await reg('МИКА'), tail = (u) => u.user.tag.slice(-4);
const m4 = await reg('Мика' + tail(m2)), solo = await reg('Solo'); // m4 has the nick that m2 would get
assert.equal(m1.user.nick, undefined, 'the old code');
await add(solo, m2.user.tag);
before.close();
const dbFile = path.join(process.env.DATA_DIR, 'db.sqlite');
const db3 = new DatabaseSync(dbFile);
// Same digits and only the case differs (the first versions allowed it): the exact tag decides, otherwise nobody is guessed.
const twin = Number(db3.prepare("INSERT INTO users(name, disc, pass, created) SELECT 'мИка', disc, pass, 0 FROM users WHERE id = ?").run(m3.user.id).lastInsertRowid);
// A start that dies in the middle changes nothing.
db3.exec(`CREATE TRIGGER cut BEFORE UPDATE ON users WHEN NEW.id = ${twin} BEGIN SELECT RAISE(ABORT, 'cut'); END`);
assert.match(spawnSync(process.execPath, ['server.js'], { cwd: import.meta.dirname, encoding: 'utf8', timeout: 20_000 }).stderr, /cut/);
assert.ok(!('nick' in db3.prepare('SELECT * FROM users').get()));
db3.exec('DROP TRIGGER cut');
const nicks = () => db3.prepare('SELECT nick FROM users ORDER BY id').all().map((u) => u.nick);
const expected = ['Мика', `мика${tail(m2)}_2`, 'МИКА' + tail(m3), 'Мика' + tail(m2), 'Solo', `мИка${tail(m3)}_2`];
for (const round of [1, 2]) {
  const s = await start(here('server.js') + '?' + round);
  assert.deepEqual(nicks(), expected, `start ${round}`);
  for (const [i, u] of [m1, m2, m3, m4, solo].entries()) {
    assert.equal(await login(u.user.tag), u.user.id, 'the old tag');
    assert.equal(await login(expected[i]), u.user.id, 'the nick');
    const me = (await api(u.token, 'GET', '/api/me')).j; // signed in before the change
    assert.deepEqual([me.tag, me.nick], [u.user.tag, expected[i]], 'released programs see the old tag');
  }
  assert.equal(await login(`мИка#${tail(m3)}`), twin);
  assert.equal(await login(`Мика#${tail(m3)}`), 401);
  s.close();
}
// The accounts as they were before the first start, untouched by later ones.
const kept = new DatabaseSync(path.join(process.env.DATA_DIR, 'db-before-nicks.sqlite'), { readOnly: true }).prepare('SELECT * FROM users ORDER BY id').all();
assert.deepEqual([kept.length, kept[0].name, 'nick' in kept[0]], [expected.length, 'Мика', false]);
await start(here('server.js') + '?3');
assert.match((await reg('мИКА')).error, /занят/);
const fresh = await reg('Новый');
assert.match(fresh.user.tag, /^Новый#\d{4}$/);
// A released program: digits are a must, for a nick any will do; an old tag still means its owner.
assert.equal(await add(fresh, m2.user.tag), 'outgoing');
assert.equal(await add(fresh, 'solo#1'), 'outgoing');
assert.equal(await add(fresh, 'Мика#' + [1, 2, 3, 4].find((n) => ![m1, m2, m3].some((u) => +tail(u) === n))), 'outgoing');
assert.equal(await add(fresh, 'Никто#1'), 404);
assert.equal(await add(fresh, 'новый#7'), 400);
assert.deepEqual((await api(fresh.token, 'GET', '/api/friends')).j.map((f) => f.id).sort(), [m1, m2, solo].map((u) => u.user.id).sort());
assert.equal((await api(m2.token, 'GET', '/api/friends')).j.length, 2, 'friendships made before are kept');
// An older server came back for a while and added an account.
db3.prepare("INSERT INTO users(name, disc, pass, created) SELECT 'SOLO', 77, pass, 0 FROM users WHERE id = 1").run();
const timer = globalThis.setTimeout;
let again;
globalThis.setTimeout = (f, ms, ...a) => { if (ms === 5 * 60_000) again = f; return timer(f, ms, ...a); };
await start(here('server.js') + '?4');
globalThis.setTimeout = timer;
assert.deepEqual(nicks(), [...expected, 'Новый', 'SOLO0077']);
// It was still running after this start: its account gets a nick a few minutes later, and a failure then stops nothing.
db3.prepare("INSERT INTO users(name, disc, pass, created) SELECT 'Поздний', 78, pass, 0 FROM users WHERE id = 1").run();
db3.exec("CREATE TRIGGER cut BEFORE UPDATE ON users WHEN NEW.disc = 78 BEGIN SELECT RAISE(ABORT, 'cut'); END");
again();
assert.equal(nicks().at(-1), null);
db3.exec('DROP TRIGGER cut');
again();
assert.equal(nicks().at(-1), 'Поздний');
assert.equal(await login('поздний'), db3.prepare('SELECT max(id) AS id FROM users').get().id);
db3.close();
assert.equal(await late, 4000);

// ---------- mail: a fake server, invented addresses ----------
const smtp = await fake();
Object.assign(GMAIL, smtp.at);
Object.assign(process.env, { SMTP_USER: 'robot@example.com', SMTP_PASS: 'abcd efgh ijkl mnop', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'alink-')) });
const logged = [];
for (const k of ['log', 'warn', 'error']) { const f = console[k]; console[k] = (...a) => { logged.push(inspect(a)); f(...a); }; }
let shift = 0; // the clock, moved forward by hand
const clock = Date.now;
Date.now = () => clock() + shift;
const MIN = 60_000, DAY = 24 * 60 * MIN;
const random = crypto.randomInt;
let delays = 0; // of /api/forgot: up to 2 s, here 20 ms
crypto.randomInt = (...a) => (a[0] === 2000 ? (delays++, 20) : random(...a));
const ms = await start(here('server.js') + '?5');
const health = async () => (await (await fetch(base + '/health')).json()).mail;
const waitFor = async (f) => { for (let i = 0; i < 800; i++) { const x = await f(); if (x) return x; await new Promise((r) => setTimeout(r, 10)); } throw new Error('nothing happened in 8 s'); };
await waitFor(async () => (await health()) === 'ok');
const open = (raw) => { const cut = raw.indexOf('\r\n\r\n'), text = Buffer.from(raw.slice(cut + 4), 'base64').toString(); return { to: /^To: (.*)$/m.exec(raw)[1], text, code: /Код: (\d{8})\r/.exec(text)?.[1] }; };
const letters = async (n) => { await waitFor(() => smtp.mails.length >= n); await new Promise((r) => setTimeout(r, 50)); assert.equal(smtp.mails.length, n); const got = smtp.mails.splice(0).map(open); secrets.push(...got.map((l) => l.code).filter(Boolean)); return got; };
const secrets = ['example.', 'gmail', 'Хозяин', 'Дом'];
const quiet = async () => { await new Promise((r) => setTimeout(r, 100)); assert.equal(smtp.mails.length, 0); };
const join = async (name, mail) => (await api('', 'POST', '/api/register', { name, password: 'password123', mail })).j;
const forgot = (tag, from) => api('', 'POST', '/api/forgot', { tag }, undefined, from);
const reset = (tag, code, password = 'new-password') => api('', 'POST', '/api/reset', { tag, code, password });
const mine = (u, m = 'GET', body = null, p = '') => api(u.token, m, '/api/me/mail' + p, body);
const wrong = (code) => String((+code + 1) % 1e8).padStart(8, '0');

// Registration: the address is optional and counts only after its code. Nobody else ever gets it.
assert.match((await join('Плохая', 'нет')).error, /адрес почты/);
const none = await join('Безпочты');
assert.deepEqual((await mine(none)).j, { mail: null, pending: null });
const owner = await join('Хозяин', ' owner@example.com ');
let [letter] = await letters(1);
assert.deepEqual([letter.to, (await mine(owner)).j], ['owner@example.com', { mail: null, pending: 'owner@example.com' }]);
assert.ok(!letter.text.includes('Хозяин'), 'a stranger gets no text chosen by somebody');
await forgot('Хозяин'); await quiet();
assert.equal((await mine(none, 'POST', { code: letter.code }, '/confirm')).status, 400, 'bound to the account');
assert.equal((await reset('Хозяин', letter.code)).status, 400, 'and to the purpose');
assert.deepEqual((await mine(owner, 'POST', { code: letter.code.replace(/(....)/, '$1 ') }, '/confirm')).j, { mail: 'owner@example.com', pending: null });
assert.equal((await mine(owner, 'POST', { code: letter.code }, '/confirm')).status, 400, 'once');
for (const r of [await api(owner.token, 'GET', '/api/me'), await api('', 'POST', '/api/login', { tag: 'Хозяин', password: 'password123' })]) assert.ok(!JSON.stringify(r.j).includes('example.com'));
await api(none.token, 'POST', '/api/friends', { tag: 'Хозяин' });
assert.ok(!JSON.stringify((await api(none.token, 'GET', '/api/friends')).j).includes('example.com'));

// Asking: one answer for all. A refusal by address of the asker does not depend on the nick either.
const answers = [];
for (const tag of ['Хозяин', 'Безпочты', 'Никого', '', null, { a: 1 }]) { const r = await forgot(tag); answers.push([r.status, r.j]); }
assert.deepEqual(answers, Array(6).fill([200, {}]));
assert.equal(delays, 7, 'the work is put off for every nick alike');
[letter] = await letters(1);
assert.ok(letter.text.includes('Хозяин'));
const asked = []; for (let n = 0; n < 21; n++) asked.push((await forgot('Никого', 'curious')).status);
assert.deepEqual([asked[19], asked[20]], [200, 429]);

// The new password: old sessions and their connections end, this one starts.
let left;
(await sock(owner.token)).on('close', (code) => { left = code; });
await mine(owner, 'PUT', { password: 'password123', mail: 'thief@example.net' });
const [trap] = await letters(1);
assert.equal((await reset('Хозяин', letter.code, 'short')).status, 400);
// Requests of the old session whose bodies arrive only after the reset.
const held = [['POST', '/api/friends', '{"tag":"Безпочты"}'], ['PUT', '/api/models?kind=vrm&name=x', vrm], ['PUT', '/api/me/avatar', 'x'], ['POST', '/api/me/mail/send', '{}']].map(([method, p, body]) => {
  const q = http.request(encodeURI(base + p), { method, headers: { Authorization: `Bearer ${owner.token}` } });
  q.flushHeaders();
  return () => new Promise((done, no) => { q.on('error', no).on('response', (a) => { a.resume(); done(a.statusCode); }).end(body); });
});
await new Promise((r) => setTimeout(r, 100));
const same = await Promise.all([1, 2, 3].map(() => reset(owner.user.tag, letter.code)));
assert.deepEqual(same.map((r) => r.status).sort(), [200, 400, 400], 'single use');
const back = same.find((r) => r.status === 200).j;
assert.equal(back.user.id, owner.user.id);
assert.equal(await waitFor(() => left), 4001);
assert.equal((await api(owner.token, 'GET', '/api/me')).status, 401);
assert.equal((await api(back.token, 'GET', '/api/me')).status, 200);
assert.deepEqual(await Promise.all(held.map((go) => go())), [401, 401, 401, 401]);
assert.deepEqual(fs.readdirSync(path.join(process.env.DATA_DIR, 'tmp')), [], 'no refused file is left');
assert.equal(await login('Хозяин'), 401, 'the old password');
assert.equal((await api('', 'POST', '/api/login', { tag: 'Хозяин', password: 'new-password' })).status, 200);
[letter] = await letters(1);
assert.deepEqual([letter.to, letter.code], ['owner@example.com', undefined]);
assert.match(letter.text, /^Пароль аккаунта Хозяин .*изменён[^.]*\.\s*$/);
assert.equal((await mine(back, 'POST', { code: trap.code }, '/confirm')).status, 400, 'an address set with the old password is dropped');
assert.deepEqual((await mine(back)).j, { mail: 'owner@example.com', pending: null });

// Guessing: five tries a code, also at once; a code lives 15 minutes; the next one replaces it.
shift += MIN; await forgot('Хозяин'); [letter] = await letters(1);
await Promise.all(Array.from({ length: 5 }, () => reset('Хозяин', wrong(letter.code))));
assert.equal((await reset('Хозяин', letter.code)).status, 400, 'spent');
await forgot('Хозяин'); await quiet(); // not twice a minute
shift += MIN; await forgot('Хозяин'); const [first1] = await letters(1);
shift += MIN; await forgot('Хозяин'); const [second] = await letters(1);
assert.equal((await reset('Хозяин', first1.code)).status, 400, 'replaced');
shift += 15 * MIN + 1000;
assert.equal((await reset('Хозяин', second.code)).status, 400, 'too old');
await forgot('Хозяин'); await letters(1);
shift += MIN; await forgot('Хозяин'); await quiet(); // five a day
// The old session confirms its own address while the new password is being hashed: the reset still wins.
const raced = await join('Гонка', 'race@example.com');
await mine(raced, 'POST', { code: (await letters(1))[0].code }, '/confirm');
await mine(raced, 'PUT', { password: 'password123', mail: 'thief@example.org' });
const [bait] = await letters(1);
await forgot('Гонка');
const winning = reset('Гонка', (await letters(1))[0].code);
await new Promise((r) => setTimeout(r, 10));
await mine(raced, 'POST', { code: bait.code }, '/confirm');
assert.deepEqual((await mine((await winning).j)).j, { mail: 'race@example.com', pending: null });
await waitFor(() => smtp.mails.length); await new Promise((r) => setTimeout(r, 100)); smtp.mails.length = 0; // notices, one or two
shift += DAY; await forgot('Хозяин'); [letter] = await letters(1);

// Changing and removing need the password; the previous address is told and its code dies.
const change = (mail, password = 'new-password') => mine(back, 'PUT', { password, mail });
assert.equal((await change('second@example.com', 'password123')).status, 403);
assert.equal((await change('a@b\r\nRCPT TO:<c@example.com>')).status, 400);
assert.deepEqual((await change('second@example.com')).j, { mail: 'owner@example.com', pending: 'second@example.com' });
assert.equal((await mine(back, 'POST', {}, '/send')).status, 429, 'not twice a minute');
const [old1] = await letters(1);
await change('third@example.com');
const [third] = await letters(1);
assert.equal((await mine(back, 'POST', { code: old1.code }, '/confirm')).status, 400, 'a code of another address');
assert.deepEqual((await change('owner@example.com')).j, { mail: 'owner@example.com', pending: null });
assert.equal((await mine(back, 'POST', { code: third.code }, '/confirm')).status, 400, 'given up');
shift += MIN; await change('typo@example.com'); await letters(1);
assert.deepEqual((await mine(back, 'DELETE', { pending: true })).j, { mail: 'owner@example.com', pending: null }); // only the new one, nobody is told
await quiet();
shift += MIN; await change('third@example.com'); await letters(1);
shift += MIN; assert.equal((await mine(back, 'POST', {}, '/send')).status, 200);
const [again3] = await letters(1);
assert.equal((await mine(back, 'POST', { code: again3.code }, '/confirm')).j.mail, 'third@example.com');
[letter] = [letter, ...(await letters(1)).map((l) => { assert.equal(l.to, 'owner@example.com'); assert.match(l.text, /изменена/); return l; })];
assert.equal((await reset('Хозяин', letter.code)).status, 400, 'a code sent to the previous address');
assert.equal((await mine(back, 'DELETE', { password: 'nope' })).status, 403);
assert.deepEqual((await mine(back, 'DELETE', { password: 'new-password' })).j, { mail: null, pending: null });
[letter] = await letters(1);
assert.deepEqual([letter.to, /отвязан/.test(letter.text)], ['third@example.com', true]);
shift += MIN; await forgot('Хозяин'); await quiet();

// Nobody is flooded: one box in all its spellings, from any number of accounts and addresses.
for (const [i, m] of ['v.a@gmail.com', 'va+1@gmail.com', 'VA@googlemail.com', 'v.a+2@gmail.com', 'va@gmail.com', 'v.a.@gmail.com', 'va+3@gmail.com', 'va+4@gmail.com'].entries()) await join('Толпа' + i, m);
await letters(5);
// Yandex: many domains, a hyphen is a dot; somebody else's domain with that word is not Yandex.
for (const [i, m] of ['i.v@yandex.ru', 'i-v@ya.ru', 'I.V+1@yandex.com', 'i-v@yandex.kz', 'i.v@yandex.com.tr', 'i.v@yandex.by', 'i.v@yandex.example.com'].entries()) await join('Яндекс' + i, m);
await letters(6);
// An IPv6 line has a whole /64 of addresses and counts as one, in any spelling.
const knock = async (from) => (await api('', 'POST', '/api/login', { tag: 'x', password: 'short' }, undefined, from)).status;
for (let i = 1; i <= 20; i++) assert.equal(await knock('2001:db8:1:1::' + i), 400);
assert.deepEqual([await knock('2001:0DB8:1:1:a:b:c:d'), await knock('2001:db8:1:2::1'), await knock('::ffff:192.0.2.1'), await knock('fe80::1%x')], [429, 400, 400, 400]);
// The owner of an address is always told: one line cannot use up the notices, and when they run out for the day the address stays.
const mails = new DatabaseSync(path.join(process.env.DATA_DIR, 'db.sqlite')), sent = (kind, from, n) => { for (let i = 0; i < n; i++) mails.prepare('INSERT INTO mails VALUES(?, -1, ?, ?, ?)').run(kind, 'box' + i, crypto.createHash('sha256').update(from).digest('hex'), Date.now()); };
const victims = [];
for (const n of [1, 2]) { victims.push(await join('Жертва' + n, `victim${n}@example.com`)); await mine(victims.at(-1), 'POST', { code: (await letters(1))[0].code }, '/confirm'); }
const strip = async (u) => { const x = await api(u.token, 'DELETE', '/api/me/mail', { password: 'password123' }, undefined, 'thief'); return [x.status, (await mine(u)).j.mail]; };
shift += DAY; sent('notice', 'thief', 199);
assert.deepEqual(await strip(victims[0]), [200, null]);
assert.equal((await letters(1))[0].to, 'victim1@example.com');
assert.deepEqual(await strip(victims[1]), [429, 'victim2@example.com']);
await quiet();
// New passwords: 10 letters a day for one line.
sent('reset', 'line', 9);
await forgot('Жертва2', 'line'); await letters(1);
shift += MIN; await forgot('Жертва2', 'line'); await quiet();
await forgot('Жертва2'); await letters(1);
mails.close();
// One address of the asker: 20 a day. In all: 100 confirmations, and then recovery still works.
let made = 0;
const crowd = (n, from) => Promise.all(Array.from({ length: n }, (_, i) => api('', 'POST', '/api/register', { name: `${from}_${++made}`, password: 'password123', mail: `${from}${i}@example.org` }, undefined, from)));
shift += DAY;
const family = [await join('Дом1', 'home@example.com'), await join('Дом2', 'home@example.com')], both = await letters(2);
for (const u of family) for (const l of both) await mine(u, 'POST', { code: l.code }, '/confirm');
for (const u of family) assert.equal((await mine(u)).j.mail, 'home@example.com', 'one address, two accounts');
await crowd(20, 'x1'); shift += 11 * MIN; await crowd(5, 'x1');
await letters(20);
for (const f of ['x2', 'x3', 'x4', 'x5']) await crowd(20, f);
await letters(78);
for (const u of family) await forgot(u.user.nick);
const homes = await letters(2), of = (nick) => homes.find((l) => l.text.includes(nick)).code;
assert.equal((await reset('Дом1', of('Дом2'))).status, 400);
const [changed, ...slow] = await Promise.all([reset('Дом1', of('Дом1')), ...[1, 2, 3].map(() => api('', 'POST', '/api/login', { tag: 'Дом1', password: 'password123' }))]);
assert.equal(changed.status, 200);
for (const r of slow) assert.ok(r.status === 401 || (await api(r.j.token, 'GET', '/api/me')).status === 401, 'no session with the old password slips through');
await letters(1);
// The counts outlive a restart, the codes do not.
ms.close();
await start(here('server.js') + '?6');
await waitFor(async () => (await health()) === 'ok');
await crowd(1, 'x6'); await quiet();
assert.equal((await reset('Дом2', of('Дом2'))).status, 400);
await forgot('Дом2'); await quiet(); // still the same minute
shift += MIN; await forgot('Дом2'); await letters(1);

// Mail in trouble: the answer does not wait for it, /health names it, and it is tried again later.
const mute = await fake({ connect: null }), refused = await fake({ AUTH: '535 5.7.8 no' });
Object.assign(GMAIL, mute.at, { timeout: 300 });
globalThis.setTimeout = (f, ms, ...a) => { if (ms >= 10 * MIN) again = f; return timer(f, ms, ...a); };
shift += MIN;
const asks = clock(); await forgot('Дом2');
assert.ok(clock() - asks < 250, 'answered at once');
await waitFor(async () => (await health()) === 'blocked');
Object.assign(GMAIL, refused.at); again();
await waitFor(async () => (await health()) === 'auth');
Object.assign(GMAIL, smtp.at); again();
await waitFor(async () => (await health()) === 'ok');
// A letter that got through says so at once.
Object.assign(GMAIL, refused.at); shift += MIN; await forgot('Жертва2');
await waitFor(async () => (await health()) === 'auth');
Object.assign(GMAIL, smtp.at); shift += MIN; await forgot('Жертва2'); await letters(1);
await waitFor(async () => (await health()) === 'ok');
globalThis.setTimeout = timer;

wa.close(); wb.close(); server.close();
for (const secret of secrets) assert.ok(!logged.some((l) => l.includes(secret)), 'logged: ' + secret);
console.log('server ok');
process.exit(0);

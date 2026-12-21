// End-to-end self-check: register, friend by tag, upload, go live, relay a frame, unfriend.
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

// Unfriend cuts the stream and access.
await api(b.token, 'DELETE', `/api/friends/${a.user.id}`);
await wb.next((m) => m.t === 'offline');
assert.equal((await api(b.token, 'GET', `/api/models/${hash}`)).status, 404);

// Hostile clients cannot take the server down: null or number JSON, an oversized frame.
for (const bad of ['null', '7', 'x'.repeat(70 * 1024)]) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  ws.on('error', () => {});
  await new Promise((r) => ws.on('open', r));
  ws.send(bad);
  await new Promise((r) => setTimeout(r, 150));
  ws.terminate();
}
assert.equal((await fetch(base + '/health')).status, 200, 'server survives malformed WebSocket input');
assert.equal((await api('', 'POST', '/api/login', { tag: 'Nobody#0001', password: 'password123' })).status, 401);
assert.equal((await api(a.token, 'POST', '/api/friends', { tag: b.user.tag })).j.status, 'outgoing', 'unfriended: a new request');
assert.equal((await api(b.token, 'POST', '/api/friends', { tag: a.user.tag })).j.status, 'friend');
assert.equal((await api(a.token, 'POST', '/api/friends', { tag: b.user.tag })).j.status, 'friend', 'already friends stays friends');

wa.close(); wb.close(); server.close();
console.log('server ok');
process.exit(0);

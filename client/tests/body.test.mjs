// The torso follows the head (src/facelink/motion.js), the head and raised hands keep their direction (src/facelink/index.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Motion, settings } from '../src/facelink/motion.js';
import { HAND_BONES, qmul, qrot, restPose, solveHand, syntheticHand } from '../src/facelink/hands.js';

const rest = { pitch: 0, yaw: 0, roll: 0, JawOpen: 0, moveX: 3, moveZ: -55 }; // beside the middle of the picture
const calibrated = (options) => {
  const m = new Motion();
  m.options = settings(options);
  m.calibrate();
  for (let t = 0; t <= 2000; t += 33) { m.input(rest, t); m.tick(t); }
  return m;
};
const hold = (m, from, seconds, face) => { let out; for (let t = from; t < from + seconds * 1000; t += 33) { if (face) m.input({ ...rest, ...face }, t); out = m.tick(t); } return out; };
const at = (face, options) => hold(calibrated(options), 2033, 2, face);

test('the torso leans to where the head went, turns less than the head and stays within limits', () => {
  assert.deepEqual(at({}).body, [0, 0, 0], 'the calibrated place is upright, wherever it is');
  const side = at({ moveX: 13 }).body, near = at({ moveZ: -40 }).body, far = at({ moveZ: -70 }).body, turned = at({ yaw: 0.5 });
  assert.ok(side[2] > 0.08 && side[0] === 0 && side[1] === 0, 'own left: ' + side);
  assert.ok(Math.abs(at({ moveX: -7 }).body[2] + side[2]) < 1e-9, 'the same to the right');
  assert.ok(near[0] < -0.08 && far[0] > 0.06, `forward ${near[0]}, back ${far[0]}`);
  assert.ok(turned.body[1] > 0.08 && turned.body[1] < 0.4 * turned.angles[1]);
  assert.ok(at({ moveX: 13 }, { invertX: true }).body[2] < 0 && at({ yaw: 0.5 }, { invertX: true }).body[1] < 0, '«Лево ↔ право»');
  assert.ok(at({ moveZ: -40 }, { invertY: true }).body[0] < 0, 'the nod switch is not for the torso');
  for (const s of [-1, 1]) {
    const b = at({ moveX: s * 400, moveZ: s * 400, yaw: s * 3 }, { head: 100 }).body;
    assert.ok(Math.abs(b[0]) <= 0.2 && Math.abs(b[1]) <= 0.28 && Math.abs(b[2]) <= 0.24, String(b));
  }
});

test('camera noise does not shake the torso', () => {
  const m = calibrated(), noise = (t, k) => Math.sin(t * k) * 0.7; // cm
  let low = 1, high = -1;
  for (let t = 2033; t < 8000; t += 33) {
    m.input({ ...rest, moveX: rest.moveX + 0.2 * noise(t, 7), moveZ: rest.moveZ + noise(t, 3) }, t);
    const b = m.tick(t).body[0];
    low = Math.min(low, b); high = Math.max(high, b);
  }
  assert.ok(high - low < 0.006, 'under a third of a degree: ' + (high - low));
});

test('a lost face brings the torso back without a jump, a new seat becomes the neutral place', () => {
  const m = calibrated();
  let before = hold(m, 2033, 2, { moveX: 15, moveZ: -40, yaw: 0.6 }).body, first = before;
  for (let t = 4033; t < 7000; t += 33) {
    const { body } = m.tick(t);
    body.forEach((x, i) => assert.ok(Math.abs(x - before[i]) < 0.035 && Math.abs(x) <= Math.abs(first[i]) + 1e-3));
    before = body;
  }
  assert.deepEqual(before, [0, 0, 0]);
  const moved = hold(calibrated(), 2033, 70, { moveX: 28, moveZ: -90 }).body;
  assert.ok(moved.every((x) => Math.abs(x) < 0.035), 'under 2 degrees after a good minute: ' + moved);
});

test('a lean stays as long as it is held and leaves nothing behind; who comes back after an absence sits upright', () => {
  const small = (b, why) => assert.ok(b.every((x) => Math.abs(x) < 0.0175), `under 1 degree ${why}: ${b}`);
  for (const face of [{ moveX: 18 }, { moveX: -7 }, { moveZ: -40 }, { moveZ: -70 }]) {
    const m = calibrated(), early = hold(m, 2033, 2, face).body, late = hold(m, 4033, 28, face).body;
    late.forEach((x, i) => assert.ok(Math.abs(x - early[i]) < 0.01, 'held'));
    for (let t = 32033; t < 92000; t += 990) small(hold(m, t, 0.99, {}).body, 'after the lean');
    const long = calibrated();
    hold(long, 2033, 180, face);
    small(hold(long, 182033, 3, {}).body, '3 s after a lean of three minutes');
  }
  const seat = { moveX: 28, moveZ: -80 }, m = calibrated();
  hold(m, 2033, 30);
  small(hold(m, 32033, 2, seat).body, 'back in another seat after 30 s');
  assert.ok(hold(m, 34033, 10, seat) && hold(m, 44033, 20, { ...seat, moveX: 40 }).body[2] > 0.1, 'and a lean from there holds');
  const short = calibrated();
  hold(short, 2033, 3);
  assert.ok(hold(short, 5033, 2, { moveX: 18 }).body[2] > 0.1, 'a hand before the face forgets nothing');
});

test('off: no torso at all; switched off on the way it straightens up; the face never depends on it', () => {
  const face = { moveX: 20, moveZ: -35, yaw: 0.4, pitch: 0.2, roll: 0.1, MouthSmileLeft: 0.4 }, on = at(face), off = at(face, { body: false });
  assert.ok(!('body' in off));
  delete on.body;
  assert.deepEqual(off, on);
  const m = calibrated();
  hold(m, 2033, 2, face);
  m.options = settings({ body: false });
  assert.deepEqual(hold(m, 4066, 4, face).body, [0, 0, 0]);
  assert.deepEqual([settings({}).body, settings({ hands: true }).body, settings({ body: false }).body], [true, true, false], 'on for settings saved before');
  const m2 = calibrated(), { moveX, moveZ, ...old } = rest; // a tracker without the place of the head
  for (let t = 2033; t < 60000; t += 33) m2.input(old, t);
  assert.ok(m2.input(old, 60000) && m2.tick(60001).body.every(Number.isFinite));
});

const axis = (q) => 2 * Math.atan2(Math.hypot(q[0], q[1], q[2]), Math.abs(q[3])) * 57.3;
const between = (a, b) => axis(qmul([-a[0], -a[1], -a[2], a[3]], b));
test('what goes out: the head and a raised hand point where they did, hanging arms go along, VSeeFace gets no torso', async () => {
  const sent = [];
  let tracker = null;
  Object.assign(globalThis, { window: globalThis, isTauri: true, localStorage: { facelink: JSON.stringify({ toLink: true, toVsf: true, mirror160: true }) } });
  globalThis.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => { if (cmd === 'vmc_send') sent.push(args); } };
  globalThis.Worker = class { constructor() { tracker = this; } postMessage() {} terminate() {} };
  const FL = await import('../src/facelink/index.js?body');
  assert.equal(FL.prefs.body, true);
  let shown;
  FL.subscribe((e) => { if (e.frame) shown = e.frame; });
  FL.startDemo();
  const send = (out) => {
    sent.length = 0;
    tracker.onmessage({ data: { out, time: 0 } });
    const link = sent.find((s) => s.targets[0][1]).frame, vsf = sent.find((s) => !s.targets[0][1]).frame;
    return { link, vsf, bones: Object.fromEntries(link.bones) };
  };
  const chain = (b, ...names) => names.map((n) => b[n]).reduce((x, y) => qmul(x, y));
  const TORSO = ['Spine', 'Chest', 'UpperChest'];
  for (const face of [{ moveX: 25 }, { moveZ: -30, pitch: 0.4 }, { yaw: 0.8, roll: 0.3, moveX: -20, moveZ: -80 }]) {
    const out = at(face), { body, ...plain } = out, was = send(plain), is = send(out);
    assert.deepEqual([was.link.bones, was.vsf, FL.previewBones(shown).slice(0, 3)], [[], is.vsf, TORSO]);
    assert.deepEqual(is.link.bones, shown.bones, 'preview and stream agree');
    const quats = (o) => { const d = new DataView(FL.previewFrame(o)); return Object.fromEntries(FL.previewBones(o).map((n, i) => [n, [0, 1, 2, 3].map((k) => d.getInt16(14 + i * 8 + k * 2, true) / 32767)])); };
    const want = chain(quats(plain), 'Neck', 'Head'), got = quats(shown);
    assert.ok(axis(chain(got, ...TORSO)) > 5, 'the torso does move');
    assert.ok(between(want, chain(got, ...TORSO, 'Neck', 'Head')) < 0.1, 'head');
    assert.ok(between(want, chain(got, 'Spine', 'Chest', 'Neck', 'Head')) < 3, 'head of a model without an upper chest');
    const down = restPose(true);
    for (const n of ['LeftUpperArm', 'RightUpperArm']) assert.ok(between(is.bones[n], down[n]) < 1e-3, n);
  }
  // A raised hand of the person's left is the avatar's right one in the mirror.
  const face = { x: 0.5, y: 0.35, width: 0.25 }, h = syntheticHand('Left', {}, face), solved = { ...restPose(true), ...solveHand('Left', h.image, h.world, face, 4 / 3) };
  const out = { ...at({ yaw: 0.8, moveX: 25 }), bones: HAND_BONES.map((n) => [n, solved[n]]) }, { body, ...plain } = out;
  const was = send(plain), is = send(out);
  assert.deepEqual(is.vsf, was.vsf);
  assert.deepEqual(is.vsf.bones, out.bones);
  const arm = ['RightUpperArm', 'RightLowerArm', 'RightHand'];
  assert.ok(between(chain(was.bones, ...arm), chain(is.bones, ...TORSO, ...arm)) < 0.1, 'raised');
  assert.ok(between(is.bones.LeftUpperArm, was.bones.LeftUpperArm) < 1e-3, 'hanging');
  assert.ok(qrot(chain(is.bones, ...TORSO, ...arm), [1, 0, 0])[1] > 0.8, 'fingers up');
  FL.stop();
  delete globalThis.isTauri;
});

// Face Link motion pipeline (src/facelink/motion.js), same checks as Face Link's own tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, Motion, settings } from '../src/facelink/motion.js';
import { previewFrame, previewSchema } from '../src/facelink/index.js';

const rest = { pitch: 0, yaw: 0, roll: 0, JawOpen: 0 };

test('closed mouth stays shut while eyebrows move and jaw signal stays under threshold', () => {
  const m = new Motion();
  m.calibrate();
  for (let t = 0; t <= 1700; t += 50) m.input({ ...rest, JawOpen: 0.07 }, t);
  assert.equal(m.frames, null);
  for (let t = 1700; t < 3100; t += 20) {
    m.input({ ...rest, BrowInnerUp: 1, JawOpen: 0.132 }, t);
    const a = m.tick(t);
    assert.equal(a.blends.JawOpen, 0);
    assert.equal(a.blends.SurprisedFull, 0);
  }
  assert.ok(m.state.BrowInnerUp > 0.4 && m.state.BrowInnerUp <= 0.45);
});

test('rejects bad inputs, handles tracking loss and angle wrap', () => {
  assert.equal(normalize({}), null);
  assert.equal(normalize({ ...rest, roll: NaN }), null);
  assert.equal(settings({ jaw: 90 }).jaw, 35);
  const m = new Motion();
  m.zero.yaw = 3.12;
  m.input({ ...rest, yaw: -3.12, JawOpen: 0.54 }, 0);
  for (let t = 0; t < 300; t += 10) m.tick(t);
  assert.ok(m.state.JawOpen > 0.8 && Math.abs(m.state.yaw) < 0.06);
  for (let t = 300; t < 1600; t += 10) m.tick(t);
  assert.ok(m.state.JawOpen < 0.001);
});

test('manual poses cross-fade without stacking and blink has its own response', () => {
  const m = new Motion();
  m.input({ ...rest, EyeBlinkRight: 1, BrowInnerUp: 1 }, 0);
  const a = m.tick(0);
  assert.ok(a.blends.EyeBlinkRight > a.blends.BrowInnerUp);
  m.pose = 'WinkLeft';
  const b = m.tick(30);
  assert.ok(b.blends.WinkLeft > 0 && b.blends.WinkLeft < 0.25);
  for (let t = 50; t < 2200; t += 20) {
    if (t > 830) m.pose = 'Laugh';
    m.input({ ...rest, JawOpen: 1 }, t);
    const { blends: x } = m.tick(t);
    assert.ok(x.WinkLeft + x.Laugh + x.JawOpen <= 1.00001);
  }
  assert.ok(m.state.Laugh > 0.99);
});

test('preview frame matches the stream wire format (src-tauri/src/stream.rs)', () => {
  const m = new Motion();
  m.input({ ...rest, JawOpen: 0.6, yaw: 0.3 }, 0);
  const out = m.tick(30);
  const names = Object.keys(out.blends);
  const schema = previewSchema(names);
  const d = new DataView(previewFrame(out));
  assert.equal(d.byteLength, 2 + 12 + schema.bones.length * 8 + names.length);
  assert.deepEqual([d.getUint8(0), d.getUint8(1)], [1, schema.v]);
  assert.deepEqual([d.getFloat32(2, true), d.getFloat32(6, true), d.getFloat32(10, true)], [0, 0, 0], 'no hips: keep rest height');
  for (let i = 0; i < schema.bones.length; i++) {
    const q = [0, 1, 2, 3].map((k) => d.getInt16(14 + i * 8 + k * 2, true) / 32767);
    assert.ok(Math.abs(Math.hypot(...q) - 1) < 1e-3, schema.bones[i] + ' is a unit quaternion');
    assert.ok(q[3] >= 0, 'w kept positive like the Rust packer');
  }
  const jaw = d.getUint8(14 + schema.bones.length * 8 + names.indexOf('JawOpen'));
  assert.equal(jaw, Math.round(out.blends.JawOpen * 255));
});

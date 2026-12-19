import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Motion, channels, poses } from '../src/facelink/motion.js';
import { applyGaze, gazeRoute, gazeKeys } from '../src/render/gaze.js';
import { previewFrame } from '../src/facelink/index.js';

const rest = { pitch: 0, yaw: 0, roll: 0, JawOpen: 0 };

test('gaze picks a single source and honours external VMC', () => {
  assert.equal(gazeRoute([], [], false, true), 'none');
  assert.equal(gazeRoute([], channels, true, true), 'shapes');
  assert.equal(gazeRoute([], channels, false, false), 'shapes');
  assert.equal(gazeRoute([], channels, false, true), 'lookAt');
  assert.equal(gazeRoute(['LeftEye','RightEye'], channels, false, true), 'external');
  assert.equal(gazeRoute(['leftEye'], channels, true, true), 'external');
  assert.equal(gazeRoute([], ['eyeLookUpLeft','LookUp'], false, true), 'external');
});

test('calibration, small drift, shared gaze, blink hold and tracking loss', () => {
  const m = new Motion();
  const base = { ...rest, EyeLookOutLeft: 0.15, EyeLookDownRight: 0.25 };
  m.calibrate();
  for (let t = 0; t <= 1700; t += 50) m.input(base, t);
  m.input({ ...base, EyeLookOutLeft: 0.18 }, 1720);
  assert.equal(m.tick(1720).blends.EyeLookOutLeft, 0);
  let b;
  for (let t = 1740; t < 2700; t += 20) {
    m.input({ ...base, EyeLookOutLeft: 0.74, EyeLookInRight: 0.63 }, t);
    b = m.tick(t).blends;
  }
  assert.ok(b.EyeLookOutLeft > 0.59 && b.EyeLookOutLeft <= 0.60);
  assert.equal(b.EyeLookOutLeft, b.EyeLookInRight);
  assert.equal(b.EyeLookInLeft, 0);
  m.input({ ...rest, EyeBlinkLeft: 1, EyeLookDownLeft: 1 }, 2700);
  const blink = m.tick(2700).blends;
  assert.equal(blink.EyeLookOutLeft, b.EyeLookOutLeft);
  assert.equal(blink.EyeLookDownLeft, 0);
  for (let t = 2720; t < 4500; t += 20) b = m.tick(t).blends;
  for (const k of gazeKeys) assert.equal(b[k], 0);
});

test('gaze matches the VRM angle convention and does not change the schema or jaw', () => {
  const m = new Motion();
  for (const [a,b,x,y] of [
    ['OutLeft','InRight',1,0], ['InLeft','OutRight',-1,0],
    ['UpLeft','UpRight',0,-1], ['DownLeft','DownRight',0,1],
  ]) {
    let f;
    for (let i=0; i<65; i++) {
      const t = (m.last || 0) + 20;
      m.input({ ...rest, ['EyeLook'+a]: 1, ['EyeLook'+b]: 1 }, t);
      f = m.tick(t);
    }
    assert.deepEqual(Object.keys(f.blends), [...poses, ...channels]);
    assert.equal(previewFrame(f).byteLength, 14 + 4*8 + 70);
    assert.equal(f.blends.JawOpen, 0);
    applyGaze({ applyYawPitch(yaw,pitch) {
      assert.ok(Math.abs(yaw - x*54) < 0.01 && Math.abs(pitch - y*54) < 0.01);
    } }, f.blends);
  }
});

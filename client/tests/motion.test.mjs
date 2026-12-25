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
    m.input({ ...rest, BrowInnerUp: 1, JawOpen: 0.1 }, t);
    const a = m.tick(t);
    assert.equal(a.blends.JawOpen, 0);
    assert.equal(a.blends.SurprisedFull, 0);
  }
  assert.ok(m.state.BrowInnerUp > 0.95, 'a full raise reaches the shape at the default 100% gain');
});

test('closed-mouth lip shapes and a toothy smile show without opening the jaw', () => {
  const m = new Motion();
  m.calibrate();
  for (let t = 0; t <= 1700; t += 50) m.input({ ...rest, JawOpen: 0.04 }, t);
  let b;
  for (let t = 1700; t < 3300; t += 20) {
    m.input({ ...rest, JawOpen: 0.04, MouthPressLeft: 0.55, MouthRollLower: 0.4, MouthShrugUpper: 0.45, MouthUpperUpLeft: 0.5 }, t);
    b = m.tick(t).blends;
  }
  assert.ok(b.MouthPressLeft > 0.4 && b.MouthRollLower > 0.3 && b.MouthShrugUpper > 0.3, 'pressed / rolled / pouting lips show');
  assert.ok(b.MouthUpperUpLeft > 0.8, 'lips part for teeth even with the jaw closed');
  assert.equal(b.JawOpen, 0);
});

test('brow gain goes above 100% but saturates', () => {
  const m = new Motion();
  m.options = settings({ brows: 200 });
  assert.equal(settings({ brows: 999 }).brows, 200);
  m.input({ ...rest, BrowInnerUp: 0.5 }, 0);
  let b;
  for (let t = 0; t < 1500; t += 20) { m.input({ ...rest, BrowInnerUp: 0.5 }, t); b = m.tick(t).blends; }
  assert.ok(b.BrowInnerUp > 0.9 && b.BrowInnerUp <= 1);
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

// ---- soft emotions from combinations ----
function run(face, opts = {}, pose = '') {
  const m = new Motion();
  m.options = settings(opts);
  m.calibrate(); // calibration clears a manual pose by design, so set it afterwards
  m.pose = pose;
  let t = 0;
  for (; t <= 1700; t += 50) m.input({ ...rest, JawOpen: 0.04 }, t);
  let b;
  for (; t < 3500; t += 20) { m.input({ ...rest, JawOpen: 0.04, ...face }, t); b = m.tick(t).blends; }
  return b;
}

test('a smile that reaches the eyes softly becomes joy, and the strength slider turns it off', () => {
  const face = { MouthSmileLeft: 0.8, MouthSmileRight: 0.8, CheekSquintLeft: 0.6, CheekSquintRight: 0.6, EyeSquintLeft: 0.4, EyeSquintRight: 0.4 };
  const on = run(face);
  assert.ok(on.JoyFull > 0.25 && on.JoyFull <= 0.8, 'soft, never a full switch');
  assert.ok(on.MouthSmileLeft > 0.4, 'live tracking keeps going under the emotion');
  assert.equal(run(face, { auto: 0 }).JoyFull, 0);
});

test('wide eyes and raised brows alone are not surprise; with an open mouth they are', () => {
  const eyes = { EyeWideLeft: 0.8, EyeWideRight: 0.8, BrowInnerUp: 0.7, BrowOuterUpLeft: 0.6, BrowOuterUpRight: 0.6 };
  assert.equal(run(eyes).SurprisedFull, 0);
  assert.ok(run({ ...eyes, JawOpen: 0.6 }).SurprisedFull > 0.2);
});

test('lopsided smile is a smirk, frown with sneer is anger, a manual pose overrides both', () => {
  assert.ok(run({ MouthSmileLeft: 0.75, MouthSmileRight: 0.05 }).Smirk > 0.2);
  assert.ok(run({ BrowDownLeft: 0.7, BrowDownRight: 0.7, NoseSneerLeft: 0.6, NoseSneerRight: 0.6 }).AngryFull > 0.2);
  const b = run({ MouthSmileLeft: 0.8, MouthSmileRight: 0.8, CheekSquintLeft: 0.6, CheekSquintRight: 0.6 }, {}, 'SorrowFull');
  assert.equal(b.JoyFull, 0);
  assert.ok(b.SorrowFull > 0.99);
});

test('expression gain amplifies mouth and eye shapes but not blink or jaw', () => {
  const face = { MouthShrugUpper: 0.08, EyeSquintLeft: 0.1, EyeBlinkLeft: 0.3 };
  const base = run(face), loud = run(face, { expr: 200 });
  assert.ok(loud.MouthShrugUpper > base.MouthShrugUpper * 1.6);
  assert.ok(loud.EyeSquintLeft > base.EyeSquintLeft * 1.6);
  assert.equal(loud.EyeBlinkLeft.toFixed(3), base.EyeBlinkLeft.toFixed(3));
  assert.equal(settings({ expr: 500 }).expr, 200);
});

// ---- webcam-level signals (MediaPipe is far weaker than ARKit) ----
function webcam(face, opts = {}, { jitter = 0, frames } = {}) {
  const m = new Motion();
  m.options = settings(opts);
  m.calibrate();
  let t = 0, i = 0;
  const wobble = () => (jitter ? jitter * Math.sin(i++ * 2.39) : 0);
  for (; t <= 1700; t += 50) m.input({ ...rest, JawOpen: 0.04, EyeSquintLeft: 0.15 + wobble(), EyeWideLeft: 0.02 + wobble() }, t);
  let b, out = [];
  for (; t < 3500; t += 20) {
    const x = typeof face === 'function' ? face(t) : face;
    m.input({ ...rest, JawOpen: 0.04, EyeSquintLeft: 0.15 + wobble(), EyeWideLeft: 0.02 + wobble(), ...x }, t);
    b = m.tick(t).blends;
    out.push(b);
  }
  return frames ? out : b;
}

test('typical webcam movements reach the full shape at default settings', () => {
  const b = webcam({ BrowInnerUp: 0.28, BrowOuterUpLeft: 0.2, BrowOuterUpRight: 0.2, EyeWideLeft: 0.14, EyeWideRight: 0.12, NoseSneerLeft: 0.12, CheekSquintRight: 0.1 });
  assert.ok(b.BrowInnerUp > 0.85 && b.BrowOuterUpLeft > 0.85, 'brows ' + b.BrowInnerUp.toFixed(2));
  assert.ok(b.EyeWideLeft > 0.75 && b.EyeWideRight > 0.75, 'wide eyes ' + b.EyeWideLeft.toFixed(2));
  assert.ok(b.NoseSneerLeft > 0.75 && b.CheekSquintRight > 0.75);
});

test('camera noise at rest does not move the face', () => {
  const b = webcam({}, {}, { jitter: 0.025 });
  assert.ok(b.EyeWideLeft < 0.05 && b.EyeSquintLeft < 0.05, 'noise ' + b.EyeWideLeft.toFixed(3));
});

test('an ordinary webcam smile triggers joy at default strength', () => {
  const b = webcam({ MouthSmileLeft: 0.4, MouthSmileRight: 0.38, CheekSquintLeft: 0.06, CheekSquintRight: 0.06, EyeSquintLeft: 0.3, EyeSquintRight: 0.15 });
  assert.ok(b.JoyFull > 0.3, 'joy ' + b.JoyFull.toFixed(2));
  assert.ok(b.MouthSmileLeft > 0.3 && b.MouthSmileLeft <= 0.6, 'live smile stays under the emotion, never cheek to cheek');
});

test('strong surprise is not sadness; a frown with raised inner brows is', () => {
  const surprise = webcam({ BrowInnerUp: 0.5, BrowOuterUpLeft: 0.4, BrowOuterUpRight: 0.4, EyeWideLeft: 0.3, EyeWideRight: 0.3, JawOpen: 0.7 });
  assert.equal(surprise.SorrowFull, 0);
  assert.ok(surprise.SurprisedFull > 0.3);
  const sad = webcam({ BrowInnerUp: 0.3, MouthFrownLeft: 0.15, MouthFrownRight: 0.15 });
  assert.ok(sad.SorrowFull > 0.2, 'sorrow ' + sad.SorrowFull.toFixed(2));
});

test('soft emotions never weaken blinking or the jaw', () => {
  const face = { MouthSmileLeft: 0.5, MouthSmileRight: 0.5, CheekSquintLeft: 0.1, CheekSquintRight: 0.1, EyeBlinkLeft: 1, EyeBlinkRight: 1, JawOpen: 0.6 };
  const off = webcam(face, { auto: 0 }), on = webcam(face, { auto: 100 });
  assert.ok(on.JoyFull + on.Laugh + on.SoftSmile > 0 || on.SurprisedFull >= 0);
  assert.equal(on.EyeBlinkLeft.toFixed(3), off.EyeBlinkLeft.toFixed(3));
  assert.equal(on.JawOpen.toFixed(3), off.JawOpen.toFixed(3));
});

test('the emotion cap holds while one emotion fades and the next comes in', () => {
  const joy = { MouthSmileLeft: 0.5, MouthSmileRight: 0.5, CheekSquintLeft: 0.1, CheekSquintRight: 0.1 };
  const angry = { BrowDownLeft: 0.25, BrowDownRight: 0.25, NoseSneerLeft: 0.12, NoseSneerRight: 0.12 };
  const frames = webcam((t) => (t < 2600 ? joy : angry), { auto: 100 }, { frames: true });
  const auto = ['JoyFull', 'AngryFull', 'SorrowFull', 'SurprisedFull', 'Smirk', 'Skeptical', 'Pout'];
  const peak = Math.max(...frames.map((b) => auto.reduce((a, k) => a + b[k], 0)));
  assert.ok(peak <= 0.8 + 1e-6, 'sum ' + peak.toFixed(3));
  assert.ok(frames.at(-1).AngryFull > 0.3);
});

test('«Мой диапазон» learns a weak face so small movements reach the full shape', () => {
  const m = new Motion();
  m.calibrate();
  let t = 0;
  for (; t <= 1700; t += 50) m.input({ ...rest }, t);
  m.learn(t);
  let learned;
  for (; t < 1800 + 8200; t += 20) {
    m.input({ ...rest, BrowInnerUp: 0.12, EyeWideLeft: 0.06 }, t);
    learned = m.tick(t).learned || learned;
  }
  assert.ok(learned && learned.BrowInnerUp > 0.07 && learned.BrowInnerUp < 0.12, JSON.stringify(learned));
  assert.equal(learned.MouthPucker, undefined, 'untouched channels keep the defaults');
  m.options = settings({ range: { ...learned, Bogus: 5, MouthSmileLeft: 9 } });
  assert.equal(m.options.range.Bogus, undefined);
  assert.equal(m.options.range.MouthSmileLeft, 1);
  let b;
  for (const end = t + 1500; t < end; t += 20) { m.input({ ...rest, BrowInnerUp: 0.1 }, t); b = m.tick(t).blends; }
  assert.ok(b.BrowInnerUp > 0.9, 'learned brow ' + b.BrowInnerUp.toFixed(2));
});

// ---- 1.0.8: blink pairing, brow axis, expression map, v3 profile ----
import { v3extra, channels, poses } from '../src/facelink/motion.js';
const last = (face, opts = {}, pose = '') => {
  const m = new Motion();
  m.options = settings(opts);
  m.calibrate();
  let t = 0;
  for (; t <= 1700; t += 50) m.input({ ...rest, JawOpen: 0.04 }, t);
  m.pose = pose;
  let o;
  for (; t < 3500; t += 20) { m.input({ ...rest, JawOpen: 0.04, ...face }, t); o = m.tick(t); }
  return o;
};

test('both eyes close together even when the camera scores them differently; a wink stays a wink', () => {
  const b = last({ EyeBlinkLeft: 0.72, EyeBlinkRight: 0.42 }).blends;
  assert.ok(b.EyeBlinkLeft > 0.95 && b.EyeBlinkRight > 0.95, b.EyeBlinkRight.toFixed(2));
  const w = last({ EyeBlinkLeft: 0.8, EyeBlinkRight: 0.05 }).blends;
  assert.ok(w.EyeBlinkLeft > 0.95 && w.EyeBlinkRight < 0.05);
});

test('brows travel most of the way on a medium raise and up/down do not fight', () => {
  const b = last({ BrowInnerUp: 0.15, BrowOuterUpLeft: 0.1, BrowOuterUpRight: 0.1 }).blends;
  assert.ok(b.BrowInnerUp > 0.6 && b.BrowOuterUpLeft > 0.6, 'medium raise ' + b.BrowInnerUp.toFixed(2));
  const d = last({ BrowDownLeft: 0.2, BrowDownRight: 0.2, BrowInnerUp: 0.05 }).blends;
  assert.ok(d.BrowDownLeft > 0.85 && d.BrowInnerUp < 0.05, 'frown wins over a small inner raise');
});

test('smile ladder: light smile, joy, laughter', () => {
  const light = last({ MouthSmileLeft: 0.15, MouthSmileRight: 0.15 }).blends;
  assert.ok(light.SoftSmile > 0.2 && light.JoyFull < 0.05, 'light ' + light.SoftSmile.toFixed(2));
  const big = { MouthSmileLeft: 0.5, MouthSmileRight: 0.5, CheekSquintLeft: 0.1, CheekSquintRight: 0.1, EyeSquintLeft: 0.25, EyeSquintRight: 0.25 };
  assert.ok(last(big).blends.JoyFull > 0.3);
  const laugh = last({ ...big, JawOpen: 0.6 }, { mapV3: true }).blends;
  assert.ok(laugh.LaughLive > 0.3 && laugh.JoyFull < laugh.LaughLive, 'v3 laugh ' + laugh.LaughLive.toFixed(2));
  assert.ok(laugh.JawOpen > 0.9, 'the live jaw is untouched');
});

test('frown alone is irritation, with a sneer anger, with a smile gloating (v3)', () => {
  const frown = { BrowDownLeft: 0.25, BrowDownRight: 0.25 };
  assert.ok(last(frown, { mapV3: true }).blends.IrritatedLive > 0.3);
  const a = last({ ...frown, NoseSneerLeft: 0.12, NoseSneerRight: 0.12 }, { mapV3: true }).blends;
  assert.ok(a.AngryFull > 0.3 && a.EarBackLeft > 0.3);
  assert.ok(last({ ...frown, MouthSmileLeft: 0.4, MouthSmileRight: 0.4 }, { mapV3: true }).blends.GloatingLive > 0.2);
});

test('profiles keep a stable schema: 70 channels standard, 100 for v3, also in the neutral frame', () => {
  const std = last({}), ext = last({ EyeWideLeft: 0.14, EyeWideRight: 0.14 }, { mapV3: true });
  assert.equal(Object.keys(std.blends).length, 70);
  assert.ok(!v3extra.some((k) => k in std.blends));
  const names = Object.keys(ext.blends);
  assert.equal(names.length, 100);
  assert.deepEqual(new Set(names), new Set([...channels, ...poses, ...v3extra]));
  const z = new Motion(); z.options = settings({ mapV3: true });
  assert.deepEqual(Object.keys(z.tick(0).blends), names, 'same order when tracking is lost');
  const b = ext.blends;
  assert.ok(b.EyeWideLeft === 0 && b.LidWideLeft > 0.7 && b.IrisSmallLeft > 0.7, 'lids and iris instead of EyeWide');
});

test('v3: split brows, no generic inner brow, manual buttons go to the full Manual groups', () => {
  const b = last({ BrowInnerUp: 0.3, BrowOuterUpLeft: 0.2, BrowOuterUpRight: 0.05 }, { mapV3: true }).blends;
  assert.equal(b.BrowInnerUp, 0);
  assert.ok(b.BrowRaiseLeft > 0.8, 'shared raise on the left ' + b.BrowRaiseLeft.toFixed(2));
  assert.ok(b.BrowInnerUpRight > b.BrowInnerUpLeft, 'inner-only part on the right');
  const m = last({}, { mapV3: true }, 'JoyFull').blends;
  assert.ok(m.JoyManual > 0.99 && m.JoyFull < 0.01);
  const s = last({}, {}, 'JoyFull').blends;
  assert.ok(s.JoyFull > 0.99 && !('JoyManual' in s));
});

test('a yawn: long, wide mouth with closing eyes; speech, laughter, surprise and a blink are not', () => {
  const shut = { EyeBlinkLeft: 0.5, EyeBlinkRight: 0.5 }, v3 = { mapV3: true }, yawn = { JawOpen: 0.7, ...shut };
  const b = last(yawn, v3).blends;
  assert.ok(b.YawnLive > 0.95 && b.JawOpen > 0.95 && b.EyeBlinkLeft > 0.95 && b.SurprisedFull < 0.05);
  const big = { MouthSmileLeft: 0.5, MouthSmileRight: 0.5, CheekSquintLeft: 0.1, CheekSquintRight: 0.1, EyeSquintLeft: 0.25, EyeSquintRight: 0.25 };
  const wow = { BrowInnerUp: 0.4, EyeWideLeft: 0.15, EyeWideRight: 0.15, JawOpen: 0.7 };
  for (const [name, face] of Object.entries({ laugh: { ...big, ...yawn }, surprise: wow, singing: { JawOpen: 0.7 }, asleep: shut }))
    assert.ok(last(face, v3).blends.YawnLive < 0.01, name);
  assert.equal(last(yawn, { ...v3, auto: 0 }).blends.YawnLive, 0, 'auto emotions off');
  // Syllables of 0.3 s with the eyes half shut, and a blink in the middle of a wide "a".
  const seen = (face) => Math.max(...webcam(face, v3, { frames: true }).map((x) => x.YawnLive));
  assert.ok(seen((t) => ({ ...shut, JawOpen: t % 500 < 300 ? 0.6 : 0.05 })) < 0.01, 'loud speech');
  assert.ok(seen((t) => ({ JawOpen: 0.6, ...(t % 900 < 250 ? shut : {}) })) < 0.01, 'blinks');
  // It ends when the mouth closes, and the button works on any model.
  assert.ok(webcam((t) => (t < 2700 ? yawn : {}), v3).YawnLive < 0.1, 'mouth closed');
  const m = last({}, {}, 'Yawn').blends;
  assert.ok(m.JawOpen > 0.95 && m.EyeBlinkRight > 0.95 && !('YawnLive' in m));
});

test('speech: small jaw movements and lip rounding reach the mouth quickly', () => {
  const m = new Motion();
  m.calibrate();
  let t = 0;
  for (; t <= 1700; t += 50) m.input({ ...rest, JawOpen: 0.03 }, t);
  // syllables every 150 ms: jaw 0.03 <-> 0.16, an "o" with funnel 0.15 in between
  let lo = 1, hi = 0, funnel = 0;
  for (; t < 3500; t += 33) {
    const k = Math.floor(t / 150) % 3;
    m.input({ ...rest, JawOpen: k === 1 ? 0.16 : 0.03, MouthFunnel: k === 2 ? 0.15 : 0 }, t);
    for (let i = 0; i < 2; i++) { const b = m.tick(t + i * 16).blends; if (t > 2500) { hi = Math.max(hi, b.JawOpen); lo = Math.min(lo, b.JawOpen); funnel = Math.max(funnel, b.MouthFunnel); } }
  }
  assert.ok(hi > 0.5 && lo < 0.15, 'jaw swings ' + lo.toFixed(2) + '..' + hi.toFixed(2));
  assert.ok(funnel > 0.4, 'o-shape without waiting for the jaw ' + funnel.toFixed(2));
});

test('stretch and dimples fade under a smile', () => {
  const b = webcam({ MouthSmileLeft: 0.5, MouthSmileRight: 0.5, MouthStretchLeft: 0.2, MouthDimpleLeft: 0.12 });
  assert.ok(b.MouthStretchLeft < 0.1 && b.MouthDimpleLeft < 0.1);
  assert.ok(webcam({ MouthStretchLeft: 0.2 }).MouthStretchLeft > 0.8, 'a grimace without a smile still stretches');
});

test('a big squinting smile is joy, not gloating or irritation', () => {
  const o = last({ MouthSmileLeft: 0.5, MouthSmileRight: 0.5, CheekSquintLeft: 0.1, CheekSquintRight: 0.1, EyeSquintLeft: 0.3, EyeSquintRight: 0.3, BrowDownLeft: 0.12, BrowDownRight: 0.12 }, { mapV3: true });
  assert.equal(o.auto, 'JoyFull');
  assert.ok(o.blends.GloatingLive < 0.05 && o.blends.IrritatedLive < 0.05, 'gloat ' + o.blends.GloatingLive.toFixed(2));
});

import { acceptFrame } from '../src/facelink/index.js';
test('uneven camera timing keeps the chosen rate (the old strict gap halved 30 FPS to 15)', () => {
  const rate = (gaps, fps) => { let t = 0, prev = -1e9, n = 0; for (let i = 0; i < 300; i++) { t += gaps[i % gaps.length]; if (acceptFrame(t, prev, fps)) { prev = t; n++; } } return (n * 1000) / t; };
  assert.ok(rate([25, 41.6], 30) > 29, '30 FPS camera with jitter');
  assert.ok(Math.abs(rate([16.7], 30) - 30) < 1, '60 FPS camera limited to 30');
  assert.ok(Math.abs(rate([33.3], 15) - 15) < 1, '30 FPS camera limited to 15');
});

test('the smile shape eases in and stops at 60%, where the ARKit grin starts to look stretched', () => {
  const full = webcam({ MouthSmileLeft: 0.9, MouthSmileRight: 0.9 }, { auto: 0, expr: 200 });
  assert.ok(full.MouthSmileLeft > 0.55 && full.MouthSmileLeft <= 0.6);
  const mild = webcam({ MouthSmileLeft: 0.2, MouthSmileRight: 0.2 }, { auto: 0 });
  assert.ok(mild.MouthSmileLeft > 0.25, 'a mild smile still shows ' + mild.MouthSmileLeft.toFixed(2));
});

import { exposureFor } from '../src/facelink/index.js';
test('exposure is shortened only when it does not fit the frame interval (real webcam: 62.5 ms at 30 FPS)', () => {
  const caps = { exposureMode: ['continuous', 'manual'], exposureTime: { min: 1.22, max: 10000 } };
  assert.equal(exposureFor({ exposureTime: 625 }, caps, 30), 316, '31.6 ms fits 33.3 ms frames');
  assert.equal(exposureFor({ exposureTime: 200 }, caps, 30), null, 'already short enough');
  assert.equal(exposureFor({ exposureTime: 625 }, caps, 60), 158);
  assert.equal(exposureFor({ exposureTime: 625 }, { exposureMode: ['continuous'] }, 30), null, 'camera without manual exposure');
  assert.equal(exposureFor({}, caps, 30), null, 'no reported exposure');
});

// Mouth by voice: mic levels (dBFS per 20 ms) drive the speech opening; the camera barely sees the jaw.
const talk = (opts, { db = 0, jaw = 0.05 } = {}) => {
  const m = new Motion();
  m.options = settings(opts);
  m.calibrate();
  let t = 0;
  for (; t <= 1700; t += 50) m.input({ ...rest, JawOpen: 0.04 }, t);
  const quiet = [], speech = [];
  for (; t < 6000; t += 20) {
    const speaking = t >= 4000, syllable = speaking && t % 140 < 80;
    m.voice(db + (syllable ? -24 : speaking ? -45 : -55 + Math.sin(t) * 2), t);
    m.input({ ...rest, JawOpen: jaw }, t);
    const o = m.tick(t).blends.JawOpen;
    if (t > 2500 && t < 4000) quiet.push(o);
    if (t > 4300) speech.push(o);
  }
  return { quiet: Math.max(...quiet), open: Math.max(...speech), dip: Math.min(...speech.slice(-20)) };
};
test('voice mode opens the mouth on syllables, closes it in pauses and between syllables', () => {
  const r = talk({ voice: true });
  assert.ok(r.quiet < 0.02, 'room noise keeps the mouth shut ' + r.quiet.toFixed(2));
  assert.ok(r.open > 0.6, 'syllables open ' + r.open.toFixed(2));
  assert.ok(r.dip < 0.35, 'gaps between syllables close ' + r.dip.toFixed(2));
  for (const db of [-20, -50]) {
    const quietMic = talk({ voice: true }, { db });
    assert.ok(quietMic.open > 0.6 && quietMic.quiet < 0.02, `a mic ${-db} dB quieter still works without setup`);
  }
  assert.ok(talk({ voice: false }).open < 0.05, 'off: the camera jaw decides, the mic is ignored');
});
test('voice mode still shows a wide-open silent mouth, and a dead mic gives the mouth back to the camera', () => {
  assert.ok(talk({ voice: true }, { db: -200, jaw: 0.5 }).quiet > 0.6);
  const run = (opts, mic) => {
    const m = new Motion();
    m.options = settings(opts);
    m.calibrate();
    let t = 0, o;
    for (; t <= 1700; t += 50) m.input({ ...rest, JawOpen: 0.04 }, t);
    if (mic) m.voice(-20, t); // one level, then the mic dies
    for (; t < 3000; t += 20) { m.input({ ...rest, JawOpen: 0.15 }, t); o = m.tick(t); }
    return o;
  };
  const camera = run({ voice: false }).blends.JawOpen, dead = run({ voice: true }, true);
  assert.ok(camera > 0.3, 'speech-sized camera jaw opens the mouth');
  assert.equal(dead.voice, 0);
  assert.ok(Math.abs(dead.blends.JawOpen - camera) < 0.01, 'dead mic: same as camera mode');
});

// ---- the friend's silent mouth: calibration while talking, microphone states, slider direction ----
const syllable = (t) => (t % 200 < 110 ? 0.16 : 0.05);
const speak = (calJaw, opts = {}, db) => {
  const m = new Motion();
  m.options = settings({ mouth: 200, jaw: 0, ...opts });
  m.calibrate();
  let open = 0, o;
  for (let t = 0; t < 12000; t += 20) {
    if (db) m.voice(db(t), t);
    if (t % 40 === 0) m.input({ ...rest, JawOpen: t < 2500 ? calJaw(t) : t < 4000 ? 0.05 : syllable(t) }, t);
    o = m.tick(t);
    if (t > 8000) open = Math.max(open, o.blends.JawOpen);
  }
  return { m, open, mic: o.mic };
};
test('talking or an open mouth during calibration does not silence the mouth; a quiet one stays as it was', () => {
  for (const a of [0.1, 0.2, 0.27]) assert.ok(speak((t) => (t % 200 < 110 ? a : 0.04)).open > 0.5, 'talked at ' + a);
  assert.ok(speak(() => 0.15).open > 0.5, 'mouth ajar');
  const { m } = speak((t) => (t % 80 ? 0.04 : 0.05));
  assert.ok(m.zero.JawOpen >= 0.04 && Math.abs(m.noise.JawOpen - 0.01) < 1e-9, 'quiet: median and noise');
});
test('looking down or covering the mouth never leaves it open at rest (threshold 0, gain 200)', () => {
  const after = (jaw, seconds) => {
    const m = new Motion();
    m.options = settings({ mouth: 200, jaw: 0, smooth: 100 });
    m.calibrate();
    let o;
    for (let t = 0; t < 8000 + seconds * 1000; t += 20) { if (t % 40 === 0) m.input({ ...rest, JawOpen: t > 5000 && t < 8000 ? 0 : jaw }, t); o = m.tick(t); }
    return o.blends.JawOpen;
  };
  for (const jaw of [0.05, 0.08]) assert.ok(after(jaw, 0.5) < 0.01, 'closed mouth at ' + jaw);
  assert.ok(after(0.15, 8) < 0.01, 'a face that rests high gets its neutral back');
});
test('voice mode: a muted microphone leaves the mouth to the camera, a shout is soon forgotten', () => {
  const muted = speak(() => 0.04, { voice: true }, () => -120);
  assert.ok(muted.open > 0.5 && muted.mic.live === false && muted.mic.db === -120);
  const later = speak(() => 0.04, { voice: true }, (t) => (t < 1000 ? -30 : -120));
  assert.ok(later.mic.live === false && later.open > 0.5, 'muted for 10 s');
  const talking = (t) => (t % 200 < 110 ? -25 : -55);
  const shout = speak(() => 0.04, { voice: true }, (t) => (t > 4000 && t < 5500 ? -8 : talking(t)));
  assert.ok(shout.open > 0.5 && shout.mic.live, 'after a shout ' + shout.open.toFixed(2));
  assert.equal(speak(() => 0.04).mic, null, 'voice mode off');
});
test('voice mode: typing after a phrase, a quiet room and another microphone', () => {
  const m = new Motion();
  m.options = settings({ voice: true });
  const run = (from, to, db) => {
    let open = 0, o;
    for (let t = from; t < to; t += 20) { m.voice(db(t), t); m.input({ ...rest, JawOpen: 0.04 }, t); o = m.tick(t); open = Math.max(open, o.blends.JawOpen); }
    return { open, mic: o.mic };
  };
  const speech = (loud) => (t) => (t % 200 < 110 ? loud : loud - 25);
  run(0, 1000, () => -62);
  assert.ok(run(1000, 3500, speech(-20)).open > 0.6);
  assert.ok(run(4000, 12000, (t) => (t % 240 < 60 ? -42 : -62)).open < 0.25, 'keys are not speech');
  assert.equal(run(12000, 24000, () => -98).mic.live, true, 'a silent room after noise suppression is not a muted microphone');
  run(24000, 27000, speech(-20));
  m.forgetVoice();
  assert.ok(run(27000, 30000, speech(-42)).open > 0.6, 'a microphone 22 dB quieter works at once');
});
test('voice mode: more gain opens the mouth more, and the camera does not hold spoken lips shut', () => {
  const run = (mouth) => {
    const m = new Motion();
    m.options = settings({ voice: true, mouth });
    let jaw = 0, close = 1;
    for (let t = 0; t < 6000; t += 20) {
      m.voice(t < 2000 ? -55 : t % 200 < 110 ? -30 : -42, t);
      m.input({ ...rest, MouthClose: 0.7 }, t);
      const b = m.tick(t).blends;
      if (t > 4000) { jaw += b.JawOpen; close = Math.min(close, b.MouthClose); }
    }
    return { jaw, close };
  };
  const [low, mid, high] = [60, 120, 200].map(run);
  assert.ok(low.jaw < mid.jaw && mid.jaw < high.jaw, [low.jaw, mid.jaw, high.jaw].map((x) => x.toFixed(1)).join(' '));
  assert.ok(high.close < 0.1, 'lips part ' + high.close.toFixed(2));
});

test('a slow tracker still moves the head on every tick, and a short gap does not drop the face', () => {
  const m = new Motion();
  m.options = settings({ smooth: 0, head: 100 });
  const yaw = [];
  for (let t = 0, next = 0, i = 0; t < 3000; t += 16) {
    if (t >= next) { m.input({ ...rest, yaw: 0.0003 * t }, t); next += [80, 120][i++ % 2]; } // 10 FPS, uneven
    if (t < 2990) yaw.push(m.tick(t).angles[1]);
  }
  const speed = yaw.slice(61).map((y, i) => (y - yaw[i + 60]) / (0.0003 * 16));
  assert.ok(Math.min(...speed) > 0.5 && Math.max(...speed) < 1.6, Math.min(...speed).toFixed(2) + '..' + Math.max(...speed).toFixed(2));
  assert.equal(m.tick(m.at + 450).ok, true);
  assert.equal(m.tick(m.at + 501).ok, false);
});

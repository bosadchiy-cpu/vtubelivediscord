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
  m.options = settings({ mouths: { WinkLeft: 0.45, Laugh: 1.4 } });
  m.pose = 'WinkLeft';
  const b = m.tick(30);
  assert.ok(b.blends.WinkLeft > 0 && b.blends.WinkLeft < 0.25);
  for (let t = 50; t < 2200; t += 20) {
    if (t > 830) m.pose = 'Laugh';
    m.input({ ...rest, JawOpen: 1 }, t);
    const { blends: x } = m.tick(t);
    assert.ok(x.WinkLeft + x.Laugh <= 1.00001 && 0.45 * x.WinkLeft + x.Laugh + x.JawOpen <= 1.00001);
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
test('unevenly drawn pictures keep the chosen rate (a strict gap halves 30 FPS to 15)', () => {
  const rate = (gaps, fps) => { let t = 0, prev = -1e9, n = 0; for (let i = 0; i < 300; i++) { t += gaps[i % gaps.length]; if (acceptFrame(t, prev, fps)) { prev = t; n++; } } return (n * 1000) / t; };
  assert.ok(rate([25, 41.6], 30) > 29, '30 pictures a second with jitter');
  assert.ok(Math.abs(rate([16.7], 30) - 30) < 1, '60 a second limited to 30');
  assert.ok(Math.abs(rate([33.3], 15) - 15) < 1, '30 a second limited to 15');
});

test('the smile shape eases in and stops at 60%, where the ARKit grin starts to look stretched', () => {
  const full = webcam({ MouthSmileLeft: 0.9, MouthSmileRight: 0.9 }, { auto: 0, expr: 200 });
  assert.ok(full.MouthSmileLeft > 0.55 && full.MouthSmileLeft <= 0.6);
  const mild = webcam({ MouthSmileLeft: 0.2, MouthSmileRight: 0.2 }, { auto: 0 });
  assert.ok(mild.MouthSmileLeft > 0.25, 'a mild smile still shows ' + mild.MouthSmileLeft.toFixed(2));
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

// ---- real speech: the camera mouth is never numb, syllables stay syllables, nothing flutters ----
import { speed } from '../src/render/index.js';
/** Plays face(t) (seconds after calibration) at 30 pictures and 60 ticks a second; calls each(t, tick, shown) with what the renderer shows. */
const play = (opts, seconds, face, each, { pose = '', mic } = {}) => {
  const m = new Motion(), shown = {};
  m.options = settings(opts);
  m.calibrate();
  for (let t = 0; t <= 1700; t += 50) m.input({ ...rest, JawOpen: 0.01 }, t);
  m.pose = pose;
  for (let i = 0; i < seconds * 60; i++) {
    const now = 1700 + (i * 1000) / 60;
    if (i % 2 === 0) m.input({ ...rest, JawOpen: 0.01, ...face(i / 60) }, now);
    if (mic) m.voice(mic(i / 60), now);
    const o = m.tick(now);
    for (const [k, x] of Object.entries(o.blends)) shown[k] = (shown[k] ?? 0) + (x - (shown[k] ?? 0)) * -Math.expm1(-speed(k) / 60);
    each(i / 60, o, shown);
  }
};
test('voice mode only adds: a silent room never shuts a mouth the camera sees open, and never opens a closed one', () => {
  const run = (opts, jaw, mic) => { let last; play(opts, 3, () => ({ JawOpen: jaw }), (t, o) => { last = o.blends.JawOpen; }, { mic }); return last; };
  const room = (t) => -72 + 3 * Math.sin(t * 50), loud = (t) => (t < 1 ? -72 : -25);
  for (const opts of [{}, { mouth: 200, jaw: 0 }]) for (const jaw of [0.12, 0.25, 0.5]) {
    const camera = run(opts, jaw);
    assert.ok(camera > 0.3 && Math.abs(run({ ...opts, voice: true }, jaw, room) - camera) < 0.01, 'room only, jaw ' + jaw);
    assert.ok(run({ ...opts, voice: true }, jaw, loud) >= camera - 0.01);
  }
  assert.ok(run({ voice: true }, 0.12, loud) > run({}, 0.12) + 0.2, 'a loud syllable opens further');
  assert.equal(run({ voice: true, mouth: 200, jaw: 0 }, 0.01, room), 0, 'closed lips in a quiet room');
});
test('every held pose keeps the live jaw and lips, less only what the model opens in that pose itself', () => {
  const run = (pose, face, opts) => { let last; play(opts, 3, () => face, (t, o) => { last = o.blends; }, { pose }); return last; };
  const talking = { JawOpen: 0.25, MouthFunnel: 0.3, EyeBlinkLeft: 0.7, EyeBlinkRight: 0.7 }, free = run('', talking);
  for (const [i, pose] of poses.entries()) for (const own of [0, (i % 5) / 4]) {
    const b = run(pose, talking, { mouths: { [pose]: own } });
    for (const k of ['JawOpen', 'MouthFunnel']) assert.ok(Math.abs(b[k] - (1 - own) * free[k]) < 0.01, `${pose} ${own} ${k} ${b[k].toFixed(2)}`);
    assert.ok(b[pose] > 0.99 && b.EyeBlinkLeft < 0.01, 'the lids stay with the pose');
  }
  assert.ok(Math.abs(run('JoyFull', talking, { mapV3: true, mouths: { JoyFull: 0, JoyManual: 0.9 } }).JawOpen - 0.1 * run('', talking, { mapV3: true }).JawOpen) < 0.01, 'v3: the group that is really sent');
  assert.ok(run('Laugh', talking).JawOpen > 0.4 * free.JawOpen, 'no model measured yet');
  assert.ok(run('Yawn', talking).JawOpen <= 1 && run('Yawn', talking).MouthFunnel < 0.01, 'a yawn needs the whole mouth');
});
test('syllables keep their shape and time at 200%, small openings show, the gain slider only opens further', () => {
  const syllables = (t) => 0.21 - 0.19 * Math.cos(2 * Math.PI * 4 * t), seen = [];
  play({ mouth: 200, jaw: 0 }, 4, (t) => ({ JawOpen: syllables(t) }), (t, o, x) => { if (t > 1) seen.push([t, x.JawOpen]); });
  const like = (late) => {
    const a = seen.map(([t]) => syllables(t - late / 1000)), b = seen.map((x) => x[1]), mid = (x) => x.reduce((p, q) => p + q) / x.length, A = mid(a), B = mid(b);
    const sum = (f) => a.reduce((s, _, i) => s + f(a[i] - A, b[i] - B), 0);
    return sum((p, q) => p * q) / Math.sqrt(sum((p) => p * p) * sum((_, q) => q * q));
  };
  const late = [0, 10, 20, 30, 40, 50, 60, 70, 80].reduce((a, b) => (like(b) > like(a) ? b : a));
  assert.ok(late <= 40 && like(late) > 0.95, `${late} ms late, likeness ${like(late).toFixed(2)}`);
  const open = seen.filter((x) => x[1] > 0.5);
  assert.ok(open.filter((x) => x[1] > 0.97).length < 0.35 * open.length, 'not at the ceiling');
  assert.ok(Math.min(...seen.map((x) => x[1])) < 0.45 && Math.max(...seen.map((x) => x[1])) > 0.85);
  const jaw = (mouth, x) => { let last; play({ mouth, jaw: 0 }, 1, () => ({ JawOpen: x }), (t, o) => { last = o.blends.JawOpen; }); return last; };
  assert.ok(jaw(200, 0.04) > 0.35 && jaw(120, 0.04) > 0.25, 'lips just parted');
  for (const x of [0.03, 0.08, 0.2, 0.4, 0.8]) {
    const steps = [0, 25, 50, 100, 120, 150, 200].map((g) => jaw(g, x));
    assert.ok(steps[0] < 0.1 && steps.every((s, i) => !i || s >= steps[i - 1] - 1e-9), x + ': ' + steps.map((s) => s.toFixed(2)).join(' '));
  }
});
test('a wide open mouth is rounded only a little, a nearly closed one fully', () => {
  const pucker = (jaw) => { let last; play({ mouth: 200, jaw: 0 }, 1, () => ({ JawOpen: jaw, MouthPucker: 0.6 }), (t, o) => { last = o.blends; }); return last.MouthPucker; };
  assert.ok(pucker(0.01) > 0.97 && pucker(0.7) > 0.2 && pucker(0.7) < 0.35, pucker(0.7).toFixed(2));
});
test('lids: small scores and a trembling squint do not flutter, a blink closes fully at once', () => {
  const travel = (face) => { let sum = 0, last = null; play({}, 4, face, (t, o, x) => { if (t > 1.5) { sum += Math.abs(x.EyeBlinkLeft - last); } last = x.EyeBlinkLeft; }); return sum / 2.5; };
  const both = (x) => ({ EyeBlinkLeft: x, EyeBlinkRight: x });
  assert.ok(travel((t) => both(0.12 + 0.06 * Math.sin(t * 25))) < 0.01, 'talking, looking down');
  assert.ok(travel((t) => both(0.4 + 0.06 * Math.sin(t * 25))) < 0.05, 'squinting');
  let closed = 0, at = null;
  play({}, 3, (t) => both(t >= 2 && t < 2.13 ? 0.5 : 0.08), (t, o, x) => { if (t > 1.9) { closed = Math.max(closed, x.EyeBlinkLeft); if (x.EyeBlinkLeft > 0.5) at ??= t - 2; } });
  assert.ok(closed > 0.93 && at < 0.05, `${closed.toFixed(2)} after ${at?.toFixed(3)} s`);
});
test('eyes kept shut stay shut and open again; eyes that only narrow stay between', () => {
  const lid = (face, at) => { let x; play({}, 3, face, (t, o, seen) => { if (t < at) x = seen.EyeBlinkLeft; }); return x; };
  const from1 = (a, b = a) => (t) => { const x = t < 1 ? 0.05 : t < 2.5 ? a : b; return { EyeBlinkLeft: x, EyeBlinkRight: x }; };
  for (const x of [0.45, 0.5, 0.6, 0.8]) assert.ok(lid(from1(x), 2.5) > 0.98, 'shut for 1.5 s, score ' + x);
  assert.ok(lid((t) => from1(0.6 + 0.12 * Math.sin(t * 25))(t), 2.5) > 0.98, 'squeezed and trembling');
  assert.ok(lid(from1(0.7, 0.25), 3) < 0.35 && lid(from1(0.5, 0.1), 2.7) < 0.05, 'open again');
  const narrow = lid((t) => from1(0.4 * Math.min(1, Math.max(0, t - 1) / 0.8))(t), 2.5);
  assert.ok(narrow > 0.35 && narrow < 0.7, 'narrowed ' + narrow.toFixed(2));
});
test('syllables do not switch emotions, a lasting face does; wide eyes with lowered brows are not surprise', () => {
  const shows = (face, seconds = 4) => { const list = []; let end; play({}, seconds, face, (t, o) => { const e = o.autoWeight > 0.12 ? o.auto : ''; if (e && e !== list.at(-1)) list.push(e); end = e; }); return { list, end }; };
  const syllable = (t) => t % 0.5 < 0.15, smile = { MouthSmileLeft: 0.5, MouthSmileRight: 0.5 }, frown = { BrowDownLeft: 0.2, BrowDownRight: 0.2 };
  assert.deepEqual(shows((t) => (syllable(t) ? { ...smile, JawOpen: 0.3 } : { MouthPucker: 0.1 })).list, [], 'speech alone');
  assert.deepEqual(shows((t) => ({ ...frown, ...(syllable(t) ? { ...smile, JawOpen: 0.3 } : {}) })).list, ['AngryFull'], 'an angry sentence');
  assert.deepEqual(shows((t) => ({ ...frown, EyeWideLeft: 0.1, EyeWideRight: 0.1, JawOpen: syllable(t) ? 0.5 : 0.1 })).list, ['AngryFull']);
  assert.notEqual(shows(() => ({ ...frown, EyeSquintLeft: 0.3, EyeSquintRight: 0.3 })).end, 'AngryFull', 'tears');
  assert.equal(shows((t) => (t < 2 ? frown : smile)).end, 'JoyFull', 'a new face takes over');
});
test('a grimace is not joy, tears and lasting worry are sorrow, a frown shows at once', () => {
  const run = (face, opts) => { const at = {}; let end, b; play(opts, 4, face, (t, o) => { end = o.autoWeight > 0.12 ? o.auto : ''; if (end) at[end] ??= t; b = o.blends; }); return { at, end, b }; };
  const two = (name, x) => ({ [name + 'Left']: x, [name + 'Right']: x }), frown = two('BrowDown', 0.25);
  const disgust = run(() => ({ ...frown, ...two('EyeSquint', 0.15), ...two('MouthSmile', 0.5), ...two('MouthUpperUp', 0.2) }));
  assert.deepEqual(Object.keys(disgust.at), ['AngryFull'], 'bared teeth under lowered brows');
  assert.ok(disgust.b.NoseSneerLeft > 0.6 && run(() => two('MouthUpperUp', 0.2)).b.NoseSneerLeft < 0.01, 'the nose wrinkles with them, not with every "e"');
  assert.equal(run(() => ({ ...frown, ...two('MouthUpperUp', 0.2) }), { expr: 0 }).b.NoseSneerLeft, 0);
  assert.equal(run(() => ({ ...frown, ...two('EyeSquint', 0.2) })).end, 'SorrowFull', 'tears');
  const brows = { BrowInnerUp: 0.35 };
  assert.equal(run(() => brows).end, 'SorrowFull', 'worry');
  assert.ok(!run((t) => (t % 2 < 0.6 ? brows : {})).at.SorrowFull, 'a raise in passing');
  const after = run((t) => ({ ...brows, ...(t < 1.5 ? two('MouthSmile', 0.5) : {}) })).at.SorrowFull ?? 9, alone = run(() => brows).at.SorrowFull;
  assert.ok(after - 1.5 > alone, `a smile that has just ended: ${after.toFixed(2)} s, without ${alone.toFixed(2)} s`);
  assert.ok(run(() => frown).at.AngryFull < 0.35, 'quick');
  assert.deepEqual(run(() => ({ ...brows, ...two('EyeWide', 0.14) })).at, {}, 'raised brows over wide eyes are not worry');
  assert.deepEqual(run(() => ({ ...two('EyeWide', 0.14), JawOpen: 0.6 })).at, {}, 'a shout with wide eyes is not surprise');
});
test('laughter stays laughter while the jaw goes up and down, and closed lips keep time with the jaw', () => {
  const seen = [], big = { MouthSmileLeft: 0.6, MouthSmileRight: 0.6, MouthUpperUpLeft: 0.3, MouthUpperUpRight: 0.3 };
  play({ mapV3: true }, 6, (t) => ({ ...big, JawOpen: t % 1 < 0.5 ? 0.4 : 0.06 }), (t, o) => { if (t > 2 && o.auto !== seen.at(-1)) seen.push(o.auto); });
  assert.deepEqual(seen, ['LaughLive']);
  let early, end;
  play({}, 1, (t) => ({ JawOpen: t < 0.5 ? 0.01 : 0.4, MouthClose: t < 0.5 ? 0 : 0.5 }), (t, o) => { if (t < 0.55) early = o.blends; end = o.blends; });
  assert.ok(Math.abs(early.MouthClose / end.MouthClose - early.JawOpen / end.JawOpen) < 0.1);
});
test('the leading emotion yields only to a clearly stronger one', () => {
  const seen = [], face = (t) => ({ BrowDownLeft: 0.25, BrowDownRight: 0.25, MouthSmileLeft: t < 1.5 ? 0 : 0.23 + 0.03 * Math.sin(t * 6), MouthSmileRight: t < 1.5 ? 0 : 0.23 + 0.03 * Math.sin(t * 6) });
  play({ mapV3: true }, 5, face, (t, o) => { const e = o.autoWeight > 0.12 ? o.auto : ''; if (e && e !== seen.at(-1)) seen.push(e); });
  assert.ok(seen.length <= 2, seen.join(' '));
});

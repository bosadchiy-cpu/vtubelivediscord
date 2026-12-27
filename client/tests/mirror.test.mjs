import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Motion, settings } from '../src/facelink/motion.js';
import { HAND_BONES, restPose } from '../src/facelink/hands.js';

const raw = { pitch: 0.2, yaw: 0.3, roll: 0.2, JawOpen: 0, EyeLookOutLeft: 0.6, EyeLookInRight: 0.6, MouthLeft: 0.5 }; // looks down, everything else to the own left
function track(options) {
  const m = new Motion();
  m.options = settings(options);
  let out;
  for (let t = 0; t < 1500; t += 20) { m.input(raw, t); out = m.tick(t); }
  return out;
}
const head = (options) => track(options).angles.map(Math.sign);
let run = 0;
const start = (saved) => { globalThis.localStorage = { facelink: JSON.stringify(saved) }; return import('../src/facelink/index.js?mirror' + run++); };

test('the avatar is a mirror picture, «Лево ↔ право» makes it anatomical, VSeeFace gets the sides as tracked', async () => {
  const sent = [];
  let tracker = null;
  globalThis.window = globalThis;
  globalThis.isTauri = true;
  globalThis.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => { if (cmd === 'vmc_send') sent.push(args); } };
  globalThis.Worker = class { constructor() { tracker = this; } postMessage() {} terminate() {} };
  const FL = await start({ toLink: true, toVsf: true });
  let frame;
  FL.subscribe((e) => { if (e.frame) frame = e.frame; });
  FL.startDemo();
  const rest = restPose(true);
  for (const mapV3 of [false, true]) for (const invertX of [false, true]) {
    FL.prefs.invertX = invertX;
    const out = track({ mapV3, invertX, body: false });
    out.blends.WinkLeft = 1; // a manual pose
    out.bones = HAND_BONES.map((n) => [n, n === 'LeftUpperArm' ? [0.1, 0.2, 0.3, 0.9] : rest[n]]);
    sent.length = 0;
    tracker.onmessage({ data: { out, time: 0 } });
    const link = sent.find((s) => s.targets[0][1]).frame, vsf = sent.find((s) => !s.targets[0][1]).frame;
    assert.equal(sent.length, 2);
    assert.deepEqual([vsf.blends, vsf.bones], [Object.entries(out.blends), out.bones]);
    assert.deepEqual([link.blends, link.bones, link.angles], [Object.entries(frame.blends), frame.bones, frame.angles], 'preview and stream agree');
    assert.deepEqual([Object.keys(frame.blends), frame.bones.map((b) => b[0])], [Object.keys(out.blends), HAND_BONES], 'same schema');
    const b = frame.blends, [near, far] = invertX ? ['Left', 'Right'] : ['Right', 'Left'];
    assert.deepEqual(frame.angles.map(Math.sign), invertX ? [-1, -1, 1] : [-1, 1, -1]);
    assert.ok(b['EyeLookOut' + near] > 0.3 && b['EyeLookIn' + far] > 0.3 && b['EyeLookOut' + far] === 0);
    assert.ok(b['Mouth' + near] > 0.3 && b['Mouth' + far] === 0);
    assert.deepEqual([b.WinkLeft, b.WinkRight], [1, 0], 'the button keeps the side of the avatar');
    assert.deepEqual(frame.bones.find((x) => x[0] === near + 'UpperArm')[1], invertX ? [0.1, 0.2, 0.3, 0.9] : [0.1, -0.2, -0.3, 0.9]);
  }
  FL.stop();
  delete globalThis.isTauri;
});

test('saved orientation switches are converted once', async () => {
  const flags = async (saved) => { const { prefs: p } = await start(saved); return [p.invertX, p.invertY, p.invertZ]; };
  // Signs of pitch, yaw, roll before 1.6.0.
  const before = (p) => [p.invertY ? -1 : 1, p.invertX ? -1 : 1, p.invertZ ? -1 : 1];
  for (const invertX of [false, true]) for (const invertY of [false, true]) for (const invertZ of [false, true]) {
    const saved = { invertX, invertY, invertZ, toLink: false, toVsf: true };
    assert.deepEqual(head((await start(saved)).prefs), before(saved), 'VSeeFace alone: every head stays');
  }
  const fixed = { invertX: false, invertY: true, invertZ: true };
  assert.deepEqual(await flags(fixed), [false, false, false]);
  assert.deepEqual(head({}), before(fixed));
  assert.deepEqual(await flags({}), [false, false, false]);
  assert.deepEqual(await flags({ ...fixed, invertX: true }), [true, false, true]);
  assert.deepEqual(await flags({ ...fixed, mirror160: true }), [false, true, true], 'a later choice stays');
  const rate = async (saved) => (await start(saved)).prefs.rate;
  assert.deepEqual([await rate({}), await rate({ autoSens: 150, auto: 90 })], [30, 60], 'the preset «Стримерский» now means 60 FPS');
});

// Webcam hand tracking (src/facelink/hands.js) on synthetic MediaPipe hands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveHand, restPose, Hands, HAND_BONES, qmul, qrot, syntheticHand } from '../src/facelink/hands.js';
const makeHand = (side, o) => syntheticHand(side, o, FACE, ASPECT);

const ASPECT = 4 / 3, FACE = { x: 0.5, y: 0.35, width: 0.25 };
const chain = (pose, side) => {
  const sx = side === 'Left' ? -1 : 1, qu = pose[side + 'UpperArm'], ql = qmul(qu, pose[side + 'LowerArm']), qh = qmul(ql, pose[side + 'Hand']);
  return { upper: qrot(qu, [sx, 0, 0]), fore: qrot(ql, [sx, 0, 0]), fingers: qrot(qh, [sx, 0, 0]), palm: qrot(qh, [0, -1, 0]) };
};

test('a left hand raised beside the head: forearm up, fingers up, palm to the viewer, elbow on the left', () => {
  const h = makeHand('Left');
  const pose = solveHand('Left', h.image, h.world, FACE, ASPECT);
  const c = chain(pose, 'Left');
  assert.ok(c.fore[1] > 0.6, 'forearm points up ' + c.fore.map((x) => x.toFixed(2)));
  assert.ok(c.fingers[1] > 0.8, 'fingers up ' + c.fingers.map((x) => x.toFixed(2)));
  assert.ok(c.palm[2] > 0.7, 'palm faces the viewer ' + c.palm.map((x) => x.toFixed(2)));
  assert.ok(c.upper[0] < -0.3, 'upper arm goes out to the avatar\'s left (-X) ' + c.upper.map((x) => x.toFixed(2)));
});

test('the right hand mirrors the left one', () => {
  const L = chain(solveHand('Left', makeHand('Left').image, makeHand('Left').world, FACE, ASPECT), 'Left');
  const r = makeHand('Right', { wrist: [0.1, 0.25] });
  const R = chain(solveHand('Right', r.image, r.world, FACE, ASPECT), 'Right');
  for (const k of ['upper', 'fore', 'fingers', 'palm']) {
    assert.ok(Math.abs(L[k][0] + R[k][0]) < 0.05 && Math.abs(L[k][1] - R[k][1]) < 0.05 && Math.abs(L[k][2] - R[k][2]) < 0.05, k);
  }
});

test('a fist curls every finger towards the palm, an open hand keeps them straight', () => {
  const tip = (pose, side, f) => { const sx = side === 'Left' ? -1 : 1; let q = [0, 0, 0, 1]; for (const j of ['Proximal', 'Intermediate', 'Distal']) q = qmul(q, pose[side + f + j]); return qrot(q, [sx, 0, 0]); };
  for (const side of ['Left', 'Right']) {
    const open = solveHand(side, makeHand(side).image, makeHand(side).world, FACE, ASPECT);
    const fist = solveHand(side, makeHand(side, { curl: 1.2 }).image, makeHand(side, { curl: 1.2 }).world, FACE, ASPECT);
    for (const f of ['Index', 'Middle', 'Ring', 'Little']) {
      assert.ok(tip(open, side, f)[1] > -0.2, side + f + ' open stays straight');
      const sx = side === 'Left' ? -1 : 1, first = qrot(fist[side + f + 'Proximal'], [sx, 0, 0]);
      assert.ok(first[1] < -0.8, side + f + ' first joint bends to the palm side (rest palm is -Y)');
      const total = ['Proximal', 'Intermediate', 'Distal'].reduce((t, j) => t + 2 * Math.acos(Math.min(1, fist[side + f + j][3])), 0);
      assert.ok(total > 3, side + f + ' a fist folds past 180°: ' + total.toFixed(2));
    }
  }
});

test('hands keep a fixed bone list, ease back to rest when lost, and rest lowers the arms', () => {
  assert.equal(HAND_BONES.length, 36);
  const hands = new Hands();
  const h = makeHand('Left');
  let out;
  for (let t = 0; t < 1000; t += 33) { hands.input([h], FACE, ASPECT, t); out = hands.tick(t); }
  assert.deepEqual(out.map((b) => b[0]), HAND_BONES);
  const raised = chain(Object.fromEntries(out), 'Left');
  assert.ok(raised.fore[1] > 0.5);
  for (let t = 1000; t < 4000; t += 33) out = hands.tick(t);
  const rest = chain(Object.fromEntries(out), 'Left');
  assert.ok(rest.upper[1] < -0.9, 'arm back down ' + rest.upper.map((x) => x.toFixed(2)));
  const right = chain(restPose(), 'Right');
  assert.ok(right.upper[1] < -0.9 && right.upper[0] > 0.2, 'right arm down and outwards');
});

test('a slow camera still moves the arm on every tick', () => {
  const hands = new Hands(), speed = [];
  let before = null;
  for (let t = 0, next = 0, i = 0; t < 3000; t += 16) {
    if (t >= next) { hands.input([makeHand('Left', { wrist: [0.88, 0.6 - t * 0.0001] })], FACE, ASPECT, t); next += [80, 120][i++ % 2]; } // 10 FPS, uneven
    const q = hands.tick(t, { smooth: 0 })[0][1];
    if (t > 1000) speed.push(Math.acos(Math.min(1, q.reduce((s, x, k) => s + x * before[k], 0))));
    before = q;
  }
  const mean = speed.reduce((a, b) => a + b) / speed.length;
  assert.ok(Math.min(...speed) > 0.6 * mean && Math.max(...speed) < 1.5 * mean, `${Math.min(...speed) / mean}..${Math.max(...speed) / mean}`);
});

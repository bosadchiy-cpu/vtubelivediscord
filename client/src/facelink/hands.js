// Webcam hand tracking: MediaPipe hand landmarks -> arm, hand and finger rotations sent as VMC bones.
//
// Space W, the one Avatar Link's renderer and stream use for VMC bones: the avatar faces +Z, up is +Y,
// its left arm points along -X (the fixed arm pose in src-tauri/src/facelink.rs lowers the left arm with
// +72° about Z). Quaternions are [x, y, z, w] with the usual algebra. The camera sees the user the way a
// viewer sees the avatar, so image right -> -X, image down -> -Y, towards the camera -> +Z.

const SIDES = ['Left', 'Right'];
const FINGERS = [['Index', 5], ['Middle', 9], ['Ring', 13], ['Little', 17]];
const JOINTS = ['Proximal', 'Intermediate', 'Distal'];
export const HAND_BONES = SIDES.flatMap((s) => [s + 'UpperArm', s + 'LowerArm', s + 'Hand',
  ...['Thumb', 'Index', 'Middle', 'Ring', 'Little'].flatMap((f) => JOINTS.map((j) => s + f + j))]);

// Body proportions in metres. Only directions leave this module, so the avatar's own sizes do not matter.
const UPPER = 0.27, FORE = 0.25, FACE = 0.15, SHOULDER_X = 0.17, SHOULDER_Y = -0.24, SHOULDER_Z = -0.03;
const FOV = 0.83; // 2·tan(22.5°): image height in metres per metre of distance for a ~45° vertical webcam

// ---- small vector / quaternion helpers ----
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul3 = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const angle = (a, b) => Math.acos(clamp(dot(norm(a), norm(b)), -1, 1));
export const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];
export const qinv = (q) => [-q[0], -q[1], -q[2], q[3]];
const qaxis = (axis, a) => { const s = Math.sin(a / 2); return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(a / 2)]; };
export const qrot = (q, v) => { const p = qmul(qmul(q, [v[0], v[1], v[2], 0]), qinv(q)); return [p[0], p[1], p[2]]; };
const qnorm = (q) => { const l = Math.hypot(...q) || 1; return q.map((x) => x / l); };
function qfromTo(a, b) {
  a = norm(a); b = norm(b);
  const d = dot(a, b);
  if (d < -0.9999) return qaxis(norm(Math.abs(a[1]) < 0.9 ? cross(a, [0, 1, 0]) : cross(a, [1, 0, 0])), Math.PI);
  const c = cross(a, b);
  return qnorm([c[0], c[1], c[2], 1 + d]);
}
export function qslerp(a, b, t) {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  if (d < 0) { b = b.map((x) => -x); d = -d; }
  if (d > 0.9995) return qnorm(a.map((x, i) => x + (b[i] - x) * t));
  const th = Math.acos(d), s = Math.sin(th);
  return a.map((x, i) => (x * Math.sin((1 - t) * th) + b[i] * Math.sin(t * th)) / s);
}
// Rotation taking the orthonormal pair (f0, n0) onto (f, n).
function qfromBasis(f0, n0, f, n) {
  const q1 = qfromTo(f0, f);
  const n1 = qrot(q1, n0);
  const nPerp = norm(sub(n, mul3(f, dot(n, f))));
  let tw = angle(n1, nPerp);
  if (dot(cross(n1, nPerp), f) < 0) tw = -tw;
  return qmul(qaxis(f, tw), q1);
}

/** Pose that hands go back to when they leave the frame: arms down (or the T-pose) and relaxed fingers. */
export function restPose(armsDown = true) {
  const out = {};
  for (const s of SIDES) {
    const sx = s === 'Left' ? -1 : 1;
    out[s + 'UpperArm'] = armsDown ? qaxis([0, 0, 1], -sx * 1.26) : [0, 0, 0, 1];
    out[s + 'LowerArm'] = [0, 0, 0, 1];
    out[s + 'Hand'] = [0, 0, 0, 1];
    for (const f of ['Index', 'Middle', 'Ring', 'Little']) for (const j of JOINTS) out[s + f + j] = qaxis([0, 0, 1], -sx * 0.12);
    for (const j of JOINTS) out[s + 'Thumb' + j] = qaxis([1, 0, 0], 0.08);
  }
  return out;
}

/**
 * One detected hand -> local rotations of its arm, hand and fingers.
 * side: the user's (and avatar's) side. image: 21 landmarks {x, y} normalised to the frame;
 * world: 21 landmarks in metres (MediaPipe world coordinates); face: {x, y, width} in image units,
 * width already in frame heights; aspect: frame width / height.
 */
export function solveHand(side, image, world, face, aspect) {
  const sx = side === 'Left' ? -1 : 1, out = {};
  const wp = world.map((p) => [-p.x, -p.y, -p.z]); // camera -> W
  const ip = image.map((p) => [p.x * aspect, p.y]); // frame heights
  // Distances: the face width gives the camera distance, the hand's real size (world landmarks) against
  // its size in the frame gives the hand's distance.
  const camD = FACE / (FOV * face.width);
  const realHand = len(sub(wp[9], wp[0])) || 0.09;
  const seen = Math.hypot(ip[9][0] - ip[0][0], ip[9][1] - ip[0][1]) || 1e-3;
  const handD = clamp(realHand / (FOV * seen), camD - 0.55, camD + 0.25);
  const m = FOV * handD; // metres per frame height at the hand
  const wrist = [-(ip[0][0] - face.x * aspect) * m, -(ip[0][1] - face.y) * m, camD - handD];
  // Two-bone IK from the shoulder to the wrist; the elbow hangs down, slightly out and back.
  const p = sub(wrist, [sx * SHOULDER_X, SHOULDER_Y, SHOULDER_Z]);
  const d = clamp(len(p), 0.08, UPPER + FORE - 1e-3), dir = norm(p);
  const a = Math.acos(clamp((UPPER * UPPER + d * d - FORE * FORE) / (2 * UPPER * d), -1, 1));
  let pole = sub(norm([sx * 0.35, -1, -0.45]), mul3(dir, dot(norm([sx * 0.35, -1, -0.45]), dir)));
  if (len(pole) < 1e-3) pole = [0, 0, -1];
  pole = norm(pole);
  const elbowDir = add(mul3(dir, Math.cos(a)), mul3(pole, Math.sin(a)));
  const foreDir = norm(sub(mul3(dir, d), mul3(elbowDir, UPPER)));
  const rest = [sx, 0, 0];
  const qu = qfromTo(rest, elbowDir);
  let ql = qfromTo(rest, qrot(qinv(qu), foreDir));
  // Hand: fingers along wrist -> middle knuckle, palm normal from the knuckle line.
  const f = norm(sub(wp[9], wp[0]));
  const nn = norm(mul3(cross(sub(wp[5], wp[0]), sub(wp[17], wp[0])), sx < 0 ? 1 : -1));
  const world_ = qfromBasis(rest, [0, -1, 0], f, nn);
  let qh = qmul(qinv(qmul(qu, ql)), world_);
  // Share the forearm roll between forearm and wrist, like a real forearm does.
  const proj = dot([qh[0], qh[1], qh[2]], rest);
  const twist = qnorm([rest[0] * proj, rest[1] * proj, rest[2] * proj, qh[3]]);
  const half = qslerp([0, 0, 0, 1], twist, 0.6);
  ql = qmul(ql, half);
  qh = qmul(qinv(half), qh);
  Object.assign(out, { [side + 'UpperArm']: qu, [side + 'LowerArm']: ql, [side + 'Hand']: qh });
  // Fingers bend towards the palm: about Z (sign by side) for the four fingers, about X for the thumb.
  for (const [name, i] of FINGERS) {
    const s0 = sub(wp[i + 1], wp[i]), s1 = sub(wp[i + 2], wp[i + 1]), s2 = sub(wp[i + 3], wp[i + 2]);
    const prox = clamp(Math.atan2(dot(norm(s0), nn), dot(norm(s0), f)), -0.3, 1.6);
    const bends = [prox, clamp(angle(s0, s1), 0, 1.75), clamp(angle(s1, s2), 0, 1.5)];
    JOINTS.forEach((j, k) => { out[side + name + j] = qaxis([0, 0, 1], -sx * bends[k]); });
  }
  const t = [sub(wp[1], wp[0]), sub(wp[2], wp[1]), sub(wp[3], wp[2]), sub(wp[4], wp[3])];
  const thumb = [clamp(angle(t[0], t[1]) * 0.5, 0, 0.6), clamp(angle(t[1], t[2]), 0, 1.0), clamp(angle(t[2], t[3]), 0, 1.3)];
  JOINTS.forEach((j, k) => { out[side + 'Thumb' + j] = qaxis([1, 0, 0], thumb[k]); });
  return out;
}

/** Smooths solved poses over time and eases a hand back to rest when it leaves the frame. */
export class Hands {
  constructor() { this.state = {}; this.from = {}; this.target = {}; this.step = 33; this.seen = { Left: -Infinity, Right: -Infinity }; this.last = null; this.count = 0; }
  /** hands: [{ side, image, world }] with the user's side; face: { x, y, width } (frame units). */
  input(hands, face, aspect, now) {
    this.count = 0;
    if (!face) return;
    for (const h of hands) {
      try {
        const next = solveHand(h.side, h.image, h.world, face, aspect), gap = now - this.seen[h.side];
        for (const n in next) this.from[n] = gap < 300 ? this.shown(n, h.side, now) : next[n];
        if (gap < 300) this.step += (gap - this.step) * 0.2;
        Object.assign(this.target, next); this.seen[h.side] = now; this.count++;
      } catch {}
    }
  }
  /** On the way to the last sample, as the head in motion.js: arms glide between the pictures of a slow camera too. */
  shown(name, side, now) {
    const a = (now - this.seen[side]) / (this.step * 1.25);
    return a < 1 ? qslerp(this.from[name], this.target[name], a) : this.target[name];
  }
  /** Bone list in a fixed order, so the stream schema never changes while hands are on. */
  tick(now, { arms = true, smooth = 65 } = {}) {
    const dt = clamp((now - (this.last ?? now - 16)) / 1000, 0.001, 0.08);
    this.last = now;
    const rest = restPose(arms), gain = smooth / 100;
    return HAND_BONES.map((name) => {
      const side = name.startsWith('Left') ? 'Left' : 'Right', live = now - this.seen[side] < 300;
      const goal = live ? this.shown(name, side, now) : rest[name];
      const tau = live ? 0.045 + 0.09 * gain : 0.35;
      const prev = this.state[name] ?? rest[name];
      return [name, (this.state[name] = qslerp(prev, goal, 1 - Math.exp(-dt / tau)))];
    });
  }
}

// A hand as MediaPipe would report it (camera space: x right, y down, z away; metres), for the demo and tests.
// Fingers along `up`, palm facing `palm`, fingers curled by `curl` per joint; the thumb sits towards the body.
export function syntheticHand(side, { wrist = [0.9, 0.25], up = [0, -1, 0], palm = [0, 0, -1], curl = 0 } = {}, face = { width: 0.25 }, aspect = 4 / 3) {
  const u = up, p = palm, across = [u[1] * p[2] - u[2] * p[1], u[2] * p[0] - u[0] * p[2], u[0] * p[1] - u[1] * p[0]];
  const s = side === 'Left' ? 1 : -1;
  const at = (a, b, c) => [a * u[0] + b * across[0] * s + c * p[0], a * u[1] + b * across[1] * s + c * p[1], a * u[2] + b * across[2] * s + c * p[2]];
  const w = [[0, 0, 0]];
  w.push(at(0.025, -0.025, 0), at(0.045, -0.04, 0), at(0.06, -0.05, 0), at(0.075, -0.055, 0));
  for (const x of [-0.022, 0, 0.018, 0.034]) {
    let pos = at(0.085, x, 0), a = 0;
    w.push(pos);
    for (const l of [0.04, 0.025, 0.02]) { a += curl; const d = at(l * Math.cos(a), 0, l * Math.sin(a)); pos = add(pos, d); w.push(pos); }
  }
  const k = 1 / (FOV * (FACE / (FOV * face.width)));
  return { side, image: w.map((q) => ({ x: wrist[0] + (q[0] * k) / aspect, y: wrist[1] + q[1] * k })), world: w.map(([x, y, z]) => ({ x, y, z })) };
}

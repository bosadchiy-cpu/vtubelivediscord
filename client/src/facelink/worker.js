// Face tracking worker (Face Link): MediaPipe Face Landmarker + the Face Link motion pipeline.
// It lives off the main thread on purpose: worker timers are not throttled when the window is
// hidden or minimised to the tray, so tracking keeps running. Built as a classic script by
// scripts/facelink-assets.mjs because MediaPipe loads its WASM loader with importScripts().
// The page starts it twice: a detection blocks its thread for 10-70 ms, so the one named «detector» looks at the
// pictures, and the other moves the avatar on an even timer.
import { FaceLandmarker, FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { Hands, restPose, HAND_BONES, syntheticHand } from './hands.js';
import { Motion, settings, buttons } from './motion.js';

// The detector's state:
let tracker = null,
  files = null,
  handTracker = null,
  handInit = null,
  face = null,
  delegate = '',
  previous = 0,
  out = null, // port to the other worker
  withHands = false,
  looking = false, // the page asked how bright the picture is
  fails = 0,
  failedAt = 0,
  epoch = 0;
// The other worker's state:
let phase = 'off', // 'off' | 'camera' | 'demo'
  motion = new Motion(),
  hands = new Hands(),
  start = 0,
  lastUI = 0,
  lastSent = 0,
  count = 0,
  ended = 0,
  loop = null,
  every = 31; // ms between output frames

// Hand bones ride along once hand tracking was on, so that raised hands go down when it is switched off;
// the list never changes length.
const withBones = (f, now, live) => {
  if (motion.options.hands || hands.last) {
    const rest = restPose(motion.options.arms);
    f.bones = live ? hands.tick(now, motion.options) : HAND_BONES.map((n) => [n, rest[n]]);
  }
  return f;
};
function pace(o = {}) {
  const ms = o.rate === 60 || o.toVsf ? 16 : 31; // Chromium fires timers of 32 ms and more unevenly, 31 or 47 ms apart
  if (loop && ms === every) return;
  every = ms;
  clearInterval(loop);
  loop = phase === 'off' ? null : setInterval(tick, every);
}
const neutral = (now) => {
  const z = new Motion();
  z.options = motion.options;
  z.body = motion.body;
  return withBones(z.tick(now), now, false);
};
function ensureHands() {
  if (handTracker || handInit) return;
  const base = location.origin + '/facelink';
  const run = epoch, make = (d) => HandLandmarker.createFromOptions(files, {
    canvas: glCanvas(),
    baseOptions: { modelAssetPath: base + '/hand_landmarker.task', delegate: d },
    runningMode: 'VIDEO', numHands: 2, minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
  });
  handInit = (fails > 1 || delegate === 'CPU' ? make('CPU') : make('GPU').catch(() => make('CPU'))).then((t) => { if (run === epoch) handTracker = t; else t.close(); }, (e) => { handInit = null; postMessage({ error: 'Трекер рук не запустился: ' + e }); });
}

// MediaPipe draws on this canvas; a lost WebGL context (driver reset, sleep, other GPU) never comes back by itself.
function glCanvas() {
  const canvas = new OffscreenCanvas(1, 1), run = epoch;
  canvas.addEventListener('webglcontextlost', () => { if (run === epoch) recover('видеокарта перезапустилась. Включите камеру ещё раз. Если повторяется, обновите драйвер видеокарты.'); });
  return canvas;
}
// GPU (WebGL2 in the worker) is several times faster per face; CPU is the fallback and the choice after a second failure.
async function createTracker() {
  const base = location.origin + '/facelink', run = epoch;
  let made;
  files = await FilesetResolver.forVisionTasks(base);
  const make = (d) => FaceLandmarker.createFromOptions(files, {
    canvas: glCanvas(),
    baseOptions: { modelAssetPath: base + '/face_landmarker.task', delegate: d },
    runningMode: 'VIDEO',
    numFaces: 1,
    minFaceDetectionConfidence: 0.55,
    minTrackingConfidence: 0.5,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  });
  try {
    // Without a graphics driver the "GPU" is emulated and slower than the CPU path.
    if (fails > 1 || !new OffscreenCanvas(1, 1).getContext('webgl2', { failIfMajorPerformanceCaveat: true })) throw 0;
    made = await make('GPU');
    delegate = 'GPU';
  } catch { made = await make('CPU'); delegate = 'CPU'; }
  if (run === epoch) tracker = made; else made.close(); // the context was lost again meanwhile: a newer attempt runs
}
/** A tracker that broke while running is built anew; calibration and settings stay. The third failure within a minute is shown. */
async function recover(e) {
  const now = performance.now(), old = [tracker, handTracker];
  fails = now - failedAt > 60000 ? 1 : fails + 1;
  failedAt = now;
  epoch++;
  tracker = handTracker = handInit = null;
  if (fails > 2) return postMessage({ error: String(e) });
  for (const t of old) try { t?.close(); } catch {}
  try {
    await createTracker();
    postMessage({ delegate });
  } catch (err) { postMessage({ error: String(err) }); }
}

function stop() {
  if (phase !== 'off') postMessage({ out: neutral(performance.now()), time: 0 });
  phase = 'off';
  motion = new Motion();
  hands = new Hands();
  count = 0;
  lastSent = 0;
  clearInterval(loop);
  loop = null;
}

function begin(kind, options) {
  stop();
  motion.options = settings(options || {});
  phase = kind;
  start = performance.now();
  lastUI = 0;
  ended = 0;
  if (kind === 'camera') motion.calibrate();
  pace(options);
}

// Same output rules as Face Link's bridge: stream while tracking (or briefly after losing the face),
// then one neutral frame, then silence.
function tick() {
  const now = performance.now(),
    s = (now - start) / 1000;
  if (phase === 'demo') {
    if (s >= 6) {
      stop();
      postMessage({ demoEnd: true });
      return;
    }
    const bell = (t, w) => Math.exp(-(((s - t) / w) ** 2));
    motion.input(
      {
        pitch: 0.11 * Math.sin(s * 3),
        roll: 0.12 * Math.sin(s * 2),
        yaw: 0.43 * Math.sin(s * 1.5),
        moveX: -8 * Math.sin(s * 2),
        EyeLookOutLeft: bell(0.65, 0.29), EyeLookInRight: bell(0.65, 0.29),
        EyeLookInLeft: bell(1.46, 0.29), EyeLookOutRight: bell(1.46, 0.29),
        EyeLookUpLeft: bell(2.38, 0.26), EyeLookUpRight: bell(2.38, 0.26),
        EyeLookDownLeft: bell(3.54, 0.22), EyeLookDownRight: bell(3.54, 0.22),
        JawOpen: 0.46 * bell(4, 0.4),
        MouthSmileLeft: bell(2, 0.5),
        MouthSmileRight: bell(2, 0.5),
        EyeBlinkLeft: bell(3, 0.09),
        EyeBlinkRight: bell(3, 0.09),
        BrowInnerUp: bell(5, 0.32),
      },
      now,
    );
  }
  if (phase === 'demo' && motion.options.hands) {
    // Demo wave: left hand up beside the head, waving, then a fist.
    const wave = Math.sin(s * 6) * 0.45, fist = s > 3.6 && s < 4.6 ? 1.2 : 0;
    hands.input([syntheticHand('Left', { wrist: [0.88 + 0.03 * wave, 0.24], up: [Math.sin(wave), -Math.cos(wave), 0], curl: fist })], { x: 0.5, y: 0.35, width: 0.25 }, 4 / 3, now);
  }
  const f = withBones(motion.tick(now), now, true);
  if (f.learned) postMessage({ learned: f.learned });
  if (f.ok || now - motion.at < 1400 || now - start < 1400) {
    postMessage({ out: f, time: s });
    lastSent = now;
    count++;
    ended = 0;
  } else if (!ended) {
    postMessage({ out: neutral(now), time: s });
    ended = now;
  }
  if (now - lastUI >= 105) {
    lastUI = now;
    const b = f.blends;
    postMessage({
      ui: {
        state: phase,
        cal: f.calibrating,
        learning: f.learning,
        autoPose: f.auto,
        autoWeight: f.autoWeight,
        scores: f.scores,
        wait: f.wait,
        ok: f.ok,
        frames: count,
        tx: !!lastSent && now - lastSent < 200,
        gazeX: Math.max(b.EyeLookOutLeft, b.EyeLookInRight, b.EyeLookInLeft, b.EyeLookOutRight),
        gazeY: Math.max(b.EyeLookUpLeft, b.EyeLookUpRight, b.EyeLookDownLeft, b.EyeLookDownRight),
        mouth: b.JawOpen,
        brow: Math.max(b.BrowInnerUp, b.BrowOuterUpLeft, b.BrowOuterUpRight),
        browDown: Math.max(b.BrowDownLeft, b.BrowDownRight),
        wide: Math.max(b.EyeWideLeft, b.EyeWideRight),
        squint: Math.max(b.EyeSquintLeft, b.EyeSquintRight, b.CheekSquintLeft, b.CheekSquintRight),
        sneer: Math.max(b.NoseSneerLeft, b.NoseSneerRight, b.MouthFrownLeft, b.MouthFrownRight),
        lips: Math.max(b.MouthPucker, b.MouthPressLeft, b.MouthPressRight, b.MouthShrugUpper, b.MouthRollLower),
        smile: Math.max(b.MouthSmileLeft, b.MouthSmileRight),
        blink: Math.max(b.EyeBlinkLeft, b.EyeBlinkRight),
        hands: motion.options.hands ? hands.count / 2 : 0,
        voice: f.voice,
        mic: f.mic,
      },
    });
  }
}

function detect(image) {
  const t0 = performance.now();
  try {
    previous = Math.max(previous + 1, performance.now());
    const aspect = (image.displayWidth || image.width) / (image.displayHeight || image.height);
    const r = tracker.detectForVideo(image, previous),
      mat = r.facialTransformationMatrixes?.[0]?.data;
    if (mat && r.faceBlendshapes?.length) {
      // Euler angles in YXZ order; only scalar weights, head angles and place, and hand points leave this function.
      const frame = {
        pitch: Math.asin(-Math.min(1, Math.max(-1, mat[9]))),
        yaw: Math.atan2(mat[8], mat[10]),
        roll: Math.atan2(mat[1], mat[5]),
        moveX: mat[12],
        moveZ: mat[14],
      };
      for (const { categoryName: k, score } of r.faceBlendshapes[0].categories)
        if (k !== '_neutral') frame[k[0].toUpperCase() + k.slice(1)] = score;
      out.postMessage({ frame });
      const fl = r.faceLandmarks?.[0];
      if (fl?.[234] && fl[454]) face = { x: (fl[234].x + fl[454].x) / 2, y: (fl[234].y + fl[454].y) / 2, width: Math.hypot((fl[454].x - fl[234].x) * aspect, fl[454].y - fl[234].y) };
    }
    if (withHands) ensureHands();
    if (withHands && handTracker) {
      const hr = handTracker.detectForVideo(image, previous);
      // MediaPipe labels hands as if the picture were mirrored; ours is the raw camera, so swap.
      const list = (hr.landmarks || []).map((lm, i) => ({ side: hr.handedness?.[i]?.[0]?.categoryName === 'Left' ? 'Right' : 'Left', image: lm, world: hr.worldLandmarks[i] }));
      if (list.length === 2 && list[0].side === list[1].side) {
        // Both got the same label: the one further right in the picture is the user's left hand.
        list.sort((a, b) => b.image[0].x - a.image[0].x);
        list[0].side = 'Left'; list[1].side = 'Right';
      }
      out.postMessage({ hands: list, face, aspect });
    }
    return performance.now() - t0;
  } catch (e) {
    recover(e);
    return 0;
  }
}
/** How bright the picture is, 0 to 255. */
function look(image) {
  try {
    const eye = new OffscreenCanvas(16, 12).getContext('2d', { willReadFrequently: true });
    eye.drawImage(image, 0, 0, 16, 12);
    return eye.getImageData(0, 0, 16, 12).data.reduce((sum, x, i) => sum + (i % 4 === 1 ? x / 192 : 0), 0); // green
  } catch {} // a failed look must not stop the camera
}
/** The camera's frames come straight from the browser, always the freshest one, until the page stops the camera. */
async function read(frames) {
  try {
    for (;;) {
      const { done, value } = await frames.read();
      if (done) return;
      const ms = tracker ? detect(value) : 0; // without one: it is being built anew
      postMessage({ done: true, ms, at: value.timestamp / 1000, light: looking ? look(value) : undefined });
      looking = false;
      value.close();
    }
  } catch (e) { postMessage({ lost: e.message }); }
}

async function detector({ data: m }) {
  if (m.options) withHands = m.options.hands;
  if (m.t === 'look') looking = true;
  if (m.t === 'camera') read(m.camera.getReader());
  if (m.t === 'init') try {
    out = m.port;
    await createTracker();
    postMessage({ ready: true, poses: buttons, delegate });
  } catch (e) {
    postMessage({ error: String(e) });
  }
}
function detected({ data: d }) {
  if (d.frame) motion.input(d.frame, performance.now());
  else hands.input(d.hands, d.face, d.aspect, performance.now());
}
function mover({ data: m }) {
  try {
    if (m.t === 'detector') { m.port.onmessage = detected; return; }
    if (m.t === 'start') return begin('camera', m.options);
    if (m.t === 'demo') return begin('demo', m.options);
    if (m.t === 'stop') return stop();
    // Microphone levels come straight from the audio thread, so they keep flowing while the window is hidden.
    if (m.t === 'voice') { motion.forgetVoice(); m.port.onmessage = (e) => motion.voice(e.data, performance.now()); return; }
    if (m.t === 'settings') { motion.options = settings(m.options || {}); pace(m.options); }
    if (phase !== 'camera') return;
    if (m.t === 'calibrate') motion.calibrate();
    if (m.t === 'learn') motion.learn(performance.now());
    if (m.t === 'pose') motion.pose = buttons.includes(m.name) ? m.name : '';
  } catch (e) {
    postMessage({ error: String(e) });
  }
}
self.onmessage = self.name === 'detector' ? detector : mover;

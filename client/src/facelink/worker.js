// Face tracking worker (Face Link): MediaPipe Face Landmarker + the Face Link motion pipeline.
// It lives off the main thread on purpose: worker timers are not throttled when the window is
// hidden or minimised to the tray, so tracking keeps running. Built as a classic script by
// scripts/facelink-assets.mjs because MediaPipe loads its WASM loader with importScripts().
import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { Motion, settings, poses } from './motion.js';

let tracker = null,
  delegate = '',
  previous = 0;
let phase = 'off', // 'off' | 'camera' | 'demo'
  motion = new Motion(),
  start = 0,
  lastUI = 0,
  lastSent = 0,
  count = 0,
  ended = 0,
  loop = null;

const neutral = (now) => {
  const z = new Motion();
  z.options = motion.options;
  return z.tick(now);
};

function stop() {
  if (phase !== 'off') postMessage({ out: neutral(performance.now()), time: 0 });
  phase = 'off';
  motion = new Motion();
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
  loop = setInterval(tick, 20);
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
  const f = motion.tick(now);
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
      },
    });
  }
}

function detect(image) {
  const t0 = performance.now();
  try {
    previous = Math.max(previous + 1, performance.now());
    const r = tracker.detectForVideo(image, previous),
      mat = r.facialTransformationMatrixes?.[0]?.data;
    if (mat && r.faceBlendshapes?.length) {
      // Euler angles in YXZ order; only scalar weights and head angles leave this function.
      const frame = {
        pitch: Math.asin(-Math.min(1, Math.max(-1, mat[9]))),
        yaw: Math.atan2(mat[8], mat[10]),
        roll: Math.atan2(mat[1], mat[5]),
      };
      for (const { categoryName: k, score } of r.faceBlendshapes[0].categories)
        if (k !== '_neutral') frame[k[0].toUpperCase() + k.slice(1)] = score;
      if (phase === 'camera') motion.input(frame, performance.now());
    }
    postMessage({ done: true, found: !!mat, ms: performance.now() - t0 });
  } catch (e) {
    postMessage({ error: String(e) });
  } finally {
    image.close();
  }
}

self.onmessage = async ({ data: m }) => {
  try {
    if (m.t === 'init') {
      if (!tracker) {
        const base = location.origin + '/facelink', files = await FilesetResolver.forVisionTasks(base);
        // GPU (WebGL2 in the worker) is several times faster per face; CPU stays as the fallback.
        const make = (d) => FaceLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: base + '/face_landmarker.task', delegate: d },
          runningMode: 'VIDEO',
          numFaces: 1,
          minFaceDetectionConfidence: 0.55,
          minTrackingConfidence: 0.5,
          outputFaceBlendshapes: true,
          outputFacialTransformationMatrixes: true,
        });
        try { tracker = await make('GPU'); delegate = 'GPU'; } catch { tracker = await make('CPU'); delegate = 'CPU'; }
      }
      postMessage({ ready: true, poses, delegate });
      return;
    }
    if (m.t === 'image') return tracker ? detect(m.image) : m.image.close();
    if (m.t === 'start') return begin('camera', m.options);
    if (m.t === 'demo') return begin('demo', m.options);
    if (m.t === 'stop') return stop();
    if (m.t === 'settings') motion.options = settings(m.options || {});
    if (phase !== 'camera') return;
    if (m.t === 'calibrate') motion.calibrate();
    if (m.t === 'learn') motion.learn(performance.now());
    if (m.t === 'pose') motion.pose = poses.includes(m.name) ? m.name : '';
  } catch (e) {
    postMessage({ error: String(e) });
  }
};

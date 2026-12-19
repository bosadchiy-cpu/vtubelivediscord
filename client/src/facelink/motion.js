export const channels =
  'BrowDownLeft BrowDownRight BrowInnerUp BrowOuterUpLeft BrowOuterUpRight CheekPuff CheekSquintLeft CheekSquintRight EyeBlinkLeft EyeBlinkRight EyeLookDownLeft EyeLookDownRight EyeLookInLeft EyeLookInRight EyeLookOutLeft EyeLookOutRight EyeLookUpLeft EyeLookUpRight EyeSquintLeft EyeSquintRight EyeWideLeft EyeWideRight JawForward JawLeft JawOpen JawRight MouthClose MouthDimpleLeft MouthDimpleRight MouthFrownLeft MouthFrownRight MouthFunnel MouthLeft MouthLowerDownLeft MouthLowerDownRight MouthPressLeft MouthPressRight MouthPucker MouthRight MouthRollLower MouthRollUpper MouthShrugLower MouthShrugUpper MouthSmileLeft MouthSmileRight MouthStretchLeft MouthStretchRight MouthUpperUpLeft MouthUpperUpRight NoseSneerLeft NoseSneerRight TongueOut'.split(
    ' ',
  );
export const poses =
  'SoftSmile Smirk Curious Skeptical Pout Shy Sleepy Peaceful Panic Laugh WinkLeft WinkRight Extra JoyFull AngryFull SurprisedFull FunFull SorrowFull'.split(
    ' ',
  );
const axes = ['pitch', 'yaw', 'roll'];
const keys = [...axes, ...channels],
  clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const scale = (v, a, b) => clamp((v - a) / (b - a));
// How far a clear, natural movement moves a MediaPipe score above the calibrated neutral. Webcam
// scores are much weaker than an iPhone's ARKit ones (wide eyes, cheeks and nose rarely pass 0.1-0.3),
// so each channel is stretched over its own range: at 100% gain this movement reaches the full shape.
// «Мой диапазон» replaces these with the ranges measured on the user's own face.
export const PEAK = {
  BrowInnerUp: 0.3, BrowOuterUp: 0.2, BrowDown: 0.2, EyeWide: 0.12, EyeSquint: 0.25, CheekSquint: 0.1, CheekPuff: 0.15,
  NoseSneer: 0.12, MouthSmile: 0.45, MouthFrown: 0.15, MouthPucker: 0.4, MouthPress: 0.25, MouthRoll: 0.25, MouthShrug: 0.25,
  MouthStretch: 0.2, MouthDimple: 0.12, MouthLeft: 0.2, MouthRight: 0.2, JawForward: 0.12, JawLeft: 0.12, JawRight: 0.12,
};
const basePeak = (k) => PEAK[k] ?? PEAK[k.replace(/(Left|Right|Upper|Lower)$/, '')];
export const ranged = channels.filter((k) => basePeak(k));
// Soft-emotion score (on the stretched 0..1 signals) at which an emotion starts to show and is fully on.
const AUTO = { JoyFull: [0.3, 0.65], AngryFull: [0.3, 0.65], SorrowFull: [0.25, 0.55], SurprisedFull: [0.3, 0.6], Smirk: [0.3, 0.6], Skeptical: [0.3, 0.6], Pout: [0.45, 0.8] };
export const defaults = {
  smooth: 65,
  brows: 100,
  expr: 100,
  auto: 60,
  autoSens: 100,
  jaw: 10,
  head: 80,
  eyes: 60,
  invertX: false,
  invertY: false,
  invertZ: false,
  arms: true,
  reverseArms: false,
  range: null, // { channel: peak } measured by «Мой диапазон»
};
export function settings(data = {}) {
  const out = { ...defaults };
  for (const [k, d] of Object.entries(defaults)) {
    if (typeof d === 'boolean') out[k] = typeof data[k] === 'boolean' ? data[k] : d;
    else if (Number.isFinite(data[k])) out[k] = clamp(data[k], 0, k === 'jaw' ? 35 : /^(brows|expr|autoSens)$/.test(k) ? 200 : 100);
  }
  out.range = null;
  if (data.range && typeof data.range === 'object')
    for (const k of ranged) if (Number.isFinite(data.range[k])) (out.range ??= {})[k] = clamp(data.range[k], basePeak(k) * 0.3, 1);
  return out;
}
export function normalize(frame) {
  if (!frame || !axes.every((k) => Number.isFinite(frame[k])) || !Number.isFinite(frame.JawOpen)) return null;
  const out = {};
  for (const k of keys)
    out[k] = Number.isFinite(frame[k])
      ? axes.includes(k)
        ? clamp(frame[k], -Math.PI, Math.PI)
        : clamp(frame[k])
      : 0;
  return out;
}
export class Motion {
  constructor() {
    this.options = { ...defaults };
    this.at = -Infinity;
    this.last = null;
    this.raw = {};
    this.zero = {};
    this.noise = {};
    this.frames = null;
    this.learning = null;
    this.state = {};
    this.pose = '';
    this.bad = false;
  }
  calibrate() {
    this.frames = [];
    this.bad = false;
    this.pose = '';
    this.zero = {};
    this.noise = {};
    this.at = -Infinity;
  }
  /** Starts measuring this face's range: for 8 s the strongest movement of every channel is kept. */
  learn(now) {
    this.learning = { at: now, max: {} };
  }
  input(frame, now) {
    const cur = normalize(frame);
    if (!cur) return false;
    this.at = now;
    this.raw = cur;
    if (this.frames) {
      if (cur.JawOpen > 0.29 || Math.max(cur.EyeBlinkLeft, cur.EyeBlinkRight) > 0.55) {
        this.bad = true;
        return true;
      }
      this.bad = false;
      if (!this.frames.length) this.start = now;
      if (this.frames.length < 100) this.frames.push(cur);
      if (this.frames.length >= 10 && now - this.start >= 1600) {
        for (const k of keys) {
          const x = this.frames.map((f) => f[k]).sort((a, b) => a - b);
          this.zero[k] = x[x.length >> 1];
          this.noise[k] = x[Math.floor(x.length * 0.9)] - x[Math.floor(x.length * 0.1)];
        }
        this.frames = null;
      }
    }
    return true;
  }
  tick(now) {
    const dt = clamp((now - (this.last ?? now - 16)) / 1000, 0.001, 0.08);
    this.last = now;
    const cfg = this.options,
      ok = now - this.at < 320 && !this.frames,
      v = {},
      result = {};
    if (this.frames && now - this.at > 500) this.frames.length = 0;
    for (const k of keys) {
      const z = this.zero[k] ?? 0,
        x = (this.raw[k] ?? 0) - z;
      v[k] = !ok
        ? 0
        : axes.includes(k)
          ? clamp(Math.atan2(Math.sin(x), Math.cos(x)), -0.92, 0.92)
          : clamp(x / Math.max(0.45, 1 - z));
    }
    const gain = cfg.smooth / 100;
    // Stretch each expressive channel over its range. Below the dead zone (camera noise measured at
    // calibration) nothing moves. n = recognition signal (no user gain), out = what the avatar gets.
    const n = {}, stretched = {};
    for (const k of ranged) {
      const peak = cfg.range?.[k] ?? basePeak(k);
      const dead = Math.min(peak * 0.4, Math.max(peak * 0.1, 1.5 * (this.noise[k] || 0)));
      const g = (k.startsWith('Brow') ? cfg.brows : cfg.expr) / 100;
      n[k] = scale(v[k], dead, peak);
      stretched[k] = g > 0 ? scale(v[k], dead, dead + (peak - dead) / g) : 0;
    }
    const filter = (k, target, tau) => {
      const prev = this.state[k] || 0;
      const val = prev + (target - prev) * -Math.expm1(-dt / tau);
      return (this.state[k] = Math.abs(val) < 0.00015 ? 0 : val);
    };
    // Soft emotions: combinations of tracked signals blend in our emotion poses (cfg.auto = strength,
    // 0 = off). Each has its own on/full thresholds and a slower release, so it neither flickers nor
    // sticks. A manual pose always wins. Wide eyes alone never mean surprise: it needs an open mouth.
    const auto = {};
    if (ok && cfg.auto && !this.pose) {
      const avg = (a, b) => (n[a] + n[b]) / 2, jawN = scale(v.JawOpen, 0.05, 0.5), sens = cfg.autoSens / 100;
      const smile = avg('MouthSmileLeft', 'MouthSmileRight'), cheek = avg('CheekSquintLeft', 'CheekSquintRight'),
        squint = avg('EyeSquintLeft', 'EyeSquintRight'), wide = avg('EyeWideLeft', 'EyeWideRight'),
        browDown = avg('BrowDownLeft', 'BrowDownRight'), browUp = (v.BrowInnerUp + avg('BrowOuterUpLeft', 'BrowOuterUpRight')) / 2,
        sneer = avg('NoseSneerLeft', 'NoseSneerRight'), frown = avg('MouthFrownLeft', 'MouthFrownRight'),
        smileGap = Math.abs(n.MouthSmileLeft - n.MouthSmileRight);
      for (const [name, score] of Object.entries({
        JoyFull: (smile * 0.6 + cheek * 0.25 + squint * 0.15) * (1 - smileGap),
        AngryFull: (browDown * 0.6 + sneer * 0.4) * (1 - smile) * (1 - wide),
        // Sorrow needs the mouth corners down, so raised brows of surprise never read as sadness.
        SorrowFull: (n.BrowInnerUp * 0.5 + frown * 0.5) * scale(frown, 0.1, 0.35) * (1 - browDown) * (1 - smile) * (1 - wide) * (1 - jawN),
        SurprisedFull: v.JawOpen > 0.2 ? (browUp * 0.4 + wide * 0.3 + jawN * 0.3) * (1 - smile) : 0,
        Smirk: smileGap * scale(Math.max(n.MouthSmileLeft, n.MouthSmileRight), 0.2, 0.5) * (1 - jawN),
        Skeptical: Math.abs(n.BrowOuterUpLeft - n.BrowOuterUpRight) * (1 - browDown),
        Pout: (n.MouthPucker * 0.6 + avg('MouthShrugUpper', 'MouthShrugLower') * 0.4) * (1 - jawN) * (1 - smile),
      })) auto[name] = scale(score * sens, ...AUTO[name]);
    }
    const cap = 0.8 * cfg.auto / 100; // one face, not a stack of emotions
    let manualSum = 0, softSum = 0;
    const soft = {};
    for (const k of poses) {
      const target = (auto[k] || 0) * cap, prev = this.state['auto' + k] || 0;
      soft[k] = filter('auto' + k, target, target > prev ? 0.18 : 0.4); // quick in, slow out
      softSum += soft[k];
    }
    // The cap holds after smoothing too, also while one emotion fades out and the next comes in.
    const fit = softSum > cap && softSum > 0 ? cap / softSum : 1;
    for (const k of poses) {
      const manual = filter(k, this.pose === k && ok ? 1 : 0, 0.14 + 0.05 * gain);
      result[k] = clamp(manual + soft[k] * fit);
      manualSum += manual;
    }
    // A manual pose replaces the face. A soft emotion only tones down the expressive shapes it also
    // drives: blinking, gaze, jaw and speech stay at full strength.
    const free = clamp(1 - manualSum), freeExpr = free * clamp(1 - softSum * fit * 0.5);
    const jaw = scale(v.JawOpen, cfg.jaw / 100, 0.58);
    // A webcam estimates both irises noisily. Use one calibrated signed signal
    // per axis so opposing shapes cannot pull the eyes apart. Hold during blinks.
    const delta = (k) => (this.raw[k] ?? 0) - (this.zero[k] ?? 0);
    const gazeAxis = (key, difference) => {
      if (!ok || !cfg.eyes) return filter(key, 0, 0.12);
      if (Math.max(v.EyeBlinkLeft, v.EyeBlinkRight) > 0.42) return this.state[key] || 0;
      const target = Math.sign(difference) * scale(Math.abs(difference), 0.045, 0.56) * cfg.eyes / 100;
      return filter(key, target, 0.046 + 0.082 * gain);
    };
    const x = gazeAxis('gazeX', (delta('EyeLookOutLeft') + delta('EyeLookInRight') -
      delta('EyeLookInLeft') - delta('EyeLookOutRight')) / 2);
    const y = gazeAxis('gazeY', (delta('EyeLookUpLeft') + delta('EyeLookUpRight') -
      delta('EyeLookDownLeft') - delta('EyeLookDownRight')) / 2);
    const gaze = {
      EyeLookOutLeft: x, EyeLookInRight: x, EyeLookInLeft: -x, EyeLookOutRight: -x,
      EyeLookUpLeft: y, EyeLookUpRight: y, EyeLookDownLeft: -y, EyeLookDownRight: -y,
    };
    for (const k of channels) {
      let u = k in stretched ? stretched[k] : scale(v[k], 0.045, 0.92),
        tau = 0.042 + 0.093 * gain;
      if (k.startsWith('Brow')) tau = 0.08 + 0.21 * gain;
      if (k.startsWith('EyeBlink')) {
        u = scale(v[k], 0.12, 0.7);
        tau = 0.015 + 0.02 * gain;
      }
      if (k.startsWith('EyeLook')) {
        result[k] = free * Math.max(0, gaze[k]);
        continue;
      }
      if (/^(EyeSquint|EyeWide|CheekSquint)/.test(k))
        u *= 1 - scale(v[k.endsWith('Left') ? 'EyeBlinkLeft' : 'EyeBlinkRight'], 0.18, 0.64);
      if (k === 'JawOpen') {
        u = jaw;
        tau = 0.026 + 0.042 * gain;
      }
      if (k === 'MouthClose') {
        u = Math.min(jaw, scale(v.MouthClose, 0.05, 0.7));
        tau = 0.026 + 0.042 * gain;
      }
      // Only open-mouth shapes wait for the jaw; press, roll and shrug happen with the mouth closed.
      if (/^Mouth(UpperUp|LowerDown|Funnel)/.test(k)) u *= scale(jaw, 0, 0.26);
      // MediaPipe Tasks does not measure TongueOut.
      const live = /^(EyeBlink|JawOpen|MouthClose|Mouth(UpperUp|LowerDown|Funnel))/.test(k);
      result[k] = (live ? free : freeExpr) * filter(k, u, ok ? tau : 0.12);
    }
    let learned = null, learning = 0;
    if (this.learning) {
      const L = this.learning;
      if (ok) for (const k of ranged) L.max[k] = Math.max(L.max[k] || 0, filter('lv' + k, v[k], 0.1));
      learning = clamp((now - L.at) / 8000);
      if (learning >= 1) {
        // Keep only channels the user really moved; the rest stay on the defaults.
        learned = {};
        for (const k of ranged) {
          const m = L.max[k] || 0;
          if (m >= Math.max(basePeak(k) * 0.35, 3 * (this.noise[k] || 0))) learned[k] = Math.min(1, m * 0.75);
        }
        this.learning = null;
      }
    }
    const angles = axes.map((k, i) =>
      filter(
        k,
        ((v[k] * cfg.head) / 100) * ([cfg.invertY, cfg.invertX, cfg.invertZ][i] ? -1 : 1),
        0.033 + 0.112 * gain,
      ),
    );
    return {
      angles,
      blends: result,
      arms: cfg.arms,
      reverseArms: cfg.reverseArms,
      ok,
      calibrating: !!this.frames,
      learning,
      learned,
      auto: Object.keys(auto).reduce((a, b) => ((result[b] || 0) > (result[a] || 0) ? b : a), ''),
      wait: this.bad,
    };
  }
}

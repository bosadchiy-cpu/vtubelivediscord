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
// Soft-emotion score at which an emotion starts to show, and at which it is fully on.
const AUTO = { JoyFull: [0.45, 0.85], AngryFull: [0.3, 0.7], SorrowFull: [0.3, 0.65], SurprisedFull: [0.35, 0.7], Smirk: [0.25, 0.55], Skeptical: [0.3, 0.6], Pout: [0.35, 0.7] };
export const defaults = {
  smooth: 65,
  brows: 100,
  expr: 100,
  auto: 60,
  jaw: 10,
  head: 80,
  eyes: 60,
  invertX: false,
  invertY: false,
  invertZ: false,
  arms: true,
  reverseArms: false,
};
export function settings(data = {}) {
  const out = { ...defaults };
  for (const [k, d] of Object.entries(defaults)) {
    if (typeof d === 'boolean') out[k] = typeof data[k] === 'boolean' ? data[k] : d;
    else if (Number.isFinite(data[k])) out[k] = clamp(data[k], 0, k === 'jaw' ? 35 : k === 'brows' || k === 'expr' ? 200 : 100);
  }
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
    this.frames = null;
    this.state = {};
    this.pose = '';
    this.bad = false;
  }
  calibrate() {
    this.frames = [];
    this.bad = false;
    this.pose = '';
    this.zero = {};
    this.at = -Infinity;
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
      const avg = (a, b) => (v[a] + v[b]) / 2;
      const smile = avg('MouthSmileLeft', 'MouthSmileRight'), cheek = avg('CheekSquintLeft', 'CheekSquintRight'),
        squint = avg('EyeSquintLeft', 'EyeSquintRight'), wide = avg('EyeWideLeft', 'EyeWideRight'),
        browDown = avg('BrowDownLeft', 'BrowDownRight'), browUp = (v.BrowInnerUp + avg('BrowOuterUpLeft', 'BrowOuterUpRight')) / 2,
        sneer = avg('NoseSneerLeft', 'NoseSneerRight'), frown = avg('MouthFrownLeft', 'MouthFrownRight');
      for (const [name, score] of Object.entries({
        JoyFull: smile * 0.6 + cheek * 0.25 + squint * 0.15,
        AngryFull: (browDown * 0.6 + sneer * 0.4) * (1 - smile),
        SorrowFull: (v.BrowInnerUp * 0.5 + frown * 0.5) * (1 - browDown) * (1 - smile),
        SurprisedFull: v.JawOpen > 0.2 ? browUp * 0.4 + wide * 0.3 + v.JawOpen * 0.3 : 0,
        Smirk: Math.abs(v.MouthSmileLeft - v.MouthSmileRight) * (1 - v.JawOpen),
        Skeptical: Math.abs(v.BrowOuterUpLeft - v.BrowOuterUpRight),
        Pout: (v.MouthPucker * 0.6 + avg('MouthShrugUpper', 'MouthShrugLower') * 0.4) * (1 - v.JawOpen),
      })) auto[name] = scale(score, ...AUTO[name]) * 0.8 * cfg.auto / 100;
      const sum = Object.values(auto).reduce((a, b) => a + b, 0);
      if (sum > 0.8) for (const k in auto) auto[k] *= 0.8 / sum; // one face, not a stack of emotions
    }
    let occupied = 0;
    for (const k of poses) {
      const manual = filter(k, this.pose === k && ok ? 1 : 0, 0.14 + 0.05 * gain);
      const target = auto[k] || 0, prev = this.state['auto' + k] || 0;
      const soft = filter('auto' + k, target, target > prev ? 0.22 : 0.45); // quick in, slow out
      result[k] = clamp(manual + soft);
      occupied += manual + soft * 0.5; // soft emotions blend with live tracking instead of replacing it
    }
    const free = clamp(1 - occupied);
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
      let u = scale(v[k], 0.045, 0.92),
        tau = 0.042 + 0.093 * gain;
      if (k.startsWith('Brow')) {
        // Gain, not a cap: MediaPipe brow scores are weak, 100% = the face's own range, up to 200%.
        u = clamp((scale(v[k], 0.105, 0.76) * cfg.brows) / 100);
        tau = 0.08 + 0.21 * gain;
      }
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
      if (k.startsWith('MouthSmile')) u = scale(v[k], 0.06, 0.82);
      if (!/^(Brow|EyeBlink|JawOpen|MouthClose)/.test(k)) u = clamp((u * cfg.expr) / 100);
      // MediaPipe Tasks does not measure TongueOut.
      result[k] = free * filter(k, u, ok ? tau : 0.12);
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
      wait: this.bad,
    };
  }
}

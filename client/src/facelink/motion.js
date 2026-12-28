export const channels =
  'BrowDownLeft BrowDownRight BrowInnerUp BrowOuterUpLeft BrowOuterUpRight CheekPuff CheekSquintLeft CheekSquintRight EyeBlinkLeft EyeBlinkRight EyeLookDownLeft EyeLookDownRight EyeLookInLeft EyeLookInRight EyeLookOutLeft EyeLookOutRight EyeLookUpLeft EyeLookUpRight EyeSquintLeft EyeSquintRight EyeWideLeft EyeWideRight JawForward JawLeft JawOpen JawRight MouthClose MouthDimpleLeft MouthDimpleRight MouthFrownLeft MouthFrownRight MouthFunnel MouthLeft MouthLowerDownLeft MouthLowerDownRight MouthPressLeft MouthPressRight MouthPucker MouthRight MouthRollLower MouthRollUpper MouthShrugLower MouthShrugUpper MouthSmileLeft MouthSmileRight MouthStretchLeft MouthStretchRight MouthUpperUpLeft MouthUpperUpRight NoseSneerLeft NoseSneerRight TongueOut'.split(
    ' ',
  );
export const poses =
  'SoftSmile Smirk Curious Skeptical Pout Shy Sleepy Peaceful Panic Laugh WinkLeft WinkRight Extra JoyFull AngryFull SurprisedFull FunFull SorrowFull'.split(
    ' ',
  );
// Buttons = the pose channels plus the yawn, which has no pose channel of its own: it is an open jaw and
// closed eyes on any model, with YawnLive adding the long mouth, chin and brows on models that have it.
export const buttons = [...poses, 'Yawn'];
const axes = ['pitch', 'yaw', 'roll'];
const place = ['moveX', 'moveZ']; // cm, where the head is: to the person's left, towards the camera
const keys = [...axes, ...place, ...channels],
  clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const scale = (v, a, b) => clamp((v - a) / (b - a));
// How far a clear, natural movement moves a MediaPipe score above the calibrated neutral. Webcam
// scores are much weaker than an iPhone's ARKit ones (wide eyes, cheeks and nose rarely pass 0.1-0.3),
// so each channel is stretched over its own range: at 100% gain this movement reaches the full shape.
// «Мой диапазон» replaces these with the ranges measured on the user's own face.
export const PEAK = {
  BrowInnerUp: 0.3, BrowOuterUp: 0.2, BrowDown: 0.2, EyeWide: 0.12, EyeSquint: 0.25, CheekSquint: 0.1, CheekPuff: 0.15,
  NoseSneer: 0.12, MouthSmile: 0.5, MouthFunnel: 0.3, MouthUpperUp: 0.3, MouthLowerDown: 0.3, MouthFrown: 0.15, MouthPucker: 0.4, MouthPress: 0.25, MouthRoll: 0.25, MouthShrug: 0.25,
  MouthStretch: 0.2, MouthDimple: 0.12, MouthLeft: 0.2, MouthRight: 0.2, JawForward: 0.12, JawLeft: 0.12, JawRight: 0.12,
};
// Lip shapes of speech: own gain («Рот»), fast response, no waiting for the jaw.
const SPEECH = /^Mouth(Funnel|Pucker|UpperUp|LowerDown|Close|Press|Roll)/;
// How long the way to a new tracker sample takes, in sample intervals: the head and the gaze must glide,
// expressions must stay as quick as they were, syllables and blinks are over within a sample or two.
const glide = (k) => (axes.includes(k) || place.includes(k) || k.startsWith('EyeLook') ? 1.25 : k === 'JawOpen' || SPEECH.test(k) ? 0.25 : 0.5);
const MUTED = -115; // dBFS; a muted or gated microphone sends zeros (-120), a quiet room after noise suppression about -98
const basePeak = (k) => PEAK[k] ?? PEAK[k.replace(/(Left|Right|Upper|Lower)$/, '')];
export const ranged = channels.filter((k) => basePeak(k));
// Extra groups of Avatar_Link_v3.vrm, sent only with the v3 profile (70 + 30 = 100 channels).
// *Live = upper face only (no mouth or teeth), *Manual = the full 2.1 expression for the buttons.
export const v3extra =
  'LidWideLeft LidWideRight IrisSmallLeft IrisSmallRight BrowInnerUpLeft BrowInnerUpRight BrowRaiseLeft BrowRaiseRight EarUpLeft EarUpRight EarBackLeft EarBackRight SmirkLiveLeft SmirkLiveRight SkepticalLiveLeft SkepticalLiveRight SoftSmileLive LaughLive CuriousLive IrritatedLive GloatingLive SuspiciousLive DisapprovalLive PoutLive JoyManual FunManual AngryManual SorrowManual SurprisedManual YawnLive'.split(' ');
const MANUAL3 = { JoyFull: 'JoyManual', FunFull: 'FunManual', AngryFull: 'AngryManual', SorrowFull: 'SorrowManual', SurprisedFull: 'SurprisedManual' };
// Which output group each recognised emotion drives. Older models get the 2.1 poses (they include the
// mouth, so laughter stays on Joy and the live mouth carries the open jaw); v3 gets upper-face layers.
const MAP_STANDARD = { soft: 'SoftSmile', joy: 'JoyFull', laugh: 'JoyFull', smirkL: 'Smirk', smirkR: 'Smirk', doubtL: 'Skeptical', doubtR: 'Skeptical',
  curious: 'Curious', surprised: 'SurprisedFull', irritated: 'AngryFull', angry: 'AngryFull', gloating: 'Smirk', sorrow: 'SorrowFull',
  suspicious: 'Skeptical', disapproval: 'Pout', pout: 'Pout' };
const MAP_V3 = { soft: 'SoftSmileLive', joy: 'JoyFull', laugh: 'LaughLive', smirkL: 'SmirkLiveLeft', smirkR: 'SmirkLiveRight', doubtL: 'SkepticalLiveLeft',
  doubtR: 'SkepticalLiveRight', curious: 'CuriousLive', surprised: 'SurprisedFull', irritated: 'IrritatedLive', angry: 'AngryFull',
  gloating: 'GloatingLive', sorrow: 'SorrowFull', suspicious: 'SuspiciousLive', disapproval: 'DisapprovalLive', pout: 'PoutLive' };
const autoTargets = (map) => [...new Set(Object.values(map))];
export const defaults = {
  mapV3: false, // Avatar_Link_v3.vrm at the receiver: extended layers, 100 channels
  smooth: 65,
  brows: 100,
  expr: 100,
  auto: 60,
  autoSens: 100,
  jaw: 5,
  mouth: 120,
  head: 80,
  eyes: 60,
  invertX: false,
  invertY: false,
  invertZ: false,
  arms: true,
  reverseArms: false,
  hands: false, // webcam hand and finger tracking
  body: true, // the torso follows the head
  voice: false, // loud speech from the microphone opens the mouth too, on top of the camera
  range: null, // { channel: peak } measured by «Мой диапазон»
  mouths: null, // { pose: how far it opens the mouth by itself, as a share of a full JawOpen } measured on the model in the preview
};
export function settings(data = {}) {
  const out = { ...defaults };
  for (const [k, d] of Object.entries(defaults)) {
    if (typeof d === 'boolean') out[k] = typeof data[k] === 'boolean' ? data[k] : d;
    else if (Number.isFinite(data[k])) out[k] = clamp(data[k], 0, k === 'jaw' ? 35 : /^(brows|expr|autoSens|mouth)$/.test(k) ? 200 : 100);
  }
  out.range = null;
  if (data.range && typeof data.range === 'object')
    for (const k of ranged) if (Number.isFinite(data.range[k])) (out.range ??= {})[k] = clamp(data.range[k], basePeak(k) * 0.3, 1);
  if (data.mouths && typeof data.mouths === 'object')
    for (const k of [...poses, ...v3extra]) if (Number.isFinite(data.mouths[k])) (out.mouths ??= {})[k] = clamp(data.mouths[k]);
  return out;
}
export function normalize(frame) {
  if (!frame || !axes.every((k) => Number.isFinite(frame[k])) || !Number.isFinite(frame.JawOpen)) return null;
  const out = {};
  for (const k of keys)
    out[k] = Number.isFinite(frame[k])
      ? axes.includes(k)
        ? clamp(frame[k], -Math.PI, Math.PI)
        : place.includes(k)
          ? clamp(frame[k], -500, 500)
          : clamp(frame[k])
      : 0;
  return out;
}
export class Motion {
  constructor() {
    this.options = { ...defaults };
    this.at = -Infinity;
    this.last = null;
    this.raw = {}; // the last tracker sample
    this.from = {}; // what the tick before it showed
    this.step = 33; // usual time between samples, ms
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
  /** Microphone level (dBFS of one ~20 ms block). Tracks the room noise (follows quiet moments in
   *  ~0.3 s, creeps up 1.5 dB/s so speech never becomes "noise") and the speaking level (rises in ~0.4 s,
   *  sinks 0.7 dB/s, but 3 dB/s while above the usual one so a shout is soon forgotten), so any mic gain works
   *  without calibration. Digital silence (muted, noise gate) says nothing about the speaking level. */
  voice(db, now) {
    if (!Number.isFinite(db)) return;
    const dt = clamp((now - (this.vAt ?? now)) / 1000, 0, 0.5), silent = db < MUTED;
    this.vDb = db;
    this.vAt = now;
    if (!silent) this.vHeard = now;
    else if (this.vHeard === undefined) return;
    const f = this.vFloor ?? Math.min(db, -60); // the first block may already be speech
    this.vFloor = clamp(db < f ? f + (db - f) * -Math.expm1(-dt / 0.3) : f + Math.min(db - f, 1.5 * dt), -95, -40);
    const p = Math.max(this.vPeak ?? this.vFloor + 25, this.vFloor + 20), usual = this.vUsual ?? p, sink = silent ? 0 : p > usual + 4 ? 3 : 0.7;
    this.vPeak = db > p ? p + (db - p) * -Math.expm1(-dt / 0.4) : Math.max(p - sink * dt, this.vFloor + 20);
    if (db > p - 12) { // usual: the average over the last 10 s of speech; quieter sounds are keys or breath
      this.vTalk = Math.min(10, (this.vTalk ?? 0.02) + dt);
      this.vUsual = usual + ((Math.max(db, this.vPeak) - usual) * dt) / this.vTalk;
    }
  }
  /** Another microphone has another level: without this the mouth stays shut for up to 20 s. */
  forgetVoice() {
    this.vHeard = this.vFloor = this.vPeak = this.vUsual = this.vTalk = undefined;
  }
  /** Starts measuring this face's range: for 8 s the strongest movement of every channel is kept. */
  learn(now) {
    this.learning = { at: now, max: {} };
  }
  input(frame, now) {
    const cur = normalize(frame);
    if (!cur) return false;
    const gap = Math.min(now - this.at, 500), since = Math.min(this.last ?? now, now), from = {};
    if (now - this.at > 5000) { // new here, or away for longer: perhaps in another seat now
      this.seats = [];
      this.home = null;
      this.seatAt = -Infinity;
      for (const k of place) this.zero[k] = cur[k];
    }
    // The gaze of closing lids is garbage: keep the last good one.
    this.shut = ['EyeBlinkLeft', 'EyeBlinkRight'].some((k) => cur[k] - (this.zero[k] ?? 0) > 0.42 * Math.max(0.45, 1 - (this.zero[k] ?? 0)));
    if (this.shut && !this.frames)
      for (const k of channels) if (k.startsWith('EyeLook')) cur[k] = this.raw[k] ?? cur[k];
    for (const k of keys) from[k] = gap < 500 ? this.shown(k, since) : cur[k]; // a face that was lost starts afresh
    if (gap < 500) this.step += (Math.min(gap, 150) - this.step) * 0.2;
    this.from = from;
    this.since = since;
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
        // A jaw that moved this much was talking: its median is a half-open mouth and its spread is no noise.
        if (this.noise.JawOpen > 0.05) {
          this.zero.JawOpen = this.frames.map((f) => f.JawOpen).sort((a, b) => a - b)[Math.floor(this.frames.length * 0.1)];
          this.noise.JawOpen = 0.02;
        }
        this.jawCal = this.jawLow = this.zero.JawOpen;
        this.seats = Array(120).fill((this.seat = this.home = { moveX: this.zero.moveX, moveZ: this.zero.moveZ }));
        this.frames = null;
      }
    } else if (this.jawCal > 0.1) {
      // The mouth was ajar during calibration (a closed one stays below .1): the neutral follows the jaw down
      // and creeps back up, so a face that rests this high and only looked down does not keep an open mouth.
      const d = cur.JawOpen - this.jawLow;
      this.jawLow += d < 0 ? d * -Math.expm1(-gap / 400) : Math.min(d, (0.02 * gap) / 1000);
      this.zero.JawOpen = Math.min(this.jawCal, this.jawLow + 0.03);
    }
    if (!this.frames) this.settle(cur, now, gap);
    return true;
  }
  /** The neutral place of the head: the calibrated one, until the head has spent most of the last two minutes elsewhere
   *  (one place per second, the median counts), so a lean changes nothing and a new seat is taken over in about a minute.
   *  Whoever comes back to the old place after a longer lean is upright again at once. */
  settle(cur, now, gap) {
    const median = () => Object.fromEntries(place.map((k) => [k, this.seats.map((s) => s[k]).sort((a, b) => a - b)[this.seats.length >> 1]]));
    const from = (p) => Math.hypot(...place.map((k) => cur[k] - p[k]));
    if (now - this.seatAt >= 1000) {
      this.seatAt = now;
      if (this.seats.push(cur) > 120) this.seats.shift();
      if (!this.home && this.seats.length === 10) this.seats = Array(120).fill((this.home = median())); // no calibration: the first 10 s
      this.seat = median();
    }
    if (this.home && from(this.home) < from(this.zero) / 2) {
      this.seats.fill((this.seat = this.home));
      this.seatAt = now;
    }
    for (const k of place) this.zero[k] += (this.seat[k] - this.zero[k]) * -Math.expm1(-gap / (this.seat === this.home ? 300 : 1500));
  }
  /** The tracker gives 10-30 uneven samples per second and tick() runs at 30-60, so a value moves from what the
   *  last tick showed to the new sample over about the usual time between samples instead of jumping. */
  shown(k, now) {
    const x = this.raw[k] ?? 0, a = (now - this.since) / (this.step * glide(k));
    return a < 1 ? this.from[k] + (x - this.from[k]) * a : x;
  }
  tick(now) {
    const dt = clamp((now - (this.last ?? now - 16)) / 1000, 0.001, 0.08);
    this.last = now;
    const cfg = this.options,
      ok = now - this.at < 500 && !this.frames,
      v = {},
      result = {};
    if (this.frames && now - this.at > 500) this.frames.length = 0;
    for (const k of keys) {
      const z = this.zero[k] ?? 0,
        x = this.shown(k, now) - z;
      v[k] = !ok
        ? 0
        : axes.includes(k)
          ? clamp(Math.atan2(Math.sin(x), Math.cos(x)), -0.92, 0.92)
          : place.includes(k)
            ? x
            : clamp(x / Math.max(0.45, 1 - z));
    }
    const gain = cfg.smooth / 100;
    // Stretch each expressive channel over its range. Below the dead zone (camera noise measured at
    // calibration) nothing moves. n = recognition signal (no user gain), out = what the avatar gets.
    const n = {}, stretched = {};
    for (const k of ranged) {
      const peak = cfg.range?.[k] ?? basePeak(k);
      const dead = Math.min(peak * 0.4, Math.max(peak * 0.1, 1.5 * (this.noise[k] || 0)));
      const g = (k.startsWith('Brow') ? cfg.brows : SPEECH.test(k) ? cfg.mouth : cfg.expr) / 100;
      n[k] = scale(v[k], dead, peak);
      stretched[k] = g > 0 ? scale(v[k], dead, dead + (peak - dead) / g) : 0;
    }
    const filter = (k, target, tau) => {
      const prev = this.state[k] || 0;
      const val = prev + (target - prev) * -Math.expm1(-dt / tau);
      return (this.state[k] = Math.abs(val) < 0.00015 ? 0 : val);
    };
    // Expression map: combinations of the stretched signals (n, 0..1) are recognised as emotions,
    // then sent to the groups of the chosen model profile. cfg.autoSens moves the thresholds,
    // cfg.auto caps the total (0 = off). A manual pose always wins. slow = seconds its evidence gathers: brows are quick
    // to tell, but syllables bend the mouth into smiles and pouts for a moment, above all wide open ones.
    const v3 = cfg.mapV3, MAP = v3 ? MAP_V3 : MAP_STANDARD;
    const avg = (a, b) => (n[a] + n[b]) / 2, jawN = scale(v.JawOpen, 0.05, 0.5);
    const blinkMax = Math.max(scale(v.EyeBlinkLeft, 0.12, 0.6), scale(v.EyeBlinkRight, 0.12, 0.6));
    const emo = {}, slow = {};
    let yawnScore = 0;
    if (ok && cfg.auto && !this.pose) {
      const sens = cfg.autoSens / 100, on = (x, a, b) => scale(x * sens, a, b);
      const smile = avg('MouthSmileLeft', 'MouthSmileRight'), cheek = avg('CheekSquintLeft', 'CheekSquintRight'),
        squint = avg('EyeSquintLeft', 'EyeSquintRight'), wide = avg('EyeWideLeft', 'EyeWideRight'),
        browDown = avg('BrowDownLeft', 'BrowDownRight'), browUp = (n.BrowInnerUp + avg('BrowOuterUpLeft', 'BrowOuterUpRight')) / 2,
        // MediaPipe hardly ever sees a wrinkled nose, but the upper lip goes up with it.
        lipUp = scale(avg('MouthUpperUpLeft', 'MouthUpperUpRight'), 0.1, 0.4), lift = filter('lift', lipUp, lipUp > (this.state.lift || 0) ? 0.15 : 0.5), sneer = Math.max(avg('NoseSneerLeft', 'NoseSneerRight'), lift), frown = avg('MouthFrownLeft', 'MouthFrownRight'),
        press = Math.max(avg('MouthPressLeft', 'MouthPressRight'), avg('MouthRollUpper', 'MouthRollLower')),
        smileGap = n.MouthSmileLeft - n.MouthSmileRight, browGap = n.BrowOuterUpLeft - n.BrowOuterUpRight;
      yawnScore = on(v.JawOpen, 0.3, 0.55) * (1 - smile) * (1 - wide) * scale(Math.max(blinkMax, squint), 0.15, 0.45);
      // Smile ladder: one intensity shared by light smile, joy and laughter (no stacking).
      const sym = 1 - scale(Math.abs(smileGap), 0.15, 0.45);
      // Bared teeth under brows well below their calm place are pain or disgust.
      const joyLevel = on(smile * 0.6 + cheek * 0.25 + squint * 0.15, 0.3, 0.65) * (1 - scale(browDown, 0.6, 1));
      this.laughing = filter('laugh', jawN, 0.4) > (this.laughing ? 0.2 : 0.4); // syllables must not switch between joy and laughter
      // A big smile squints the eyes and MediaPipe then also reports lowered brows: that is not a frown.
      // What lasts: lowered brows over tightly squinted eyes turn into tears, unless the upper lip or the nose goes up.
      const lasting = (k, x, tau) => Math.min(x, filter(k, x, tau)), serious = 1 - Math.max(smile, filter('smiled', smile, 4));
      const lowered = on(browDown, 0.25, 0.6) * (1 - browUp) * (1 - 0.8 * joyLevel), sneerShare = scale(sneer, 0.2, 0.35);
      const tears = lasting('tears', lowered * scale(squint, 0.3, 0.65) * (1 - sneer) * serious, 1), frownLevel = lowered * (1 - 0.9 * tears);
      // Inner brows that stay raised over eyes that did not open wider are worry; a raise in passing is only talk.
      const opened = Math.max(wide, scale(['EyeSquintLeft', 'EyeSquintRight'].reduce((a, k) => a + (this.zero[k] ?? 0) - this.shown(k, now), 0), 0.4, 0.8));
      const worry = lasting('worry', on(n.BrowInnerUp, 0.5, 0.9) * serious * (1 - opened) * (1 - browDown), 1.4);
      const smirk = on(Math.abs(smileGap), 0.3, 0.6) * scale(Math.max(n.MouthSmileLeft, n.MouthSmileRight), 0.2, 0.5) * (1 - jawN);
      const doubt = on(Math.abs(browGap), 0.3, 0.6) * (1 - browDown);
      // Wide eyes and a loud syllable without raised brows are anger or fear.
      const surprised = v.JawOpen > 0.2 ? on((browUp * 0.4 + wide * 0.3 + jawN * 0.3) * (1 - smile), 0.3, 0.6) * scale(browUp, 0.1, 0.3) : 0;
      Object.assign(emo, {
        soft: on(smile, 0.12, 0.35) * (1 - joyLevel) * sym * (1 - frownLevel),
        joy: joyLevel * !this.laughing * sym * (1 - frownLevel),
        laugh: joyLevel * this.laughing * sym * (1 - frownLevel),
        smirkL: smileGap > 0 ? smirk : 0, smirkR: smileGap < 0 ? smirk : 0,
        doubtL: browGap > 0 ? doubt : 0, doubtR: browGap < 0 ? doubt : 0,
        curious: on(browUp, 0.35, 0.7) * scale(smile, 0.08, 0.3) * (1 - jawN) * (1 - joyLevel),
        surprised,
        irritated: frownLevel * (1 - sneerShare) * (1 - smile * (1 - lift)),
        angry: frownLevel * sneerShare * (1 - smile * (1 - lift)),
        gloating: frownLevel * scale(smile, 0.25, 0.55) * (1 - cheek) * (1 - lift),
        // Sorrow at once needs the mouth corners down, so raised brows of surprise never read as sadness.
        sorrow: Math.max(tears, worry, on((n.BrowInnerUp * 0.5 + frown * 0.5) * scale(frown, 0.1, 0.35) * (1 - browDown) * (1 - smile) * (1 - wide) * (1 - jawN), 0.25, 0.55)),
        suspicious: on(squint, 0.35, 0.7) * scale(Math.abs(v.yaw), 0.08, 0.25) * (1 - smile) * (1 - frownLevel),
        disapproval: on(press, 0.35, 0.7) * (1 - jawN) * (1 - smile) * (1 - frownLevel),
        pout: on(n.MouthPucker * 0.6 + avg('MouthShrugUpper', 'MouthShrugLower') * 0.4, 0.45, 0.8) * (1 - jawN) * (1 - smile),
      });
      Object.assign(slow, { irritated: 0.5 - 0.3 * frownLevel, angry: 0.5 - 0.3 * frownLevel, sorrow: 0.2, surprised: 0.3, joy: 0.45 + 0.45 * jawN * (1 - lift), laugh: 0.45 + 0.45 * jawN * (1 - lift) });
    }
    const scores = { ...emo, yawn: yawnScore };
    // Yawn: a wide jaw with closing eyes that lasts. The time gathers over 0.6 s and drains twice as fast,
    // so a loud syllable or a blink never starts it; it then holds until the mouth closes or smiles.
    this.yawnT = clamp((this.yawnT || 0) + (yawnScore > 0.5 ? dt : -2 * dt), 0, 0.6);
    if (this.yawnT >= 0.6) this.yawning = true;
    if (!ok || !cfg.auto || this.pose || v.JawOpen < 0.25 || avg('MouthSmileLeft', 'MouthSmileRight') > 0.6) this.yawning = false;
    const yawn = filter('yawn', ok && (this.yawning || this.pose === 'Yawn') ? 1 : 0, 0.25);
    // One readable expression instead of a mix: the clearest emotion leads and stays until it is nearly gone or clearly beaten.
    const targets = autoTargets(MAP), proof = {}, tau = {};
    for (const [e, k] of Object.entries(MAP)) {
      proof[k] = Math.min(1, (proof[k] || 0) + (this.yawning ? 0 : emo[e] || 0));
      tau[k] = slow[e] ?? 0.45;
    }
    const listening = ok && cfg.auto && !this.pose;
    for (const k of targets) proof[k] = listening ? filter('proof' + k, proof[k], tau[k]) : (this.state['proof' + k] = 0);
    const best = targets.reduce((a, b) => (proof[b] > proof[a] ? b : a));
    if (!(proof[this.lead] > 0.15)) this.lead = '';
    if (proof[best] > (this.lead ? proof[this.lead] + 0.12 : 0.4)) this.lead = best;
    const want = { [this.lead]: proof[this.lead] };
    // v3 upper-face layers fade while blinking, so they never fight the closing lids.
    const lidFade = v3 ? 1 - 0.8 * blinkMax : 1;
    const cap = 0.8 * cfg.auto / 100; // one face, not a stack of emotions
    const soft = {};
    let softSum = 0;
    for (const k of targets) {
      const target = (want[k] || 0) * cap * lidFade, prev = this.state['auto' + k] || 0;
      soft[k] = filter('auto' + k, target, target > prev ? 0.18 : 0.4); // quick in, slow out
      softSum += soft[k];
    }
    // The cap holds after smoothing too, also while one emotion fades out and the next comes in.
    const fit = softSum > cap && softSum > 0 ? cap / softSum : 1;
    for (const k of targets) soft[k] *= fit;
    softSum *= fit;
    let manualSum = yawn, room = 1 - yawn;
    for (const k of poses) {
      const manual = filter(k, this.pose === k && ok ? 1 : 0, 0.14 + 0.05 * gain);
      manualSum += manual;
      room -= manual * (cfg.mouths?.[(v3 && MANUAL3[k]) || k] ?? 0.5); // half: no model has been measured yet
      if (v3 && MANUAL3[k]) { result[k] = clamp(soft[k] || 0); result[MANUAL3[k]] = manual; }
      else result[k] = clamp(manual + (soft[k] || 0));
    }
    // A manual pose replaces the face, but not the speech: the live mouth gets the room its own mouth leaves. A soft
    // 2.1 pose (it has a mouth) tones down the expressive shapes it also drives; v3 layers have no mouth, so nothing
    // is damped. Blink, gaze, jaw and speech always stay at full strength.
    const free = clamp(1 - manualSum), damp = v3 ? 1 : clamp(1 - softSum * 0.5);
    // Speech moves the jaw 0.03-0.4 on a webcam. Lips that part jump open a little, then the opening follows the jaw in
    // a straight line, so syllables keep their shape instead of hanging at the ceiling. The gain slider raises the
    // jump and shortens the line. Dead zone = the threshold slider or the camera noise.
    const jawDead = Math.max(cfg.jaw / 100, Math.min(0.04, 2 * (this.noise.JawOpen || 0))), jawGain = Math.max(cfg.mouth, 1) / 100;
    const part = (0.6 * jawGain) / (jawGain + 0.6), wide = Math.max(0, v.JawOpen - jawDead);
    let jaw = part * -Math.expm1(-wide / 0.02) + (1 - part) * clamp(wide / (0.46 / Math.min(jawGain, jawGain ** 0.62))), talk = 0;
    // The microphone posts a level every 20 ms, silence included; none for 0.5 s means it is gone
    // (denied, unplugged), only digital silence for 10 s means it is muted: the camera takes the mouth back.
    const mic = cfg.voice && now - (this.vAt ?? -Infinity) < 500 ? { db: this.vDb, live: now - (this.vHeard ?? -Infinity) < 10000 } : null;
    if (mic?.live) {
      // Speech opening from the microphone: loud syllables open, the dips between them close. The window
      // sits under the speaking level; the threshold slider adds dB above the room noise, the gain slider
      // narrows the window from above (120% = up to 3 dB under the speaking level; higher gains count less,
      // or the mouth would hang open). The voice only adds: a mouth the camera sees open is open, whatever the
      // microphone hears.
      const lo = Math.max(this.vFloor + 8 + cfg.jaw * 0.6, this.vPeak - 22 / 1.2);
      talk = scale(this.vDb, lo, lo + (Math.max(3, this.vPeak - 3 - lo) * 1.2) / Math.min(jawGain, 0.72 + 0.4 * jawGain));
      jaw = Math.max(talk, jaw);
    }
    // A webcam estimates both irises noisily. Use one calibrated signed signal
    // per axis so opposing shapes cannot pull the eyes apart. Hold during blinks.
    const delta = (k) => this.shown(k, now) - (this.zero[k] ?? 0);
    const gazeAxis = (key, difference) => {
      if (!ok || !cfg.eyes) return filter(key, 0, 0.12);
      if (this.shut) return this.state[key] || 0;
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
    // Blinks: a webcam often scores the two eyes differently, which left one lid half open. When both
    // eyes are closing they share the stronger value; a wink (other eye clearly open) stays a wink.
    // Looking down, squinting and talking move the same scores slowly or a little, a blink is a jump: only a jump
    // closes the lids fully at once, and they stay closed until the score falls clearly. The rest starts later and has
    // some play, or the lids would flutter; what lasts is reached in the end.
    const lid = (k) => {
      const x = v[k], jump = scale(x - filter('slow' + k, x, 0.3), 0.12, 0.3), shut = this.state['shut' + k] || 0;
      const u = scale(x, 0.18, 0.6), play = u * (1 - u), held = (this.state['held' + k] = clamp(filter('held' + k, u, 3), u - 0.5 * play, u + play));
      this.state['shut' + k] = jump === 1 || (shut && x > Math.max(0.38, 0.65 * shut)) ? Math.max(shut, x) : 0;
      return this.state['shut' + k] ? 1 : Math.max(jump, held);
    };
    const bl = lid('EyeBlinkLeft'), br = lid('EyeBlinkRight');
    const both = scale(Math.min(bl, br), 0.12, 0.35), top = Math.max(bl, br);
    const blink = { EyeBlinkLeft: bl + (top - bl) * both, EyeBlinkRight: br + (top - br) * both };
    // Brows: one up/down axis per side, so raising and frowning do not fight, with an ease-out curve so
    // medium movements already travel most of the way.
    const ease = (u) => 1 - (1 - u) ** 1.6;
    const brow = {};
    for (const side of ['Left', 'Right']) {
      const up = Math.max(stretched.BrowInnerUp, stretched['BrowOuterUp' + side]), down = stretched['BrowDown' + side];
      const k = up >= down ? 1 - down / Math.max(up, 1e-6) : 0, d = down > up ? 1 - up / down : 0;
      brow['BrowOuterUp' + side] = ease(stretched['BrowOuterUp' + side] * k);
      brow['Inner' + side] = ease(stretched.BrowInnerUp * k);
      brow['BrowDown' + side] = ease(down * d);
    }
    brow.BrowInnerUp = Math.max(brow.InnerLeft, brow.InnerRight);
    for (const k of channels) {
      let u = k in brow ? brow[k] : k in stretched ? stretched[k] : scale(v[k], 0.045, 0.92),
        tau = 0.042 + 0.093 * gain;
      if (k.startsWith('Brow')) tau = 0.08 + 0.21 * gain;
      if (k.startsWith('EyeBlink')) {
        u = blink[k];
        tau = 0.008 + 0.01 * gain;
      }
      if (k.startsWith('EyeLook')) {
        result[k] = free * Math.max(0, gaze[k]);
        continue;
      }
      if (k.startsWith('NoseSneer')) { // the nose wrinkles when the upper lip goes up under lowered brows
        const side = k.slice(9);
        u = Math.max(u, scale(n['MouthUpperUp' + side], 0.1, 0.5) * n['BrowDown' + side] * Math.min(1, cfg.expr / 100));
      }
      if (/^(EyeSquint|EyeWide|CheekSquint)/.test(k))
        u *= 1 - scale(v[k.endsWith('Left') ? 'EyeBlinkLeft' : 'EyeBlinkRight'], 0.18, 0.64);
      if (k === 'JawOpen') {
        u = jaw;
        tau = 0.008 + 0.02 * gain;
      }
      if (SPEECH.test(k)) tau = 0.026 + 0.042 * gain;
      if (k === 'MouthPucker') u *= 1 - 0.75 * jaw; // a wide "o" is round: both shapes in full make a tall slit
      if (k === 'MouthClose') { // the camera must not hold spoken lips shut
        u = Math.min(jaw, scale(v.MouthClose, 0.05, 0.7)) * (1 - talk);
        tau = 0.008 + 0.02 * gain; // together with the jaw
      }
      // MediaPipe fires stretch and dimples together with every smile; on the model that adds up to an
      // unnaturally wide mouth, so they fade as the smile grows.
      // The ARKit smile shape past ~60% stretches the line cheek to cheek with creases at the corners
      // (checked on Avatar_Link_v3 and 2.1). Ease in and stop at 60%: moderate smiles still show early.
      if (k.startsWith('MouthSmile')) u = 0.6 * (1 - (1 - u) ** 1.5);
      if (/^Mouth(Stretch|Dimple)/.test(k)) u *= 1 - n[k.endsWith('Left') ? 'MouthSmileLeft' : 'MouthSmileRight'];
      // MediaPipe Tasks does not measure TongueOut.
      const live = /^(Brow|EyeBlink|JawOpen|MouthClose|Mouth(UpperUp|LowerDown|Funnel))/.test(k);
      result[k] = (k === 'JawOpen' || SPEECH.test(k) ? clamp(room) : free) * (live ? 1 : damp) * filter(k, u, ok ? tau : 0.12);
    }
    for (const k of ['JawOpen', 'EyeBlinkLeft', 'EyeBlinkRight']) result[k] = clamp(result[k] + yawn);
    if (v3) {
      // v3 has its own lids, iris, split inner brows and a combined raise. One author per group:
      // the generic EyeWide and BrowInnerUp go to 0, the part of a raise shared by the inner and outer
      // brow moves BrowRaise, the rest stays on the inner / outer shapes.
      for (const side of ['Left', 'Right']) {
        const wideV = result['EyeWide' + side], inner = free * filter('in' + side, brow['Inner' + side], 0.08 + 0.21 * gain);
        const outer = result['BrowOuterUp' + side], both = Math.min(inner, outer);
        Object.assign(result, {
          ['LidWide' + side]: wideV, ['IrisSmall' + side]: wideV, ['EyeWide' + side]: 0,
          ['BrowRaise' + side]: both, ['BrowInnerUp' + side]: inner - both, ['BrowOuterUp' + side]: outer - both,
        });
      }
      result.BrowInnerUp = 0;
      result.YawnLive = yawn;
      const ear = (names) => clamp((1.2 * Math.max(...names.map((k) => soft[k] || 0))) / 0.8);
      const up = ear(['JoyFull', 'LaughLive', 'SurprisedFull', 'CuriousLive']), back = ear(['AngryFull', 'IrritatedLive']);
      for (const k of autoTargets(MAP_V3)) if (!(k in result)) result[k] = soft[k] || 0;
      for (const k of v3extra) result[k] ??= 0;
      Object.assign(result, { EarUpLeft: up, EarUpRight: up, EarBackLeft: back, EarBackRight: back });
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
    // Signs for quat(): the head is a mirror picture of the person, with invertX it turns and tilts to their own side.
    const signs = [cfg.invertY ? 1 : -1, cfg.invertX ? -1 : 1, cfg.invertX === cfg.invertZ ? -1 : 1];
    const angles = axes.map((k, i) =>
      filter(
        k,
        ((v[k] * cfg.head) / 100) * signs[i],
        0.033 + 0.112 * gain,
      ),
    );
    // The torso, in the same angles: it leans to where the head moved (about 50 cm above the hips) with soft limits,
    // turns by a share of the head's turn, and is slower than the head.
    if (cfg.body) this.body = true; // from then on in every frame: switched off, it straightens up
    const lean = (cm, max) => max * Math.tanh(cm / 50 / max), follow = cfg.body ? cfg.head / 100 : 0;
    const body = this.body && [
      ['bodyPitch', -lean(v.moveZ, v.moveZ > 0 ? 0.2 : 0.14)],
      ['bodyYaw', v.yaw * 0.3 * signs[1]],
      ['bodyRoll', lean(v.moveX, 0.24) * signs[1]],
    ].map(([k, x]) => filter(k, x * follow, 0.1 + 0.25 * gain));
    return {
      angles,
      ...(body && { body }),
      blends: result,
      arms: cfg.arms,
      reverseArms: cfg.reverseArms,
      ok,
      calibrating: !!this.frames,
      learning,
      learned,
      auto: this.yawning ? 'Yawn' : Object.keys(soft).reduce((a, b) => ((soft[b] || 0) > (soft[a] || 0) ? b : a), ''),
      autoWeight: this.yawning ? yawn : Math.max(0, ...Object.values(soft)),
      scores,
      voice: talk,
      mic,
      wait: this.bad,
    };
  }
}

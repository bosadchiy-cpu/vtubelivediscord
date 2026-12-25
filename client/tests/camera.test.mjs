import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FaceLandmarker, FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';

// The detector is the real one (worker.js), only the trackers inside are made up. Its answers can be held back, as if one side were stuck.
let detector = null, held = null, lose = null;
const made = [], looked = [], answer = (m) => detector?.onmessage({ data: m });
const tracker = (kind) => async () => { await new Promise((r) => setTimeout(r, 200)); made.push(kind); return { detectForVideo: (image) => { looked.push(image.camera); return {}; }, close() {} }; };
FilesetResolver.forVisionTasks = async () => ({});
FaceLandmarker.createFromOptions = tracker('face');
HandLandmarker.createFromOptions = tracker('hands');
globalThis.OffscreenCanvas = class { addEventListener(type, f) { lose = f; } getContext = () => ({ drawImage: (f) => { this.bright = f.bright; }, getImageData: () => ({ data: new Uint8ClampedArray(768).fill(this.bright) }) }); };
Object.assign(globalThis, { self: globalThis, window: globalThis, location: { origin: '' }, name: 'detector', postMessage: (m) => (held ? held.push(m) : answer(m)) });
await import('../src/facelink/worker.js');
const work = self.onmessage;
globalThis.Worker = class { constructor(url, o) { if (o) detector = this; } postMessage(data) { if (this === detector) work({ data }); } terminate() { if (this === detector) detector = null; } };

test('a lost camera comes back by itself, under a new id too, but never as another camera', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const settle = async () => { for (let i = 0; i < 40; i++) await null; };
  const pass = async (seconds) => { for (let i = 0; i < seconds; i++) { t.mock.timers.tick(1000); await settle(); } };
  let list = [{ kind: 'videoinput', deviceId: 'a', label: 'Webcam' }, { kind: 'videoinput', deviceId: 'b', label: 'Virtual' }], push = null;
  const opened = [];
  const mediaDevices = Object.assign(new EventTarget(), {
    enumerateDevices: async () => list,
    getUserMedia: async ({ video }) => {
      const id = video.deviceId?.exact, cam = id ? list.find((c) => c.deviceId === id) : list[0];
      if (!cam) throw Object.assign(new Error(), { name: 'NotFoundError' });
      opened.push(cam.deviceId);
      const track = { label: cam.label, getSettings: () => ({ deviceId: cam.deviceId }), stop() {} };
      return { getTracks: () => [track], getVideoTracks: () => [track] };
    },
  });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices } });
  globalThis.localStorage = {};
  globalThis.MediaStreamTrackProcessor = class { readable = new ReadableStream({ start(c) { push = () => c.enqueue({ close() {} }); } }); };
  const FL = await import('../src/facelink/index.js?camera');
  Object.assign(FL.prefs, { device: 'gone', voice: false });

  await FL.startCamera();
  assert.deepEqual(opened, ['a']);
  assert.match(FL.state.info, /не найдена/);
  await settle();
  await pass(3);
  push(); await settle();
  await pass(3);
  assert.equal(FL.state.waiting, false, 'frames less than 4 s ago');
  await pass(1);
  assert.equal(FL.state.waiting, true);
  assert.match(FL.state.error, /не присылает кадры/);
  await pass(1);
  assert.deepEqual(opened, ['a', 'a']);
  push(); await settle();
  assert.equal(FL.state.waiting, false);
  assert.equal(FL.state.error, '');

  list = list.slice(1); // unplugged
  await pass(60);
  assert.deepEqual(opened, ['a', 'a'], 'the other camera stays untouched');
  assert.equal(FL.state.mode, 'camera');
  list = [...list, { kind: 'videoinput', deviceId: 'c', label: 'Webcam' }]; // plugged into another port
  mediaDevices.dispatchEvent(new Event('devicechange'));
  await pass(1);
  assert.deepEqual(opened, ['a', 'a', 'c']);
  push(); await settle();
  assert.equal(FL.state.waiting, false);
  FL.stop();
});

/** A webcam as measured (Logitech C270): 1/2^n s steps rounded up, slower when the exposure is longer than a frame,
 *  automatic exposure that needs a second to settle, and a browser that reads it only when the camera is opened or something is set. */
function webcam(light = 625) {
  const cam = { mode: 'continuous', manual: 312.5, light, says: 0, other: 0, set: 0, asked: 0, answer: 0, fps: 30, misses: 0, stats: { deliveredFrames: 0 }, cameras: 0, frames: 0 };
  let now = 0, next = 0, push = null, settled = 0;
  const step = (v) => { let s = 10000; while (s / 2 >= v) s /= 2; return s; }, real = () => (cam.mode === 'manual' || now < settled ? cam.manual : cam.light), look = () => { cam.says = cam.lies && cam.mode !== 'manual' ? cam.lies : real(); };
  cam.caps = { exposureMode: ['continuous', 'manual'], exposureTime: { min: 1.2, max: 10000 } };
  cam.open = () => {
    look();
    const track = {
      label: 'Webcam', stop() {}, stats: cam.stats, getCapabilities: () => cam.caps, getSettings: () => ({ deviceId: 'a', frameRate: cam.fps, exposureMode: cam.mode, exposureTime: cam.says }),
      applyConstraints: async ({ advanced = [], frameRate }) => {
        if (frameRate) cam.rate = frameRate.ideal;
        const how = Object.assign({}, ...advanced);
        if (!Object.keys(how).length) return;
        cam.asked++;
        if (cam.answer) await new Promise((r) => setTimeout(r, cam.answer));
        if (!cam.caps.exposureMode) throw new Error('Unsupported constraint');
        cam.set++;
        if (cam.mode === 'manual' && how.exposureMode === 'continuous') settled = now + 1000;
        cam.mode = how.exposureMode ?? cam.mode;
        if (how.exposureTime) cam.manual = step(how.exposureTime);
        look();
      },
    };
    return { getTracks: () => [track], getVideoTracks: () => [track] };
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: Object.assign(new EventTarget(), { enumerateDevices: async () => [{ kind: 'videoinput', deviceId: 'a', label: 'Webcam' }], getUserMedia: async ({ video }) => { cam.rate = video.frameRate.ideal; return cam.open(); } }) } });
  globalThis.MediaStreamTrackProcessor = class {
    constructor({ track }) {
      const camera = ++cam.cameras;
      this.readable = new ReadableStream({ start(c) {
        push = (timestamp) => { cam.frames++; c.enqueue({ timestamp, camera, bright: Math.min(255, 110 * (real() / cam.light) ** 0.45), close() { cam.frames--; } }); };
        track.stop = () => { push = null; c.close(); };
      } });
    }
  };
  cam.gap = () => Math.max(1000 / cam.fps, (real() / 10) * 1.02, cam.other);
  /** Runs the mock clock and lets the camera deliver what it can. */
  cam.pass = async (t, ms) => {
    if (!performance.now.mock) t.mock.method(performance, 'now', () => now);
    for (const end = now + ms; now < end; ) {
      now += 25;
      t.mock.timers.tick(25);
      for (; next <= now; next += cam.gap()) if (!cam.silent && ++cam.stats.deliveredFrames % (cam.misses + 1) === 0) push?.(next * 1000);
      for (let k = 0; k < 40; k++) await null;
    }
  };
  return cam;
}
const run = async (name, storage = {}) => { globalThis.localStorage = storage; return import('../src/facelink/index.js?' + name); };
const begin = async (FL, cam, t) => { await FL.startCamera(); await cam.pass(t, 500); };

test('the detector reads the camera itself: nothing is left open, and only a silent camera counts as silent', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const cam = webcam(100), FL = await run('frames');
  looked.length = 0;
  await begin(FL, cam, t);
  await cam.pass(t, 3000);
  assert.ok(Math.abs(FL.state.fps - 30) < 2 && Math.abs(FL.state.camReal - 30) < 2, 'numbers');
  FL.prefs.hands = true;
  FL.savePrefs();
  await cam.pass(t, 500);
  assert.equal(made.at(-1), 'hands', 'switched on while running');
  lose(); // the graphics context
  await cam.pass(t, 1500);
  assert.deepEqual([made.at(-2), made.at(-1), FL.state.mode, cam.frames], ['face', 'hands', 'camera', 0], 'the trackers are built anew, the camera goes on');

  held = []; // the detector is stuck, the camera is not
  await cam.pass(t, 8000);
  assert.equal(FL.state.waiting, false);
  let late = held;
  held = null;
  late.forEach(answer);
  await cam.pass(t, 1100);
  assert.ok(FL.state.fps < 33, late.length + ' answers at once are not a rate');

  held = [];
  await cam.pass(t, 100);
  cam.silent = true;
  for (let i = 0; i < 40 && !FL.state.waiting; i++) await cam.pass(t, 100);
  assert.match(FL.state.error, /не присылает кадры/);
  late = held;
  held = null;
  late.forEach(answer);
  assert.equal(FL.state.waiting, true, 'late answers do not bring it back');
  cam.silent = false;
  await cam.pass(t, 1500);
  assert.deepEqual([FL.state.waiting, FL.state.info, cam.cameras, cam.frames], [false, 'Камера снова работает.', 2, 0]);
  assert.equal(looked.lastIndexOf(1) + 1, looked.indexOf(2), 'nothing from the old camera after the new one');
  FL.stop();
  await cam.pass(t, 100);
});

test('a camera that slows down in poor light is held at the full rate, whatever the browser says about it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const cam = webcam(), FL = await run('hold1');
  const held = () => cam.mode === 'manual' && cam.gap() < 34, free = () => cam.mode === 'continuous';
  await begin(FL, cam, t);
  await cam.pass(t, 4000);
  assert.ok(held(), 'dark from the start');
  assert.equal(FL.state.exposure, 31);
  await FL.setFps(15);
  await cam.pass(t, 4000);
  assert.ok(free(), '15 FPS leave enough time');
  await FL.setFps(30);
  await cam.pass(t, 5000);
  assert.ok(held(), 'another rate while running');
  FL.prefs.holdFps = false;
  await FL.releaseExposure();
  await cam.pass(t, 3000);
  assert.ok(free() && cam.gap() > 60, 'switched off');
  FL.prefs.holdFps = true;
  await cam.pass(t, 5000);
  assert.ok(held(), 'switched on again');
  FL.stop();
  await cam.pass(t, 100);
  assert.ok(free() && !('exposureHeld' in localStorage), 'the camera gets its own back');

  cam.light = 100; // daylight, dark later
  await begin(FL, cam, t);
  await cam.pass(t, 6000);
  assert.ok(free(), 'nothing to do in good light');
  cam.light = 625;
  await cam.pass(t, 6000);
  assert.ok(held(), 'the browser still says 10 ms');
  FL.stop();
  await cam.pass(t, 100);
});

test('a camera left short by 1.5.0, a crash or a quit is given back and held again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const cam = webcam(), settings = (o) => ({ facelink: JSON.stringify({ speech109: true, webcamRange: true, ...o }) });
  for (const [name, storage] of [['from150', settings({})], ['crash', { ...settings({ mirror160: true }), exposureHeld: 'a' }]]) {
    Object.assign(cam, { mode: 'manual', manual: 312.5 });
    const FL = await run(name, storage);
    await begin(FL, cam, t);
    await cam.pass(t, 5000);
    assert.ok(cam.mode === 'manual' && cam.gap() < 34, name); // 1.6.0 believed the browser here and stayed at 15 FPS
    FL.stop();
    await cam.pass(t, 100);
    assert.deepEqual([cam.mode, localStorage.exposureHeld], ['continuous', undefined], name);
  }
  Object.assign(cam, { mode: 'manual', manual: 312.5 });
  const off = await run('off', settings({ holdFps: false }));
  await begin(off, cam, t);
  await cam.pass(t, 5000);
  assert.deepEqual([cam.mode, localStorage.exposureHeld], ['continuous', undefined], 'holding is switched off');
  off.stop();
  const fresh = await run('new');
  assert.ok(!localStorage.exposureHeld, 'a new user has no such camera');
  fresh.stop();
});

test('the exposure is left alone when it is not the reason', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const cam = Object.assign(webcam(100), { other: 66 }); // good light, but a slow cable or PC
  const FL = await run('other');
  await begin(FL, cam, t);
  await cam.pass(t, 8000);
  assert.equal(cam.mode, 'continuous');
  await cam.pass(t, 15000);
  assert.ok(cam.mode === 'continuous' && FL.state.noHold && !FL.state.exposure, 'tried once, given back');
  const tried = cam.set;
  await cam.pass(t, 20000);
  assert.equal(cam.set, tried, 'and not again');
  FL.stop();

  Object.assign(cam, { other: 0, light: 625, lies: 100 }); // reports nonsense in automatic mode
  await begin(FL, cam, t);
  await cam.pass(t, 16000);
  assert.ok(cam.mode === 'manual' && cam.gap() < 34, 'the frames are believed');
  FL.stop();
  await cam.pass(t, 100);

  Object.assign(cam, { caps: {}, lies: 0, set: 0 });
  await begin(FL, cam, t);
  await cam.pass(t, 6000);
  assert.ok(FL.state.noHold && !cam.set, 'a camera without exposure control');
  FL.stop();
});

test('a hold survives a busy PC and is kept when it helps only by half', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const cam = webcam(), FL = await run('busy');
  await begin(FL, cam, t);
  await cam.pass(t, 5000);
  const held = cam.set;
  cam.misses = 2; // a game loads: the detector gets every third frame
  await cam.pass(t, 15000);
  assert.ok(FL.state.fps < 12 && FL.state.camReal > 28, 'the camera is not blamed');
  cam.misses = 0;
  await cam.pass(t, 5000);
  assert.deepEqual([cam.mode, cam.manual, cam.set], ['manual', 312.5, held], 'untouched');
  FL.stop();
  await cam.pass(t, 100);
  cam.other = 40; // promises 30 and gives 25 at most, as with a 50 Hz filter
  await begin(FL, cam, t);
  await cam.pass(t, 20000);
  assert.ok(cam.gap() < 41, '25 FPS instead of 15');
  FL.stop();
  await cam.pass(t, 100);
});

test('in good light nobody touches the exposure for long', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const cam = webcam(78.125), FL = await run('goodlight');
  await begin(FL, cam, t);
  cam.misses = 2; // the PC is slow, not the camera
  await cam.pass(t, 30000);
  assert.deepEqual([cam.mode, cam.manual], ['continuous', 312.5], 'never set');
  cam.misses = 0;
  for (const slow of [9000, 10000, 11000, 12000, 13000, 20000]) {
    cam.other = 75; // a cable or hub is slow for a while
    await cam.pass(t, slow);
    cam.other = 0;
    await cam.pass(t, 8000);
    assert.ok(cam.gap() < 34 && (cam.mode === 'continuous' || cam.manual <= 156.25), slow + ' ms');
    await FL.releaseExposure();
    await cam.pass(t, 1500);
  }
  FL.stop();
  await cam.pass(t, 100);
});

test('the exposure goes back when the light is back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const cam = webcam(78.125), FL = await run('lamp');
  await begin(FL, cam, t);
  for (let i = 0; i < 3; i++) {
    await cam.pass(t, 8000);
    assert.equal(cam.mode, 'continuous', 'good light');
    cam.light = 625;
    await cam.pass(t, 6000);
    assert.ok(cam.mode === 'manual' && cam.gap() < 34, 'dark');
    cam.light = 78.125;
  }
  FL.stop();
  await cam.pass(t, 100);
});

test('switching off while the camera answers leaves it alone, and so does an exposure set by the person', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let cam = Object.assign(webcam(), { answer: 200 }), FL = await run('race');
  await begin(FL, cam, t);
  while (!cam.asked) await cam.pass(t, 25);
  FL.prefs.holdFps = false; // at the moment when the camera is asked for its time
  FL.releaseExposure();
  await cam.pass(t, 3000);
  assert.equal(cam.mode, 'continuous', 'switched off');
  FL.stop();
  await cam.pass(t, 300);
  cam = Object.assign(webcam(78.125), { mode: 'manual', manual: 78.125, other: 75 }); // set in the camera's own program; a slow cable
  FL = await run('person');
  await begin(FL, cam, t);
  await cam.pass(t, 20000);
  FL.stop();
  await cam.pass(t, 100);
  assert.deepEqual([cam.mode, cam.manual], ['manual', 78.125]);
});

test('a healthy camera is left alone when the detector is slower than it and the page gets to the answers late', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const cam = Object.assign(webcam(100), { misses: 1 }), FL = await run('late'); // good light, every second picture is looked at
  await begin(FL, cam, t);
  await cam.pass(t, 3000);
  const before = cam.set;
  for (let i = 0; i < 400; i++) { held = []; await cam.pass(t, 150); const late = held; held = null; late.forEach(answer); }
  assert.deepEqual([cam.set, cam.mode], [before, 'continuous']);
  FL.stop();
  await cam.pass(t, 100);
});

test('a rate chosen while the camera is still opening is not lost', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const cam = webcam(100), FL = await run('rate');
  FL.prefs.fps = 15;
  const opening = FL.startCamera();
  FL.setFps(60);
  await opening;
  assert.equal(cam.rate, 60);
  FL.stop();
  await cam.pass(t, 100);
});

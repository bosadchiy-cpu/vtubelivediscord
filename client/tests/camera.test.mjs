import { test } from 'node:test';
import assert from 'node:assert/strict';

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
  globalThis.window = globalThis;
  globalThis.localStorage = {};
  globalThis.MediaStreamTrackProcessor = class { readable = new ReadableStream({ start(c) { push = () => c.enqueue({ close() {} }); } }); };
  let tracker = null;
  globalThis.Worker = class { constructor() { tracker = this; } postMessage() {} terminate() {} };
  const FL = await import('../src/facelink/index.js?camera');
  Object.assign(FL.prefs, { device: 'gone', voice: false });

  await FL.startCamera();
  assert.deepEqual(opened, ['a']);
  assert.match(FL.state.info, /не найдена/);
  tracker.onmessage({ data: { ready: true, poses: [] } });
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

test('a camera left with our short exposure by a crash or quit gets its own back at the next start', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const pass = async (ms) => { for (let i = 0; i < ms; i += 50) { t.mock.timers.tick(50); for (let k = 0; k < 40; k++) await null; } };
  const cam = { mode: 'continuous', time: 625 }; // a dark room: the camera itself takes 62.5 ms
  let caps = { exposureMode: ['continuous', 'manual'], exposureTime: { min: 1, max: 10000 } };
  const track = {
    getSettings: () => ({ deviceId: 'a', exposureTime: cam.time }), stop() {},
    getCapabilities: () => caps,
    applyConstraints: async ({ advanced }) => { if (!caps.exposureMode) throw new Error('Unsupported constraint'); for (const a of advanced) { cam.mode = a.exposureMode ?? cam.mode; cam.time = a.exposureTime ?? cam.time; } if (cam.mode === 'continuous') cam.time = 625; },
  };
  const mediaDevices = Object.assign(new EventTarget(), { enumerateDevices: async () => [], getUserMedia: async () => ({ getTracks: () => [track], getVideoTracks: () => [track] }) });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices } });
  globalThis.window = globalThis;
  globalThis.localStorage = {};
  globalThis.MediaStreamTrackProcessor = class {};
  globalThis.Worker = class { postMessage() {} terminate() {} };
  const first = await import('../src/facelink/index.js?exposure1');
  await first.startCamera();
  await pass(1300);
  first.stop(); // in the middle of the first attempt
  await pass(500);
  assert.equal(cam.mode, 'continuous');
  await first.startCamera();
  await pass(1250);
  first.setFps(60); // in the middle of an attempt too
  await pass(800);
  first.stop();
  await pass(100);
  assert.equal(cam.mode, 'continuous');
  first.setFps(30);
  await first.startCamera();
  await pass(2000);
  assert.deepEqual(cam, { mode: 'manual', time: 316 });

  const next = await import('../src/facelink/index.js?exposure2'); // the program was killed and started again
  next.prefs.holdFps = false;
  await next.startCamera();
  await pass(100);
  assert.equal(cam.mode, 'continuous');
  assert.ok(!('exposureHeld' in localStorage));
  next.stop();
  first.stop(); // its timers went on

  // Versions up to 1.5.0 left no mark: after the update the first camera opened counts as held, once.
  const update = async (run, holdFps) => {
    globalThis.localStorage = { facelink: JSON.stringify({ speech109: true, webcamRange: true, holdFps }) };
    Object.assign(cam, { mode: 'manual', time: 312 });
    await import('../src/facelink/index.js?before' + run); // a start without the camera
    const FL = await import('../src/facelink/index.js?after' + run);
    await FL.startCamera();
    await pass(100);
    return FL;
  };
  for (const holdFps of [true, false]) {
    const FL = await update(holdFps, holdFps);
    assert.deepEqual([cam.mode, localStorage.exposureHeld], ['continuous', undefined]);
    await pass(2000);
    assert.deepEqual([cam.mode, localStorage.exposureHeld], holdFps ? ['manual', 'a'] : ['continuous', undefined]);
    FL.stop();
    await pass(100);
    assert.deepEqual([cam.mode, localStorage.exposureHeld], ['continuous', undefined]);
  }
  caps = {};
  (await update('plain')).stop();
  assert.ok(!localStorage.exposureHeld, 'a camera without exposure controls was not held');
  globalThis.localStorage = {};
  await import('../src/facelink/index.js?new');
  assert.ok(!localStorage.exposureHeld, 'a new user has no such camera');
});

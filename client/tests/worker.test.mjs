// The tracker worker that moves the avatar (src/facelink/worker.js); the test plays the other one, the detector.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syntheticHand } from '../src/facelink/hands.js';

test('the avatar moves at its own rate between slow detections, and raised hands go down when hand tracking is switched off', async (t) => {
  let now = 0;
  const page = [], port = {};
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(performance, 'now', () => now);
  Object.assign(globalThis, { self: globalThis, name: '', postMessage: (m) => page.push(m) });
  await import('../src/facelink/worker.js');
  const send = (m) => self.onmessage({ data: m }), found = (m) => port.onmessage({ data: m });
  // One detection every 100 ms, as on a slow PC; returns the avatar frames of that time.
  const track = (seconds, yaw, hand) => {
    page.length = 0;
    for (const end = now + seconds * 1000; now < end; now++) {
      if (now % 100 === 0) { found({ frame: { pitch: 0, yaw: yaw(now), roll: 0, JawOpen: 0 } }); if (hand) found({ hands: [hand], face: { x: 0.5, y: 0.35, width: 0.25 }, aspect: 4 / 3 }); }
      t.mock.timers.tick(1);
    }
    return page.filter((m) => m.out).map((m) => m.out);
  };
  const forearm = (out) => 2 * Math.acos(Math.min(1, out.bones.find((b) => b[0] === 'LeftLowerArm')[1][3]));

  send({ t: 'detector', port });
  const options = { rate: 60, hands: true, smooth: 0, head: 100 };
  send({ t: 'start', options });
  track(2, () => 0); // calibration
  const start = now, frames = track(1, (at) => 0.0003 * (at - start), syntheticHand('Left', { curl: 1 }));
  assert.ok(frames.length > 60, frames.length + ' frames in a second');
  assert.ok(frames.slice(20).every((f, i) => f.angles[1] > frames[i + 19].angles[1]), 'the head moves in every frame');

  assert.ok(forearm(frames.at(-1)) > 0.5, 'hand up');
  send({ t: 'settings', options: { ...options, hands: false } });
  assert.ok(forearm(track(3, () => 0).at(-1)) < 0.05, 'and down again');
  send({ t: 'stop' });
  assert.ok(page.at(-1).out.angles.every((a) => a === 0), 'ends with a neutral frame');
});

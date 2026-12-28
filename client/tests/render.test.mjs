import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beside, mouthShare, onScreen, pacer, retries, speed } from '../src/render/index.js';

const run = (hz, fps, seconds = 20) => {
  const due = pacer(), at = [];
  for (let i = 1; i <= hz * seconds; i++) { const t = 1000 + (i * 1000) / hz; if (due(t, fps)) at.push(t); }
  return { rate: at.length / seconds, gaps: at.slice(2).map((t, i) => t - at[i + 1]) };
};

test('frame gate keeps the chosen rate on common screens', () => {
  for (const hz of [59.94, 60, 60.02, 75, 120, 144, 165, 240]) {
    for (const fps of [30, 60]) {
      const { rate } = run(hz, fps);
      assert.ok(Math.abs(rate - Math.min(fps, hz)) < fps * 0.02, `${fps} FPS on ${hz} Hz gave ${rate}`);
    }
  }
  assert.ok(Math.abs(run(50, 60).rate - 50) < 0.2, 'a slower screen draws every frame');
  for (const hz of [59.94, 60, 60.02]) for (const gap of run(hz, 30).gaps) assert.ok(Math.abs(gap - 2000 / hz) < 0.01, `uneven 30 FPS on ${hz} Hz: ${gap}`);
});

test('frame gate follows a rate change at once', () => {
  const due = pacer();
  assert.ok(due(1000, 5));
  assert.ok(!due(1020, 5));
  assert.ok(due(1040, 30));
});

test('picture retries stop, and start again after a quiet time', () => {
  const next = retries();
  assert.deepEqual([0, 0, 0, 0, 0, 0, 0].map(() => next(0)), [1, 3, 10, 30, 125, null, null]);
  assert.equal(next(200_000), null);
  assert.equal(next(600_000), 1);
});

test('the avatar window returns only to a monitor that is there', () => {
  const mon = (x, y, width, height) => ({ position: { x, y }, size: { width, height } });
  const main = mon(0, 0, 1920, 1080), win = (x, y, w = 360, h = 480) => ({ x, y, w, h });
  const right = mon(1920, 0, 3840, 2160), left = mon(-2560, -200, 2560, 1440), above = mon(0, -1080, 1920, 1080);
  for (const [r, m] of [[win(5000, 1500, 720, 960), right], [win(-1500, 500), left], [win(800, -900), above]]) {
    assert.ok(onScreen(r, [main, m]), 'its monitor is there');
    assert.ok(!onScreen(r, [main]), 'its monitor is unplugged');
  }
  assert.ok(onScreen(win(-60, 500), [main]), 'partly over the left edge');
  assert.ok(!onScreen(win(-281, 500), [main]), 'only 79 pixels left');
  assert.ok(!onScreen(win(1900, 500), [main, mon(1920, 2000, 1920, 1080)]), 'between monitors that do not touch');
});

test('a window opens beside the ones that stand in its place, never outside the screens', () => {
  const main = [{ position: { x: 0, y: 0 }, size: { width: 1920, height: 1080 } }], win = (x, y = 560) => ({ x, y, w: 360, h: 480 });
  const xs = (x, n) => { const all = []; while (all.length < n) all.push(beside(win(x), all, main)); return all.map((r) => r.x); };
  assert.deepEqual(xs(1520, 3), [1520, 1160, 800], 'from the right edge to the left');
  assert.deepEqual(xs(0, 3), [0, 360, 720], 'from the left edge to the right');
  assert.equal(new Set(xs(700, 5)).size, 5);
  const own = win(1300);
  assert.equal(beside(own, [win(1520), win(1300, 20)], main), own, 'a place of its own is kept, even if they overlap a little');
  const lost = win(5000);
  assert.equal(beside(lost, [win(1520)], main), lost, 'an unplugged monitor is left to the caller');
  assert.equal(beside(own, [own], []), own, 'nowhere to go');
});

test('mouth opening and blinks are shown faster than the rest, in every model format', () => {
  for (const n of ['JawOpen', 'MouthClose', 'A', 'aa', 'Blink', 'Blink_L', 'EyeBlinkLeft', 'ParamMouthOpenY', 'ParamEyeLOpen', 'EyeOpenRight', 'PARAM_MOUTH_OPEN_Y', 'PARAM_EYE_L_OPEN']) assert.equal(speed(n), 60, n);
  for (const n of ['BrowDownLeft', 'MouthPucker', 'MouthSmileLeft', 'EyeLookUpLeft', 'EyeWideLeft', 'JoyFull', 'Angry', 'ParamAngleX', 'PARAM_MOUTH_FORM']) assert.equal(speed(n), 25, n);
  for (const f of ['vrm', 'live2d']) assert.match(readFileSync(new URL(`../src/render/${f}.js`, import.meta.url), 'utf8'), /speed: speed\(.*[\s\S]*Math\.exp\(-dt \* \w+\.speed\)/, f);
});

test("a pose's own mouth is measured where the jaw moves most", () => {
  const face = 'mesh', move = (...points) => new Map([[face, new Float32Array(points.flat())]]);
  const jaw = move([0, -4, 1], [0, -3, 1], [1, 0, 0], [0, -0.5, 0]); // chin, lower lip, mouth corner, cheek
  const share = (pose) => +mouthShare(jaw, pose).toFixed(2);
  assert.equal(share(jaw), 1);
  assert.equal(share(move([0, -2, 0.5], [0, -1.5, 0.5], [0, 0, 0], [0, 0, 0])), 0.5);
  assert.equal(share(move([0, 0, 0], [0, 0, 0], [3, 3, 0], [0, 9, 0])), 0, 'a smile');
  assert.equal(share(move([0, 1, 0], [0, 1, 0], [0, 0, 0], [0, 0, 0])), 0, 'pressed shut');
  assert.equal(share(move([0, -9, 2], [0, -9, 2], [0, 0, 0], [0, 0, 0])), 1, 'wider than the jaw');
  assert.equal(share(new Map()), 0, 'a pose the model does not have');
  assert.equal(mouthShare(new Map(), jaw), 0, 'a model without a jaw shape');
});

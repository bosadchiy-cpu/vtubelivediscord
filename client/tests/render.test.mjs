import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onScreen, pacer, retries } from '../src/render/index.js';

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

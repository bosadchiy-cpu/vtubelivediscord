import { test } from 'node:test';
import assert from 'node:assert/strict';
import { squarePng } from '../src/dom.js';

// The browser's decoder is replaced; real pictures were looked at in Edge.
let size, unpacked, drawn, cut;
globalThis.Image = class {
  set src(_) { [this.naturalWidth, this.naturalHeight] = [this.width, this.height] = size ?? []; setTimeout(() => (size ? this.onload() : this.onerror())); }
};
globalThis.createImageBitmap = async () => { unpacked++; if (cut) throw new Error('InvalidStateError'); return { width: size[0], height: size[1], close() {} }; };
globalThis.OffscreenCanvas = class {
  constructor(...a) { this.size = a; }
  getContext() { return { drawImage: (_, ...a) => { drawn = a; } }; }
  convertToBlob({ type }) { return { type, size: this.size }; }
};
const run = (s, file = new Blob(['x'])) => { size = s; unpacked = 0; return squarePng(file, 256); };

test('the middle square is taken from wide, tall and tiny pictures', async () => {
  assert.deepEqual(await run([400, 100]), { type: 'image/png', size: [256, 256] });
  assert.deepEqual(drawn, [150, 0, 100, 100, 0, 0, 256, 256]);
  await run([100, 400]);
  assert.deepEqual(drawn, [0, 150, 100, 100, 0, 0, 256, 256]);
  await run([1, 1]);
  assert.deepEqual(drawn, [0, 0, 1, 1, 0, 0, 256, 256]);
});

test('a huge picture is refused before it is unpacked, a broken one with a clear message', async () => {
  await assert.rejects(run([30_000, 30_000]), /слишком большая/);
  await assert.rejects(run([10, 10], { size: 2e9 }), /слишком большая/);
  await assert.rejects(run(null), /Не удалось открыть картинку/);
  assert.equal(unpacked, 0);
});

test('a cut-off picture is refused, not drawn in part; an SVG is drawn although it cannot be unpacked', async (t) => {
  cut = true;
  t.after(() => { cut = false; });
  await assert.rejects(run([10, 10]), /Не удалось открыть картинку/);
  assert.equal((await run([10, 10], new Blob(['x'], { type: 'image/svg+xml' }))).type, 'image/png');
});

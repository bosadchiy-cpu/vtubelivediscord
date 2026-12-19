// Builds the webcam tracker worker and puts its runtime files into public/facelink (git-ignored;
// Vite copies public/ into dist/, which Tauri embeds in the installer).
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = new URL('../public/facelink/', import.meta.url);
await fs.mkdir(out, { recursive: true });

// MediaPipe loads its WASM loader with importScripts(), so the worker must be a classic script.
await build({
  root,
  configFile: false,
  publicDir: false,
  logLevel: 'warn',
  build: {
    outDir: fileURLToPath(out),
    emptyOutDir: false,
    minify: true,
    lib: { entry: fileURLToPath(new URL('../src/facelink/worker.js', import.meta.url)), formats: ['iife'], name: 'FaceLinkTracker', fileName: () => 'tracker.js' },
  },
});

// WebView2 always supports WASM SIMD, so the 9 MB non-SIMD fallback is not shipped.
for (const f of ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'])
  await fs.copyFile(new URL('../node_modules/@mediapipe/tasks-vision/wasm/' + f, import.meta.url), new URL(f, out));

const model = new URL('face_landmarker.task', out);
const PIN = '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff';
let data = await fs.readFile(model).catch(() => null);
if (!data) {
  const res = await fetch('https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task');
  if (!res.ok) throw new Error('Face Landmarker model download: HTTP ' + res.status);
  data = Buffer.from(await res.arrayBuffer());
}
if (createHash('sha256').update(data).digest('hex') !== PIN) {
  await fs.rm(model, { force: true });
  throw new Error('Face Landmarker model: SHA-256 mismatch');
}
await fs.writeFile(model, data);

// Hand tracking model (MediaPipe Hand Landmarker, float16), pinned the same way.
const hand = new URL('hand_landmarker.task', out);
const HAND_PIN = 'fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1';
let handData = await fs.readFile(hand).catch(() => null);
if (!handData) {
  const res = await fetch('https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task');
  if (!res.ok) throw new Error('Hand Landmarker model download: HTTP ' + res.status);
  handData = Buffer.from(await res.arrayBuffer());
}
if (createHash('sha256').update(handData).digest('hex') !== HAND_PIN) {
  await fs.rm(hand, { force: true });
  throw new Error('Hand Landmarker model: SHA-256 mismatch');
}
await fs.writeFile(hand, handData);
console.log('Face Link assets ready');

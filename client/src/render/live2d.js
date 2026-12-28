// Live2D renderer driven by VTube Studio parameter frames (see src-tauri/src/stream.rs).
// Cubism Core must be loaded before this module is imported (render/index.js does it).
import * as PIXI from 'pixi.js';
import { Live2DModel, Cubism4ModelSettings } from 'pixi-live2d-display/cubism4';
import { unzipSync, strFromU8 } from 'fflate';
import { DEFAULT_VIEW, speed } from './index.js';

// PixiJS refuses to start under our Content-Security-Policy (no eval), but only its own shaders need eval;
// Cubism draws with shaders of its own.
PIXI.ShaderSystem.prototype.systemCheck = () => {};

/** Turns the uploaded zip into a model3.json whose file references are blob: URLs. */
function settingsFromZip(bytes, urls) {
  const files = unzipSync(new Uint8Array(bytes));
  const jsonPath = Object.keys(files).find((p) => p.toLowerCase().endsWith('.model3.json'));
  if (!jsonPath) throw new Error('В архиве нет .model3.json');
  const dir = jsonPath.slice(0, jsonPath.lastIndexOf('/') + 1);
  const settings = JSON.parse(strFromU8(files[jsonPath]));
  const mime = (p) => (/\.png$/i.test(p) ? 'image/png' : /\.jpe?g$/i.test(p) ? 'image/jpeg' : /\.webp$/i.test(p) ? 'image/webp' : '');
  const swap = (v) => {
    if (typeof v === 'string') {
      const f = files[dir + v];
      if (!f) return v;
      const u = URL.createObjectURL(new Blob([f], { type: mime(v) }));
      urls.push(u);
      return u;
    }
    if (Array.isArray(v)) return v.map(swap);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]));
    return v;
  };
  settings.FileReferences = swap(settings.FileReferences);
  settings.url = 'model.model3.json';
  const s = new Cubism4ModelSettings(settings);
  s.resolveURL = (p) => p; // paths are already absolute blob: URLs; the library's resolver mangles them
  return s;
}

export async function createLive2d(canvas, bytes) {
  const app = new PIXI.Application({ view: canvas, backgroundAlpha: 0, antialias: true, autoStart: false, powerPreference: 'low-power' });
  const urls = [];
  const model = await Promise.resolve()
    .then(() => Live2DModel.from(settingsFromZip(bytes, urls), { autoInteract: false, autoUpdate: false }))
    .catch((e) => { urls.forEach(URL.revokeObjectURL); app.destroy(false, { children: true, texture: true, baseTexture: true }); throw e; }); // frees the WebGL context
  app.stage.addChild(model);

  const im = model.internalModel;
  const core = im.coreModel;
  // The stream already carries blink, breath and idle motion; local ones would double them.
  im.eyeBlink = undefined;
  im.breath = undefined;
  im.motionManager.stopAllMotions();
  im.motionManager.groups.idle = '__none__';

  const baseW = model.width, baseH = model.height;
  let params = [], ver = -1;
  let view = DEFAULT_VIEW, size = [1, 1], dpr = 0;
  // Sharp at any screen scale; the same limit of 8 million pixels as in vrm.js.
  function fit() {
    const [w, h] = size;
    dpr = devicePixelRatio;
    app.renderer.resolution = Math.min(dpr, 2, Math.sqrt(8e6 / (w * h)));
    app.renderer.resize(w, h);
  }
  function layout() {
    const [w, h] = size;
    const s = h / (baseH * view.h);
    model.scale.set(s);
    // model.position is its top-left corner; put the chosen model point at the canvas centre
    model.position.set(w / 2 - (baseW / 2 + view.cx * baseH) * s, h / 2 - (1 - view.cy) * baseH * s);
  }
  im.on('afterMotionUpdate', () => {
    for (const p of params) if (p.index >= 0) core.setParameterValueByIndex(p.index, p.value);
  });

  return {
    setSchema(s) {
      ver = s.v;
      params = (s.params ?? []).map(([id, min, max]) => {
        const index = core.getParameterIndex(id);
        return { index, min, span: max - min, speed: speed(id), value: index >= 0 ? core.getParameterValueByIndex(index) : 0, target: 0 };
      });
    },
    frame(buf) {
      const d = new DataView(buf);
      if (d.getUint8(0) !== 2 || d.getUint8(1) !== ver) return;
      for (let i = 0; i < params.length; i++) params[i].target = params[i].min + (d.getUint16(2 + i * 2, true) / 65535) * params[i].span;
    },
    render(dt) {
      if (devicePixelRatio !== dpr) fit(); // moved to a screen with another scale
      for (const p of params) p.value += (p.target - p.value) * (1 - Math.exp(-dt * p.speed));
      model.update(dt * 1000);
      app.renderer.render(app.stage);
    },
    resize(w, h) { size = [w, h]; fit(); layout(); },
    setView(v) { view = { ...DEFAULT_VIEW, ...v }; layout(); },
    dispose() {
      app.destroy(false, { children: true, texture: true, baseTexture: true });
      urls.forEach(URL.revokeObjectURL);
    },
  };
}

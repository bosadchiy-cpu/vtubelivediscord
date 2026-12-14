// Live2D Cubism Core is proprietary and not stored in git: fetch the official build on install.
// By using it you accept the Live2D Proprietary Software License Agreement.
import fs from 'node:fs';

const dest = new URL('../public/live2dcubismcore.min.js', import.meta.url);
if (fs.existsSync(dest)) process.exit(0);
const r = await fetch('https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js');
const text = await r.text();
if (!r.ok || !text.includes('Live2DCubismCore')) throw new Error(`Cubism Core download failed: HTTP ${r.status}`);
fs.writeFileSync(dest, text);
console.log('Live2D Cubism Core downloaded');

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('no style keeps the page composing at the full rate of the screen', () => {
  for (const f of ['src/style.css', 'index.html', 'overlay.html', 'obs.html']) assert.doesNotMatch(src(f), /animation[^;}]*infinite/, f);
  // The signal bars get a new width 10 times a second: a transition on them never ends.
  assert.doesNotMatch(src('src/style.css'), /\.progress i[^}]*(transition|animation)/);
});

// Just enough of a page for the tracking page to build itself.
const made = [];
class El {
  constructor(tag) { Object.assign(this, { tag, children: [], className: '', dataset: {}, css: {}, on: {}, options: [this], classList: { toggle() {} } }); made.push(this); }
  append(...k) { this.children.push(...k); }
  replaceChildren(...k) { this.children = k; }
  get style() { return this.css; }
  set style(text) {} // as in a page: the text does not replace the object
  setAttribute(k, v) { if (k.startsWith('data-')) this.dataset[k.slice(5)] = v; }
  addEventListener(type, f) { this.on[type] = f; }
  querySelector(tag) { return this.children.flatMap((c) => (c instanceof El ? [c.tag === tag ? c : c.querySelector(tag)] : [])).find(Boolean) ?? null; }
}
globalThis.document = { createElement: (tag) => new El(tag) };
globalThis.localStorage = {};
globalThis.window = globalThis;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { enumerateDevices: async () => [], addEventListener() {} } } });
globalThis.isTauri = true;

test('two quick clicks open one OBS window; a refused one is told and can be tried again', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] }); // the page looks once a second whether its window is visible
  const windows = ['main'], toasts = [], calls = [];
  let refuse = true, model = null; // no model yet: the preview has nothing to load
  const answers = {
    'plugin:window|get_all_windows': () => [...windows],
    'plugin:webview|create_webview_window': ({ options }) => { if (refuse) throw 'занято'; windows.push(options.label); },
  };
  globalThis.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
    transformCallback: () => 1,
    invoke: async (cmd, args) => { calls.push(cmd); await new Promise((r) => setTimeout(r, 5)); return answers[cmd]?.(args); },
  };
  const { trackingPage } = await import('../src/facelink/panel.js');
  trackingPage({ selModel: () => model, toast: (text) => toasts.push(text) });
  const click = made.find((e) => e.textContent === 'Окно для OBS' || e.children.includes('Окно для OBS')).on.click;
  model = { kind: 'vrm', hash: 'abc' };
  const settle = () => new Promise((r) => setTimeout(r, 100));
  click(); await settle();
  assert.deepEqual(toasts, ['Не удалось открыть окно: занято']);
  refuse = false;
  click(); click(); await settle();
  assert.deepEqual(windows, ['main', 'obs']);
  assert.equal(calls.at(-1), 'plugin:window|set_focus', 'the second click brings the first window forward');
});

test('the signals stand still while nobody sees them and are right again on return', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let minimised = false, worker;
  globalThis.__TAURI_INTERNALS__.invoke = async (cmd) => ({ 'plugin:window|get_all_windows': [], 'plugin:window|is_visible': true, 'plugin:window|is_minimized': minimised })[cmd];
  globalThis.Worker = class { constructor() { worker = this; } postMessage() {} terminate() {} };
  const look = async () => { t.mock.timers.tick(1000); await new Promise((r) => setTimeout(r, 20)); };
  const { trackingPage } = await import('../src/facelink/panel.js?again');
  const FL = await import('../src/facelink/index.js');
  made.length = 0;
  const open = () => trackingPage({ selModel: () => null, toast() {} }), root = open();
  root.isConnected = true;
  const joy = made.find((e) => e.dataset.k === 'joy'), mouth = made.find((e) => e.tag === 'output'), seen = () => [mouth.textContent, joy.querySelector('output').textContent, joy.querySelector('i').style.width];
  const face = (x) => worker.onmessage({ data: { ui: { mouth: x, scores: { joy: x } } } });
  const is = (p, why) => assert.deepEqual(seen(), [p, p, p], why);

  FL.startDemo();
  face(0.1); is('10%');
  minimised = true; await look();
  face(0.2); is('10%', 'minimised');
  minimised = false; await look(); is('20%', 'back');
  root.isConnected = false;
  face(0.3); is('20%', 'another page');
  open(); is('30%', 'the page is opened again');
  root.isConnected = true;
  minimised = true; await look();
  worker.onmessage({ data: { demoEnd: true } }); is('30%');
  minimised = false; await look(); is('0%', 'the tracking ended meanwhile');
});

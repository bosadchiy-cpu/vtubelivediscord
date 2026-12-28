// VRM renderer driven by VMC frames (see src-tauri/src/stream.rs for the wire format).
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { channels, poses, v3extra } from '../facelink/motion.js';
import { applyGaze, gazeRoute, isGaze, gazeKeys } from './gaze.js';
import { DEFAULT_VIEW, mouthShare, speed } from './index.js';

// VMC sends Unity HumanBodyBones names; VRM 1.0 renamed the thumb chain.
const THUMB = { ThumbProximal: 'ThumbMetacarpal', ThumbIntermediate: 'ThumbProximal' };
const boneName = (n) => {
  const m = n.match(/^(Left|Right)(Thumb\w+)$/);
  const s = m && THUMB[m[2]] ? m[1] + THUMB[m[2]] : n;
  return s[0].toLowerCase() + s.slice(1);
};
// VRM 0.x preset blendshape names -> three-vrm (VRM 1.0) expression names.
const PRESET = { a: 'aa', i: 'ih', u: 'ou', e: 'ee', o: 'oh', joy: 'happy', sorrow: 'sad', fun: 'relaxed', blink_l: 'blinkLeft', blink_r: 'blinkRight', lookup: 'lookUp', lookdown: 'lookDown', lookleft: 'lookLeft', lookright: 'lookRight' };
// ARKit (webcam tracker) -> standard expressions, used only when the model has no ARKit shape of that name.
// One source per target expression: several writers would overwrite each other every frame.
const ARKIT_FALLBACK = { JawOpen: ['aa'], EyeBlinkLeft: ['blinkLeft'], EyeBlinkRight: ['blinkRight'], MouthFunnel: ['ou'], JoyFull: ['happy'], AngryFull: ['angry'], SorrowFull: ['sad'], FunFull: ['relaxed'], SurprisedFull: ['surprised', 'Surprised'] };

export async function createVrm(canvas, bytes, maxTexture) {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setClearColor(0x000000, 0);
  const scene = new THREE.Scene();
  const light = new THREE.DirectionalLight(0xffffff, Math.PI);
  light.position.set(1, 1, 1);
  scene.add(light, new THREE.AmbientLight(0xffffff, 0.6));

  const loader = new GLTFLoader();
  loader.register((p) => new VRMLoaderPlugin(p));
  // A file that does not open must not keep its WebGL context: the browser allows only ~16.
  const fail = (e) => { renderer.dispose(); renderer.forceContextLoss(); throw e; };
  const gltf = await loader.parseAsync(bytes, '').catch(fail);
  const vrm = gltf.userData.vrm;
  if (!vrm) fail(new Error('Файл не содержит VRM-модель'));
  for (const s of new Set((await gltf.parser.getDependencies('texture')).map((t) => t?.source))) {
    const i = s?.data, k = maxTexture / Math.max(i?.width, i?.height);
    if (k < 1) {
      s.data = await createImageBitmap(i, { resizeWidth: Math.round(i.width * k), resizeHeight: Math.round(i.height * k), resizeQuality: 'high', premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      i.close();
    }
  }
  // Anisotropic filtering keeps texture-drawn lines (mouth, lashes) crisp at an angle.
  const aniso = renderer.capabilities.getMaxAnisotropy();
  vrm.scene.traverse((o) => [o.material].flat().forEach((m) => m && Object.values(m).forEach((t) => { if (t?.isTexture) t.anisotropy = aniso; })));
  VRMUtils.removeUnnecessaryVertices(gltf.scene);
  VRMUtils.combineSkeletons(gltf.scene);
  const v0 = vrm.meta.metaVersion === '0';
  if (v0) VRMUtils.rotateVRM0(vrm);
  const applier = vrm.lookAt?.applier;
  vrm.lookAt = null; // keep automatic look-at off, select one gaze source per schema
  const byName = new Map((vrm.expressionManager?.expressions ?? []).map((e) => [e.expressionName.toLowerCase(), e.expressionName]));
  const has = (n) => n && (vrm.expressionManager?.getExpression(n) ? n : byName.get(n.toLowerCase()));
  const resolve = (n) => has(n) || has(PRESET[n.toLowerCase()]) || ARKIT_FALLBACK[n]?.map(has).find(Boolean);
  const complete = gazeKeys.every(has);
  const eyeBones = ['leftEye', 'rightEye'].every((k) => vrm.humanoid.getNormalizedBoneNode(k));
  const canApply = !!applier && (applier.constructor.type === 'bone' ? eyeBones :
    ['lookLeft', 'lookRight', 'lookUp', 'lookDown'].every(has));
  const capabilities = {
    arkit: channels.filter(has).length,
    poses: poses.filter(resolve).length,
    v3: v3extra.filter(has).length,
    gaze: complete ? 'EyeLook' : canApply ? (applier.constructor.type === 'bone' ? 'кости глаз' : 'VRM LookAt') : 'ограничен',
  };
  // Wide-open eyes: scale the eye bones (they carry iris and highlight) so the pupils look smaller.
  // Models with their own IrisSmall shapes (Avatar_Link_v3) do it in the mesh, without touching the white.
  const eyeNodes = has('IrisSmallLeft') ? [] : ['leftEye', 'rightEye'].map((k) => vrm.humanoid.getRawBoneNode(k)).filter(Boolean);
  let wide = [];
  let route = 'none';
  const values = Object.fromEntries(gazeKeys.map((k) => [k, 0]));
  const canonical = new Map(gazeKeys.map((k) => [k.toLowerCase(), k]));
  vrm.scene.traverse((o) => { o.frustumCulled = false; });
  scene.add(vrm.scene);

  // Unity is left-handed; VRM0 in three faces -Z before rotateVRM0 (mirror Z), VRM1 faces +Z (mirror X).
  const conv = v0 ? (x, y, z, w) => [-x, -y, z, w] : (x, y, z, w) => [x, -y, -z, w];
  const convP = v0 ? (x, y, z) => [x, y, -z] : (x, y, z) => [-x, y, z];

  const camera = new THREE.PerspectiveCamera(20, 1, 0.1, 50);
  const box = new THREE.Box3().setFromObject(vrm.scene);
  const center = box.getCenter(new THREE.Vector3());
  const height = box.max.y - box.min.y;
  // Where the head is, in view units (model heights from the feet / from the centre): framing follows the
  // head instead of a fixed fraction of the height, so tall hair, ears or hats do not push the face away.
  const headNode = vrm.humanoid.getRawBoneNode('head');
  if (headNode) {
    vrm.scene.updateMatrixWorld(true);
    const p = headNode.getWorldPosition(new THREE.Vector3());
    capabilities.head = { cx: (p.x - center.x) / height, cy: (p.y - box.min.y) / height };
  }

  let bones = [], blends = [], ver = -1, hips = null;
  let view = DEFAULT_VIEW, size = [1, 1], dpr = 0;
  // 2x supersampling on top of MSAA (~16 samples per pixel): thin lines like the mouth stay smooth.
  // At most 8 million pixels, or a big window would overload a weak graphics card.
  function fit() {
    const [w, h] = size;
    dpr = devicePixelRatio;
    renderer.setDrawingBufferSize(w, h, Math.min(dpr * 2, 3, Math.sqrt(8e6 / (w * h))));
  }
  function layout() {
    camera.aspect = size[0] / size[1];
    const target = new THREE.Vector3(center.x + view.cx * height, box.min.y + view.cy * height, center.z);
    const dist = (height * view.h) / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    camera.position.set(target.x, target.y, target.z + dist);
    camera.lookAt(target);
    camera.updateProjectionMatrix();
  }
  const tv = new THREE.Vector3();
  let hipsTarget = null;

  const moves = (name) => {
    const out = new Map();
    for (const b of vrm.expressionManager?.getExpression(resolve(name))?.binds ?? []) for (const mesh of b.primitives ?? []) {
      const p = mesh.geometry.morphAttributes.position?.[b.index];
      if (!p) continue;
      if (!out.has(mesh)) out.set(mesh, new Float32Array(p.count * 3));
      const d = out.get(mesh);
      for (let i = 0; i < p.count; i++) { d[3 * i] += p.getX(i) * b.weight; d[3 * i + 1] += p.getY(i) * b.weight; d[3 * i + 2] += p.getZ(i) * b.weight; }
    }
    return out;
  };

  return {
    capabilities,
    /** { expression: how far it opens the mouth by itself }, see mouthShare. */
    mouths(names) {
      const jaw = moves('JawOpen');
      return Object.fromEntries(names.map((n) => [n, mouthShare(jaw, moves(n))]));
    },
    setSchema(s) {
      // A stream can switch senders mid-session. Release stale expressions and eye transforms.
      for (const b of blends) if (b.name) vrm.expressionManager.setValue(b.name, 0);
      if (route === 'lookAt') applier.applyYawPitch(0, 0);
      for (const b of bones) if (b.eye && b.node) b.node.quaternion.identity();
      for (const n of eyeNodes) n.scale.setScalar(1);
      for (const k of gazeKeys) values[k] = 0;
      const before = bones;
      route = gazeRoute(s.bones ?? [], s.blends ?? [], complete, canApply);
      ver = s.v;
      bones = (s.bones ?? []).map((n) => ({ eye: /^(left|right)eye$/i.test(n), node: vrm.humanoid.getNormalizedBoneNode(boneName(n)), target: new THREE.Quaternion() }));
      for (const b of before) if (b.node && !bones.some((n) => n.node === b.node)) b.node.quaternion.identity(); // nobody moves it any more
      hips = vrm.humanoid.getNormalizedBoneNode('hips');
      blends = (s.blends ?? []).map((n) => ({
        name: isGaze(n) && route !== 'shapes' ? null : resolve(n),
        key: route === 'lookAt' && canonical.get(n.toLowerCase()),
        speed: speed(n), value: 0, target: 0,
      }));
      wide = ['EyeWideLeft', 'EyeWideRight'].map((n) => blends[(s.blends ?? []).indexOf(n)]);
    },
    frame(buf) {
      const d = new DataView(buf);
      if (d.getUint8(0) !== 1 || d.getUint8(1) !== ver) return;
      hipsTarget = convP(d.getFloat32(2, true), d.getFloat32(6, true), d.getFloat32(10, true));
      let o = 14;
      for (const b of bones) {
        const q = conv(d.getInt16(o, true) / 32767, d.getInt16(o + 2, true) / 32767, d.getInt16(o + 4, true) / 32767, d.getInt16(o + 6, true) / 32767);
        b.target.set(...q).normalize();
        o += 8;
      }
      for (const b of blends) b.target = d.getUint8(o++) / 255;
    },
    render(dt) {
      if (devicePixelRatio !== dpr) fit(); // moved to a screen with another scale
      // Exponential smoothing hides network jitter at any render rate.
      const a = 1 - Math.exp(-dt * 25);
      for (const b of bones) if (b.node) b.node.quaternion.slerp(b.target, a);
      // (0,0,0) = the sender gave no hips position (webcam tracker): keep the model's own rest height.
      if (hips && hipsTarget && hipsTarget.some((v) => v !== 0)) hips.position.lerp(tv.set(...hipsTarget), a);
      for (const b of blends) {
        b.value += (b.target - b.value) * (1 - Math.exp(-dt * b.speed));
        if (b.name) vrm.expressionManager.setValue(b.name, b.value);
        if (b.key) values[b.key] = b.value;
      }
      if (route === 'lookAt') applyGaze(applier, values);
      if (eyeNodes.length === 2) eyeNodes.forEach((n, i) => n.scale.setScalar(1 - 0.22 * (wide[i]?.value ?? 0)));
      vrm.update(dt);
      renderer.render(scene, camera);
    },
    resize(w, h) { size = [w, h]; fit(); layout(); },
    setView(v) { view = { ...DEFAULT_VIEW, ...v }; layout(); },
    dispose() {
      VRMUtils.deepDispose(vrm.scene);
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

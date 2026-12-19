// Canonical names in the stream. VRM custom expression names are case-sensitive.
export const gazeKeys = ['OutLeft', 'InRight', 'InLeft', 'OutRight', 'UpLeft', 'UpRight', 'DownLeft', 'DownRight']
  .map((key) => 'EyeLook' + key);
const gaze = new Set(gazeKeys.map((key) => key.toLowerCase()));
export const isGaze = (key) => gaze.has(key.toLowerCase());
export function gazeRoute(bones, names, complete, canApply) {
  if (!names.some(isGaze)) return 'none';
  if (bones.some((n) => /^(left|right)eye$/i.test(n)) ||
      names.some((n) => /^look(left|right|up|down)$/i.test(n))) return 'external';
  return complete || !canApply ? 'shapes' : 'lookAt';
}

// three-vrm uses degrees of target direction. The applier maps them to the
// model's own rotation limits (or to its standard VRM look expressions).
export function applyGaze(applier, v) {
  const x = (v.EyeLookOutLeft + v.EyeLookInRight - v.EyeLookInLeft - v.EyeLookOutRight) / 2;
  const y = (v.EyeLookDownLeft + v.EyeLookDownRight - v.EyeLookUpLeft - v.EyeLookUpRight) / 2;
  applier.applyYawPitch(90 * x, 90 * y);
}

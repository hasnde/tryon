// Crude scene-light matching so the garment's brightness/colour cast roughly fits the room.
// Pure: takes a small RGBA frame (e.g. 32x18) and returns a gain and a colour tint.
// This does not model direction, shadows or highlights. It only avoids a studio-bright
// garment glowing in a dim room (or looking grey in a bright one).

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function estimateLighting(rgba, w, h) {
  let r = 0;
  let g = 0;
  let b = 0;
  const n = w * h;
  for (let i = 0; i < n; i++) {
    r += rgba[i * 4];
    g += rgba[i * 4 + 1];
    b += rgba[i * 4 + 2];
  }
  r /= n;
  g /= n;
  b /= n;
  const Y = 0.2126 * r + 0.7152 * g + 0.0722 * b; // 0..255
  const gain = clamp(0.45 + (0.9 * Y) / 255, 0.55, 1.12);
  const mean = (r + g + b) / 3 || 1;
  const tint = [r, g, b].map((c) => clamp(1 + 0.5 * (c / mean - 1), 0.88, 1.12));
  return { gain, tint, luminance: Y };
}

/** Exponential smoothing so exposure flicker does not make the garment pulse. */
export function smoothLighting(prev, next, a = 0.1) {
  if (!prev) return next;
  return {
    gain: prev.gain + (next.gain - prev.gain) * a,
    tint: prev.tint.map((v, i) => v + (next.tint[i] - v) * a),
    luminance: prev.luminance + (next.luminance - prev.luminance) * a,
  };
}

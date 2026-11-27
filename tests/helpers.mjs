// Shared synthetic fixtures for tests (no browser, no model needed).
import { LM, DEG } from '../src/engine/fit.js';

export const FRAME = { width: 1280, height: 720 };

/** 33 landmarks for a person facing the camera; pixel inputs converted to normalized coordinates. */
export function pose({
  cx = 640,
  cy = 250,
  sw = 260,
  hipDrop = 330,
  rollDeg = 0,
  hipsVisible = true,
  frame = FRAME,
  armsUp = false,
  armAngleDeg = null, // upper-arm angle from straight down (positive = outward), overrides armsUp
  elbowBendDeg = 0, // forearm bends further outward/up by this much
  upperScale = 1, // multiplies the upper-arm length (short upper arm => sleeve reaches past the elbow)
} = {}) {
  const lm = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0 }));
  const set = (i, px, py, v = 0.99) => (lm[i] = { x: px / frame.width, y: py / frame.height, z: 0, visibility: v });
  const r = rollDeg * DEG;
  const ux = Math.cos(r);
  const uy = Math.sin(r);
  const dx = -uy;
  const dy = ux;
  const sL = { x: cx + (ux * sw) / 2, y: cy + (uy * sw) / 2 };
  const sR = { x: cx - (ux * sw) / 2, y: cy - (uy * sw) / 2 };
  set(LM.LEFT_SHOULDER, sL.x, sL.y);
  set(LM.RIGHT_SHOULDER, sR.x, sR.y);
  const hw = sw * 0.8;
  const hx = cx + dx * hipDrop;
  const hy = cy + dy * hipDrop;
  set(LM.LEFT_HIP, hx + (ux * hw) / 2, hy + (uy * hw) / 2, hipsVisible ? 0.99 : 0.1);
  set(LM.RIGHT_HIP, hx - (ux * hw) / 2, hy - (uy * hw) / 2, hipsVisible ? 0.99 : 0.1);

  const ang = armAngleDeg ?? (armsUp ? 120 : 8);
  const upperLen = sw * 0.75 * upperScale;
  const foreLen = sw * 0.7;
  // direction measured from "down" (screen +y), positive turns outward (away from the body centre)
  const dir = (deg, side) => ({ x: side * Math.sin(deg * DEG), y: Math.cos(deg * DEG) });
  for (const [side, S, E_, W_] of [
    [+1, sL, LM.LEFT_ELBOW, LM.LEFT_WRIST],
    [-1, sR, LM.RIGHT_ELBOW, LM.RIGHT_WRIST],
  ]) {
    const d1 = dir(ang, side);
    const e = { x: S.x + d1.x * upperLen, y: S.y + d1.y * upperLen };
    const d2 = dir(ang + elbowBendDeg, side);
    const w = { x: e.x + d2.x * foreLen, y: e.y + d2.y * foreLen };
    set(E_, e.x, e.y);
    set(W_, w.x, w.y);
  }
  return lm;
}

/** Synthetic flat T-shirt (RGBA): body x 130..470 (340 wide), sleeves out to x 15..585 above y=262. */
export function makeShirt({ W = 600, H = 640, bg = null, logo = false, sleeves = true, hood = false, sleeveOut = 115, sleeveBottom = 262 } = {}) {
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) {
    const i = p * 4;
    if (bg) [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]] = [bg[0], bg[1], bg[2], 255];
  }
  const fill = (x, y, c) => {
    const i = (y * W + x) * 4;
    [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]] = [...c, 255];
  };
  const shirt = [50, 110, 200];
  for (let y = 40; y < 600; y++) {
    const x0 = y < sleeveBottom && sleeves ? 130 - sleeveOut : 130;
    const x1 = y < sleeveBottom && sleeves ? 470 + sleeveOut : 470;
    for (let x = x0; x < x1; x++) {
      if (y < 110 && x > 240 && x < 360) continue;
      fill(x, y, shirt);
    }
  }
  if (hood) for (let y = 5; y < 40; y++) for (let x = 230; x < 370; x++) fill(x, y, [40, 90, 170]);
  if (logo) for (let y = 300; y < 400; y++) for (let x = 250; x < 350; x++) fill(x, y, [236, 236, 238]);
  return { rgba, W, H };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLASS,
  downsampleCategories,
  classAlpha,
  dilate,
  erode,
  maskBounds,
  safeBackground,
  medianColor,
  meanLuma,
  inpaintDiffuse,
  bodyZones,
} from '../src/engine/maskops.js';
import { measureBody } from '../src/engine/fit.js';
import { triangleAffine } from '../src/engine/clothRender.js';
import { FRAME, pose } from './helpers.mjs';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} expected ${b} ±${eps}, got ${a}`);

test('downsampleCategories keeps class labels (no interpolation) and maps coordinates', () => {
  const w = 8;
  const h = 4;
  const src = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) src[y * w + x] = x < 4 ? CLASS.CLOTHES : CLASS.BACKGROUND;
  const d = downsampleCategories(src, w, h, 4, 2);
  assert.deepEqual(Array.from(d), [4, 4, 0, 0, 4, 4, 0, 0]);
  assert.ok(d.every((v) => v === 0 || v === 4));
});

test('classAlpha selects the requested classes only', () => {
  const cat = Uint8Array.from([0, 1, 2, 3, 4, 5]);
  assert.deepEqual(Array.from(classAlpha(cat, [CLASS.CLOTHES])), [0, 0, 0, 0, 255, 0]);
  assert.deepEqual(Array.from(classAlpha(cat, [CLASS.HAIR, CLASS.FACE_SKIN])), [0, 255, 0, 255, 0, 0]);
});

test('dilate grows a blob by exactly r pixels (box) and handles borders', () => {
  const w = 11;
  const h = 11;
  const m = new Uint8Array(w * h);
  m[5 * w + 5] = 255;
  const d = dilate(m, w, h, 2);
  let count = 0;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const inside = Math.abs(x - 5) <= 2 && Math.abs(y - 5) <= 2;
      assert.equal(d[y * w + x] !== 0, inside, `(${x},${y})`);
      if (d[y * w + x]) count++;
    }
  assert.equal(count, 25);
  const corner = new Uint8Array(w * h);
  corner[0] = 255;
  assert.equal(dilate(corner, w, h, 1).filter(Boolean).length, 4);
  assert.deepEqual(Array.from(dilate(m, w, h, 0)), Array.from(m));
});

test('erode shrinks a blob by r pixels and removes 1px specks', () => {
  const w = 12;
  const h = 12;
  const m = new Uint8Array(w * h);
  for (let y = 3; y < 9; y++) for (let x = 3; x < 9; x++) m[y * w + x] = 255; // 6x6 block
  m[0] = 255; // speck
  const e = erode(m, w, h, 1);
  assert.equal(e.filter(Boolean).length, 16); // 4x4 core
  assert.equal(e[0], 0);
});

test('arm capsules start below the shoulder joint (shoulder cap is not painted as skin)', () => {
  const body = measureBody(pose(), FRAME);
  const z = bodyZones(body);
  const upperLeft = z.armCapsules[0];
  assert.ok(Math.hypot(upperLeft.a.x - body.leftShoulder.x, upperLeft.a.y - body.leftShoulder.y) > 0.2 * body.shoulderWidth);
});

test('safeBackground excludes the person and a margin around them', () => {
  const w = 20;
  const h = 10;
  const cat = new Uint8Array(w * h);
  for (let y = 3; y < 7; y++) for (let x = 8; x < 12; x++) cat[y * w + x] = CLASS.CLOTHES;
  const safe = safeBackground(cat, w, h, 2);
  assert.equal(safe[5 * w + 10], 0); // person
  assert.equal(safe[5 * w + 13], 0); // within the margin
  assert.equal(safe[5 * w + 14], 255); // beyond it
  assert.equal(safe[0], 255);
});

test('medianColor / meanLuma', () => {
  const rgba = new Uint8ClampedArray(4 * 4);
  for (let i = 0; i < 4; i++) rgba.set([200 + i, 100, 50, 255], i * 4);
  const mask = Uint8Array.from([255, 255, 255, 0]);
  assert.deepEqual(medianColor(rgba, mask, 3), [201, 100, 50]);
  assert.equal(medianColor(rgba, mask, 10), null);
  const white = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]);
  near(meanLuma(white, Uint8Array.from([255, 255])), 0.5, 1e-9);
  assert.equal(meanLuma(white, Uint8Array.from([0, 0])), null);
});

test('inpaintDiffuse fills a hole from its surroundings and reports the impossible case', () => {
  const w = 12;
  const h = 12;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const known = new Uint8Array(w * h).fill(1);
  for (let i = 0; i < w * h; i++) rgba.set([100, 150, 200, 255], i * 4);
  for (let y = 4; y < 8; y++)
    for (let x = 4; x < 8; x++) {
      known[y * w + x] = 0;
      rgba.set([0, 0, 0, 255], (y * w + x) * 4);
    }
  assert.equal(inpaintDiffuse(rgba, known, w, h), 0);
  for (let y = 4; y < 8; y++) for (let x = 4; x < 8; x++) assert.deepEqual(Array.from(rgba.slice((y * w + x) * 4, (y * w + x) * 4 + 3)), [100, 150, 200]);
  assert.equal(inpaintDiffuse(new Uint8ClampedArray(16), new Uint8Array(4), 2, 2), 4);
});

test('bodyZones: arm capsules follow the landmarks and scale with shoulder width', () => {
  const small = bodyZones(measureBody(pose({ sw: 130 }), FRAME));
  const big = bodyZones(measureBody(pose({ sw: 260 }), FRAME));
  assert.equal(big.armCapsules.length, 4); // upper arm + forearm per side
  assert.equal(big.handZones.length, 2);
  near(big.armCapsules[0].r / small.armCapsules[0].r, 2, 1e-9);
  near(big.handZones[0].r / small.handZones[0].r, 2, 1e-9);
  assert.equal(big.chest.length, 6);
});

test('bodyZones: forearm-in-front zones only for sleeves that leave the forearm bare', () => {
  const body = measureBody(pose(), FRAME);
  assert.equal(bodyZones(body, [true, true]).forearmZones.length, 2);
  assert.equal(bodyZones(body, [true, false]).forearmZones.length, 1);
  assert.equal(bodyZones(body, [false, false]).forearmZones.length, 0);
  assert.equal(bodyZones(body, [false, false]).handZones.length, 2); // hands always stay in front
});

test('bodyZones: invisible arms produce no arm/hand zones (own sleeves then fall back to background)', () => {
  const lm = pose();
  for (const i of [13, 14, 15, 16]) lm[i].visibility = 0.1;
  const z = bodyZones(measureBody(lm, FRAME));
  assert.equal(z.armCapsules.length, 0);
  assert.equal(z.handZones.length, 0);
});

test('triangleAffine maps the source triangle exactly onto the destination triangle', () => {
  const m = triangleAffine(0, 0, 10, 0, 0, 10, 100, 50, 130, 60, 90, 80);
  const map = (x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  for (const [s, d] of [
    [[0, 0], [100, 50]],
    [[10, 0], [130, 60]],
    [[0, 10], [90, 80]],
  ]) {
    const r = map(...s);
    near(r[0], d[0], 1e-9);
    near(r[1], d[1], 1e-9);
  }
  assert.equal(triangleAffine(0, 0, 1, 1, 2, 2, 0, 0, 1, 0, 0, 1), null); // degenerate source
});

test('maskBounds returns the tight exclusive box, or null for an empty mask', () => {
  const w = 10;
  const h = 8;
  const m = new Uint8Array(w * h);
  m[2 * w + 3] = 255;
  m[5 * w + 7] = 255;
  assert.deepEqual(maskBounds(m, w, h), { x0: 3, y0: 2, x1: 8, y1: 6 });
  assert.equal(maskBounds(new Uint8Array(w * h), w, h), null);
});

import { inpaintRows } from '../src/engine/maskops.js';
test('inpaintRows keeps horizontal structure and fills every pixel', () => {
  const w = 20, h = 24;
  const img = new Uint8ClampedArray(w * h * 4);
  const known = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    const stripe = Math.floor(y / 6) % 2 ? 200 : 60; // blinds, 6 rows thick
    img[p * 4] = img[p * 4 + 1] = img[p * 4 + 2] = stripe;
    img[p * 4 + 3] = 255;
    known[p] = x < 5 || x > 14 ? 1 : 0;
    if (!known[p]) img[p * 4] = img[p * 4 + 1] = img[p * 4 + 2] = 0;
  }
  inpaintRows(img, known, w, h);
  // interior rows keep their stripe brightness (±smoothing), nothing stays black
  for (let x = 6; x < 14; x++) {
    assert.ok(img[(3 * w + x) * 4] > 40 && img[(3 * w + x) * 4] < 90, 'dark band stays dark');
    assert.ok(img[(9 * w + x) * 4] > 170, 'light band stays light');
  }
});

import { smoothMask } from '../src/engine/maskops.js';
test('smoothMask softens a staircase edge but keeps a 2-cell finger above 50%', () => {
  const w = 12, h = 12;
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 5; x < 7; x++) m[y * w + x] = 255; // 2-wide bar
  const s = smoothMask(m, w, h);
  assert.ok(s[6 * w + 5] > 128 && s[6 * w + 6] > 128);
  assert.ok(s[6 * w + 3] < 40 && s[6 * w + 8] < 40);
});

import { keepLargestBlobs, closeMask } from '../src/engine/maskops.js';
test('keepLargestBlobs drops isolated specks, closeMask fills a 1-cell slit', () => {
  const w = 20, h = 20;
  const m = new Uint8Array(w * h);
  for (let y = 4; y < 16; y++) for (let x = 4; x < 16; x++) m[y * w + x] = 255;
  m[1 * w + 1] = 255; m[1 * w + 2] = 255; // speck
  const k = keepLargestBlobs(m, w, h, 0.2);
  assert.equal(k[1 * w + 1], 0);
  assert.equal(k[8 * w + 8], 255);
  const s = new Uint8Array(w * h);
  for (let y = 4; y < 16; y++) for (let x = 4; x < 16; x++) if (x !== 9) s[y * w + x] = 255; // slit at x=9
  assert.equal(closeMask(s, w, h, 1)[8 * w + 9], 255);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { splitViews, cutNeckOpening, prepareGarment } from '../src/engine/garment.js';
import { buildCollar } from '../src/engine/collar.js';
import { makeShirt } from './helpers.mjs';

/** closed-neck shirt: the helper's neck gap is filled in, like a crew-neck product photo */
function closedShirt() {
  const s = makeShirt();
  for (let y = 40; y < 110; y++) for (let x = 240; x < 360; x++) {
    const i = (y * s.W + x) * 4;
    [s.rgba[i], s.rgba[i + 1], s.rgba[i + 2], s.rgba[i + 3]] = [50, 110, 200, 255];
  }
  return s;
}

function stack(a, b, gap = 60) {
  const W = a.W, H = a.H + gap + b.H;
  const out = new Uint8ClampedArray(W * H * 4);
  out.set(a.rgba, 0);
  out.set(b.rgba, (a.H + gap) * W * 4);
  return { rgba: out, W, H };
}

test('splitViews finds a stacked front and back and crops them', () => {
  const front = closedShirt();
  const back = closedShirt();
  const img = stack(front, back);
  const r = splitViews(img.rgba, img.W, img.H);
  assert.ok(r, 'two garments found');
  assert.equal(r.layout, 'stacked');
  assert.equal(r.views.length, 2);
  assert.ok(r.views[0].box.y < r.views[1].box.y, 'top view first');
  for (const v of r.views) {
    assert.ok(v.width > 500 && v.height > 500);
    const p = prepareGarment(v.rgba, v.width, v.height);
    assert.ok(p.info.bodyWidth > 300);
  }
});

test('splitViews returns null for one garment (a logo is not a second garment)', () => {
  const s = makeShirt({ logo: true });
  assert.equal(splitViews(s.rgba, s.W, s.H), null);
});

test('a closed neckline gets a real opening that the collar code recognises', () => {
  const s = closedShirt();
  const p = prepareGarment(s.rgba, s.W, s.H);
  assert.equal(buildCollar(p.rgba, p.width, p.height, p.info), null, 'closed before');
  assert.ok(cutNeckOpening(p.rgba, p.width, p.height, p.info));
  const c = buildCollar(p.rgba, p.width, p.height, p.info);
  assert.ok(c, 'open after');
  assert.ok(c.neck.right - c.neck.left > 0.15 * p.info.bodyWidth);
});

import { fillArmpits } from '../src/engine/garment.js';
test('fillArmpits closes the notch under a sleeve', () => {
  const w = 200, h = 200;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const px = (x, y) => { const i = (y * w + x) * 4; rgba[i] = 200; rgba[i + 1] = 200; rgba[i + 2] = 200; rgba[i + 3] = 255; };
  for (let y = 40; y < 190; y++) for (let x = 70; x < 130; x++) px(x, y); // torso
  for (let y = 40; y < 70; y++) for (let x = 20; x < 70; x++) px(x, y); // left sleeve
  for (let y = 40; y < 70; y++) for (let x = 130; x < 180; x++) px(x, y); // right sleeve
  const info = { bodyMidX: 100, bodyWidth: 60, shoulderY: 40, hemY: 189 };
  const before = rgba[(72 * w + 62) * 4 + 3];
  const n = fillArmpits(rgba, w, h, info);
  assert.equal(before, 0);
  assert.ok(n > 100);
  assert.equal(rgba[(72 * w + 62) * 4 + 3], 255); // under the sleeve next to the torso is now cloth
  assert.equal(rgba[(150 * w + 30) * 4 + 3], 0); // far from the body stays empty
});

import { removeBackground } from '../src/engine/garment.js';
test('removeBackground clears the pocket between a long sleeve and the body', () => {
  const w = 200, h = 200;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = 245; rgba[i * 4 + 3] = 255; }
  const dark = (x, y) => { const i = (y * w + x) * 4; rgba[i] = 60; rgba[i + 1] = 70; rgba[i + 2] = 90; };
  for (let y = 20; y < 190; y++) for (let x = 70; x < 130; x++) dark(x, y); // body
  for (let y = 20; y < 40; y++) for (let x = 20; x < 180; x++) dark(x, y); // shoulders/arms across
  for (let y = 20; y < 150; y++) for (let x = 20; x < 40; x++) dark(x, y); // left long sleeve down
  for (let y = 20; y < 150; y++) for (let x = 160; x < 180; x++) dark(x, y); // right long sleeve down
  removeBackground(rgba, w, h);
  assert.equal(rgba[(100 * w + 55) * 4 + 3], 0); // enclosed pocket under the arm is now transparent
  assert.equal(rgba[(100 * w + 100) * 4 + 3], 255); // body kept
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareGarment } from '../src/engine/garment.js';
import { detectNeckOpening, buildCollar } from '../src/engine/collar.js';
import { makeShirt } from './helpers.mjs';

const prep = (opts) => {
  const { rgba, W, H } = makeShirt(opts);
  return prepareGarment(rgba, W, H);
};
const px = (a, w, x, y) => Array.from(a.slice((y * w + x) * 4, (y * w + x) * 4 + 4));
// collar textures have padTop extra rows on top; originals do not
const P = (c, a, w, x, y) => px(a, w, x, y + c.padTop);

test('detects the neck opening of a T-shirt and builds back/front/union textures', () => {
  const g = prep();
  const nk = detectNeckOpening(g.rgba, g.width, g.height, g.info);
  assert.ok(nk, 'neck found');
  // synthetic shirt: opening x 240..360 (120 wide), y 40..110 (70 tall)
  assert.ok(Math.abs(nk.right - nk.left + 1 - 119) <= 4, `width ${nk.right - nk.left + 1}`);
  assert.ok(Math.abs(nk.count - 119 * 70) < 0.06 * 119 * 70, `count ${nk.count}`);

  const c = buildCollar(g.rgba, g.width, g.height, g.info);
  const ox = g.info.cropOffset.x;
  const oy = g.info.cropOffset.y;
  const cx = 300 - ox;
  const cy = 80 - oy; // inside the opening
  // front stays transparent in the opening, back is opaque there, union is opaque
  assert.equal(P(c, c.front, c.width, cx, cy)[3], 0);
  assert.equal(P(c, c.back, c.width, cx, cy)[3], 255);
  assert.equal(P(c, c.union, c.width, cx, cy)[3], 255);
  // inside back is darker than the shirt fabric
  const back = P(c, c.back, c.width, cx, cy);
  const fabric = px(g.rgba, g.width, 150 - ox, 300 - oy);
  assert.ok(back[2] < fabric[2] * 0.8, `back ${back} vs fabric ${fabric}`);
  // below the garment's top edge, back pixels exist only inside the neck opening (above it is the rising band)
  let outside = 0;
  for (let p = 0; p < c.width * c.height; p++) {
    if (!c.back[p * 4 + 3]) continue;
    const y = Math.floor(p / c.width);
    if (y < c.neck.top) continue; // the rise
    const x = p % c.width;
    if (!nk.mask[(y - c.padTop) * g.width + x]) outside++;
  }
  assert.equal(outside, 0);
});

test('front gets a dark rim right at the neckline edge and a highlight just outside it', () => {
  const g = prep();
  const c = buildCollar(g.rgba, g.width, g.height, g.info);
  const ox = g.info.cropOffset.x;
  const oy = g.info.cropOffset.y;
  const edgeY = 110 - oy; // first fabric row under the collar edge (opening is rows 40..109)
  const edge = P(c, c.front, c.width, 300 - ox, edgeY);
  const far = px(g.rgba, g.width, 300 - ox, 200 - oy);
  const orig = px(g.rgba, g.width, 300 - ox, edgeY);
  assert.ok(edge[2] < orig[2] * 0.85, `rim darker: ${edge} vs ${orig}`);
  const hiY = edgeY + 4; // rim is 4 px thick (0.013 * 340), so row +4 is the first highlight row
  const hi = P(c, c.front, c.width, 300 - ox, hiY);
  assert.ok(hi[2] > px(g.rgba, g.width, 300 - ox, hiY)[2], 'highlight outside the band');
  assert.deepEqual(P(c, c.front, c.width, 300 - ox, 200 - oy), far); // untouched far away
});

test('mesh union covers the opening; front alone does not', () => {
  const g = prep();
  const c = buildCollar(g.rgba, g.width, g.height, g.info);
  const ox = g.info.cropOffset.x;
  const oy = g.info.cropOffset.y;
  assert.equal(px(g.rgba, g.width, 300 - ox, 70 - oy)[3], 0);
  assert.equal(P(c, c.union, c.width, 300 - ox, 70 - oy)[3], 255);
});

test('closed neckline or hooded garment: no collar synthesised', () => {
  const closed = makeShirt();
  for (let y = 40; y < 110; y++) for (let x = 240; x < 360; x++) closed.rgba.set([50, 110, 200, 255], (y * closed.W + x) * 4);
  const g = prepareGarment(closed.rgba, closed.W, closed.H);
  assert.equal(buildCollar(g.rgba, g.width, g.height, g.info), null);
  const hood = prep({ hood: true });
  assert.equal(buildCollar(hood.rgba, hood.width, hood.height, hood.info), null);
});

test('input texture is not modified', () => {
  const g = prep();
  const before = Uint8ClampedArray.from(g.rgba);
  buildCollar(g.rgba, g.width, g.height, g.info);
  assert.deepEqual(g.rgba, before);
});

test('back neckband rises above the shoulder line, and info is shifted to match the padded textures', () => {
  const g = prep();
  const c = buildCollar(g.rgba, g.width, g.height, g.info);
  assert.equal(c.height, g.height + c.padTop);
  assert.equal(c.info.shoulderY, g.info.shoulderY + c.padTop);
  assert.equal(c.info.bbox.y, g.info.bbox.y + c.padTop);
  assert.equal(c.info.bodyMidX, g.info.bodyMidX);
  const cx = Math.round(g.info.bodyMidX);
  // above the garment's top edge (padded rows) the centre column has back-neckband pixels, none on the front
  const rows = [];
  for (let y = 0; y < c.padTop; y++) rows.push(c.back[(y * c.width + cx) * 4 + 3]);
  assert.ok(rows.some((a) => a === 255), 'rises above the top');
  assert.ok(rows.length && c.front.slice(0, c.padTop * c.width * 4).every((v, i) => i % 4 !== 3 || v === 0), 'front untouched above');
  // not in the corners of the neck span: the band is curved (shorter toward the sides)
  const left = Math.round(c.neck.left);
  let cornerRise = 0;
  let centreRise = 0;
  for (let y = 0; y < c.padTop; y++) {
    if (c.back[(y * c.width + left) * 4 + 3]) cornerRise++;
    if (c.back[(y * c.width + cx) * 4 + 3]) centreRise++;
  }
  assert.ok(centreRise > cornerRise, `centre ${centreRise} vs corner ${cornerRise}`);
});

import { cutNeckOpening, detectNeckOpening as detect2 } from '../src/engine/collar.js';
import { analyzeGarment as analyze2 } from '../src/engine/garment.js';

test('cutNeckOpening: a closed crew neck gets a real, detectable opening; an open one is left alone', () => {
  const W = 400, H = 420, rgba = new Uint8ClampedArray(W * H * 4);
  const fill = (x0, y0, x1, y1) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) rgba.set([180, 180, 180, 255], (y * W + x) * 4); };
  fill(110, 30, 290, 400); // torso, closed top
  fill(20, 70, 380, 160); // sleeves
  const info = analyze2(rgba, W, H);
  const cut = cutNeckOpening(rgba, W, H, info);
  assert.ok(cut && cut.cut > 500, 'opening was cut');
  assert.ok(rgba[(info.bbox.y * W + Math.round(info.bodyMidX)) * 4 + 3] === 0, 'centre top is now transparent');
  assert.ok(rgba[(info.bbox.y * W + 112) * 4 + 3] === 255, 'shoulder tops are untouched');
  assert.ok(detect2(rgba, W, H, info), 'collar code now recognises the neck opening');
  assert.equal(cutNeckOpening(rgba, W, H, info), null, 'second call: already open');
});

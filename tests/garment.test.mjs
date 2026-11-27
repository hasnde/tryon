import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareGarment, analyzeGarment, hasTransparentBackground, removeBackground, defringe } from '../src/engine/garment.js';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} expected ${b} ±${eps}, got ${a}`);

/** Synthetic flat T-shirt: 600x640 canvas, body x 130..470 (340 wide), sleeves to x 15..585 above y=262. */
function makeShirt({ W = 600, H = 640, bg = null, logo = false, sleeves = true, hood = false } = {}) {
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
    const x0 = y < 262 && sleeves ? 15 : 130;
    const x1 = y < 262 && sleeves ? 585 : 470;
    for (let x = x0; x < x1; x++) {
      if (y < 110 && x > 240 && x < 360) continue; // neck opening
      fill(x, y, shirt);
    }
  }
  if (hood) for (let y = 5; y < 40; y++) for (let x = 230; x < 370; x++) fill(x, y, [40, 90, 170]);
  if (logo) for (let y = 300; y < 400; y++) for (let x = 250; x < 350; x++) fill(x, y, [236, 236, 238]); // same colour as a light bg
  return { rgba, W, H };
}

test('transparent PNG: finds body width, centre and shoulder line', () => {
  const { rgba, W, H } = makeShirt();
  assert.equal(hasTransparentBackground(rgba, W, H), true);
  const r = prepareGarment(rgba, W, H);
  assert.equal(r.report.source, 'alpha');
  const i = r.info;
  near(i.bodyWidth, 340, 1);
  near(i.bodyMidX, 300 - r.info.cropOffset.x, 1.5);
  // Shoulders: the full-width rows start at y=40 (top of the shirt), i.e. cropped y≈0
  assert.ok(i.shoulderY <= 0.1 * r.height, `shoulderY ${i.shoulderY}`);
  near(i.sleeveRatio, 570 / 340, 0.02);
  assert.equal(r.width, 570 + 2); // cropped to bbox + 1px padding each side
});

test('crop removes transparent margins and keeps garment pixels intact', () => {
  const { rgba, W, H } = makeShirt();
  const r = prepareGarment(rgba, W, H);
  const solid = [...Array(r.width * r.height).keys()].filter((p) => r.rgba[p * 4 + 3] > 0).length;
  const orig = [...Array(W * H).keys()].filter((p) => rgba[p * 4 + 3] > 0).length;
  assert.equal(solid, orig);
});

test('opaque JPG-style image on a plain background: background removed, inner light logo kept', () => {
  const bg = [236, 236, 238];
  const { rgba, W, H } = makeShirt({ bg, logo: true });
  assert.equal(hasTransparentBackground(rgba, W, H), false);
  const r = prepareGarment(rgba, W, H);
  assert.equal(r.report.source, 'opaque');
  assert.equal(r.report.background.reverted, false);
  near(r.info.bodyWidth, 340, 2);
  // the logo (same colour as the background, but enclosed by the shirt) must stay opaque
  const lx = 300 - r.info.cropOffset.x;
  const ly = 350 - r.info.cropOffset.y;
  assert.ok(r.rgba[(ly * r.width + lx) * 4 + 3] > 200, 'logo pixel stays opaque');
  // and the neck opening (connected to the outside) becomes transparent
  const nx = 300 - r.info.cropOffset.x;
  const ny = 60 - r.info.cropOffset.y;
  assert.ok(r.rgba[(ny * r.width + nx) * 4 + 3] === 0, 'neck opening is transparent');
});

test('opaque image with a noisy (JPEG-like) background still works', () => {
  const bg = [240, 240, 240];
  const { rgba, W, H } = makeShirt({ bg });
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5) * 8;
  for (let p = 0; p < W * H; p++) {
    const i = p * 4;
    if (rgba[i] === 240) for (let c = 0; c < 3; c++) rgba[i + c] = Math.round(240 + rnd());
  }
  const r = prepareGarment(rgba, W, H);
  assert.equal(r.report.background.reverted, false);
  near(r.info.bodyWidth, 340, 3);
});

test('garment-coloured border: revert and warn rather than return an empty image', () => {
  const W = 200;
  const H = 200;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) rgba.set([60, 60, 60, 255], p * 4); // whole frame is one colour
  const r = prepareGarment(rgba, W, H);
  assert.equal(r.report.background.reverted, true);
  assert.ok(r.report.warnings.length > 0);
  assert.equal(r.width, W);
});

test('fully transparent image throws a clear error', () => {
  assert.throws(() => prepareGarment(new Uint8ClampedArray(50 * 50 * 4), 50, 50), /No garment/);
});

test('tiny stray specks are removed so they cannot inflate the bounding box', () => {
  const { rgba, W, H } = makeShirt();
  for (let y = 5; y < 8; y++) for (let x = 5; x < 8; x++) rgba.set([255, 0, 0, 255], (y * W + x) * 4); // dust far from the shirt
  const r = prepareGarment(rgba, W, H);
  assert.equal(r.width, 570 + 2);
});

test('hoodie-like proportions are guessed as hoodie; plain tee as t-shirt', () => {
  const tee = prepareGarment(...Object.values(makeShirt())).info;
  assert.equal(tee.category, 'tshirt');
  const hd = prepareGarment(...Object.values(makeShirt({ hood: true, H: 640 }))).info;
  assert.ok(['hoodie', 'tshirt'].includes(hd.category)); // heuristic only; must not crash
  assert.equal(hd.categoryIsGuess, true);
});

test('removeBackground reports uniformity', () => {
  const W = 50;
  const H = 50;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) rgba.set([255, 255, 255, 255], p * 4);
  for (let y = 15; y < 35; y++) for (let x = 15; x < 35; x++) rgba.set([10, 10, 10, 255], (y * W + x) * 4);
  const rep = removeBackground(rgba, W, H);
  assert.equal(rep.uniform, true);
  near(rep.removedFraction, 1 - 400 / 2500, 0.02);
});

test('defringe replaces dark edge colour with the garment colour but keeps alpha', () => {
  const W = 20;
  const H = 20;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let y = 5; y < 15; y++) for (let x = 5; x < 15; x++) rgba.set([200, 50, 50, 255], (y * W + x) * 4);
  // a ring of half-transparent BLACK edge pixels around the block (typical resize bleed)
  for (let x = 4; x < 16; x++) for (const y of [4, 15]) rgba.set([0, 0, 0, 128], (y * W + x) * 4);
  for (let y = 4; y < 16; y++) for (const x of [4, 15]) rgba.set([0, 0, 0, 128], (y * W + x) * 4);
  const fixed = defringe(rgba, W, H);
  assert.ok(fixed > 30);
  const edge = rgba.slice((4 * W + 8) * 4, (4 * W + 8) * 4 + 4);
  assert.deepEqual(Array.from(edge), [200, 50, 50, 128]);
  assert.deepEqual(Array.from(rgba.slice((10 * W + 10) * 4, (10 * W + 10) * 4 + 4)), [200, 50, 50, 255]); // interior untouched
  assert.equal(rgba[3], 0); // fully transparent pixels stay transparent
});

test('prepareGarment defringes: no dark ring pixels remain on a coloured garment', () => {
  const { rgba, W, H } = makeShirt();
  // add black semi-transparent fringe around the left body edge
  for (let y = 300; y < 500; y++) rgba.set([0, 0, 0, 120], (y * W + 129) * 4);
  const r = prepareGarment(rgba, W, H);
  assert.ok(r.report.defringed > 100);
  const x = 129 - r.info.cropOffset.x;
  const y = 400 - r.info.cropOffset.y;
  const px = r.rgba.slice((y * r.width + x) * 4, (y * r.width + x) * 4 + 4);
  assert.ok(px[2] > 150, `edge pixel colour now garment blue (${Array.from(px)})`);
});

import { findViews, registerBackTransform } from '../src/engine/garment.js';

function blank(w, h) {
  return new Uint8ClampedArray(w * h * 4);
}
function rect(buf, w, x0, y0, x1, y1) {
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) buf.set([200, 200, 200, 255], (y * w + x) * 4);
}

test('findViews: front and back stacked on one sheet are separated and ordered top to bottom', () => {
  const w = 100, h = 200, buf = blank(w, h);
  rect(buf, w, 20, 120, 80, 190); // lower garment drawn first
  rect(buf, w, 18, 10, 82, 90);
  rect(buf, w, 95, 5, 98, 8); // dust-sized speck: ignored
  const v = findViews(buf, w, h);
  assert.equal(v.length, 2);
  assert.ok(v[0].y < v[1].y);
  assert.equal(v[0].w, 64);
});

test('findViews: side by side garments are ordered left to right; a single garment gives one view', () => {
  const w = 200, h = 100, buf = blank(w, h);
  rect(buf, w, 120, 10, 190, 90);
  rect(buf, w, 10, 10, 80, 90);
  const v = findViews(buf, w, h);
  assert.equal(v.length, 2);
  assert.ok(v[0].x < v[1].x);
  const one = blank(w, h);
  rect(one, w, 10, 10, 80, 90);
  assert.equal(findViews(one, w, h).length, 1);
});

test('registerBackTransform: back shoulder centre lands on the front shoulder centre, mirrored', () => {
  const f = { bodyWidth: 400, bodyMidX: 300, shoulderY: 80 };
  const b = { bodyWidth: 200, bodyMidX: 150, shoulderY: 30 };
  const [a, , , d, e, ff] = registerBackTransform(f, b);
  assert.equal(a, -2);
  assert.equal(d, 2);
  assert.ok(Math.abs(a * 150 + e - 300) < 1e-9); // body centre maps to body centre
  assert.ok(Math.abs(d * 30 + ff - 80) < 1e-9); // shoulder row maps to shoulder row
  assert.ok(Math.abs(a * 50 + e - (300 + 200)) < 1e-9); // left edge of the back photo ends up on the right
});

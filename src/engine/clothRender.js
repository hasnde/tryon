// Draws the deformed garment mesh onto a canvas: textured triangles + crease shading + lighting.
// Canvas 2D has no textured-triangle primitive, so each triangle is drawn with an affine transform
// (source triangle -> destination triangle) under a clip. ~1000 triangles per frame is fine.

/** Affine matrix mapping source triangle (s) to destination triangle (d), as [a,b,c,d,e,f]. */
export function triangleAffine(s0x, s0y, s1x, s1y, s2x, s2y, d0x, d0y, d1x, d1y, d2x, d2y) {
  const den = s0x * (s1y - s2y) + s1x * (s2y - s0y) + s2x * (s0y - s1y);
  if (Math.abs(den) < 1e-9) return null;
  const a = (d0x * (s1y - s2y) + d1x * (s2y - s0y) + d2x * (s0y - s1y)) / den;
  const b = (d0y * (s1y - s2y) + d1y * (s2y - s0y) + d2y * (s0y - s1y)) / den;
  const c = (d0x * (s2x - s1x) + d1x * (s0x - s2x) + d2x * (s1x - s0x)) / den;
  const d = (d0y * (s2x - s1x) + d1y * (s0x - s2x) + d2y * (s1x - s0x)) / den;
  const e = (d0x * (s1x * s2y - s2x * s1y) + d1x * (s2x * s0y - s0x * s2y) + d2x * (s0x * s1y - s1x * s0y)) / den;
  const f = (d0y * (s1x * s2y - s2x * s1y) + d1y * (s2x * s0y - s0x * s2y) + d2y * (s0x * s1y - s1x * s0y)) / den;
  return [a, b, c, d, e, f];
}

/**
 * @param ctx       target 2D context (a transparent, camera-sized layer, no transform applied)
 * @param tex       garment canvas (the prepared, cropped garment image)
 * @param mesh      from buildClothMesh
 * @param pos       Float32Array(n*2) current point positions (frame px)
 * @param opts      { vertShade?: Float32Array, gain?: number, expand?: number }
 */
export function drawGarmentMesh(ctx, tex, mesh, pos, opts = {}) {
  const { tris, rest } = mesh;
  const expand = opts.expand ?? 0.75;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const tw = tex.width;
  const th = tex.height;
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t] * 2;
    const b = tris[t + 1] * 2;
    const c = tris[t + 2] * 2;
    const m = triangleAffine(rest[a], rest[a + 1], rest[b], rest[b + 1], rest[c], rest[c + 1], pos[a], pos[a + 1], pos[b], pos[b + 1], pos[c], pos[c + 1]);
    if (!m) continue;
    // destination triangle expanded slightly from its centroid so neighbours overlap (no seams)
    const cx = (pos[a] + pos[b] + pos[c]) / 3;
    const cy = (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3;
    const grow = (px, py) => {
      const dx = px - cx;
      const dy = py - cy;
      const l = Math.hypot(dx, dy) || 1;
      return [px + (dx / l) * expand, py + (dy / l) * expand];
    };
    const p0 = grow(pos[a], pos[a + 1]);
    const p1 = grow(pos[b], pos[b + 1]);
    const p2 = grow(pos[c], pos[c + 1]);
    // source bounding box (with margin) so we only blit the part of the texture we need
    const minX = Math.max(0, Math.floor(Math.min(rest[a], rest[b], rest[c]) - 2));
    const minY = Math.max(0, Math.floor(Math.min(rest[a + 1], rest[b + 1], rest[c + 1]) - 2));
    const maxX = Math.min(tw, Math.ceil(Math.max(rest[a], rest[b], rest[c]) + 2));
    const maxY = Math.min(th, Math.ceil(Math.max(rest[a + 1], rest[b + 1], rest[c + 1]) + 2));
    if (maxX <= minX || maxY <= minY) continue;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(p0[0], p0[1]);
    ctx.lineTo(p1[0], p1[1]);
    ctx.lineTo(p2[0], p2[1]);
    ctx.closePath();
    ctx.clip();
    ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
    ctx.drawImage(tex, minX, minY, maxX - minX, maxY - minY, minX, minY, maxX - minX, maxY - minY);
    ctx.restore();
  }

  // creases: dark, smooth-ish shading only where the garment already has pixels
  const vs = opts.vertShade;
  if (vs) {
    ctx.globalCompositeOperation = 'source-atop';
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    for (let t = 0; t < tris.length; t += 3) {
      const ia = tris[t];
      const ib = tris[t + 1];
      const ic = tris[t + 2];
      const va = vs[ia];
      const vb = vs[ib];
      const vc = vs[ic];
      const lo = Math.min(va, vb, vc); // most negative = darkest
      if (lo > -0.02) continue;
      const hi = Math.max(va, vb, vc);
      const ax = pos[ia * 2];
      const ay = pos[ia * 2 + 1];
      const bx = pos[ib * 2];
      const by = pos[ib * 2 + 1];
      const cx = pos[ic * 2];
      const cy = pos[ic * 2 + 1];
      // plane v(x,y) = g.x*x + g.y*y + k through the three vertex values
      const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
      let fill;
      if (Math.abs(det) < 1e-6 || hi - lo < 0.01) {
        fill = `rgba(0,0,0,${-(va + vb + vc) / 3})`;
      } else {
        const gx = ((vb - va) * (cy - ay) - (vc - va) * (by - ay)) / det;
        const gy = ((vc - va) * (bx - ax) - (vb - va) * (cx - ax)) / det;
        const g2 = gx * gx + gy * gy;
        const mx = (ax + bx + cx) / 3;
        const my = (ay + by + cy) / 3;
        const vm = (va + vb + vc) / 3;
        // gradient line from where v == lo to where v == hi, through the centroid along grad v
        const x0 = mx + (gx * (lo - vm)) / g2;
        const y0 = my + (gy * (lo - vm)) / g2;
        const x1 = mx + (gx * (hi - vm)) / g2;
        const y1 = my + (gy * (hi - vm)) / g2;
        const grd = ctx.createLinearGradient(x0, y0, x1, y1);
        grd.addColorStop(0, `rgba(0,0,0,${-lo})`);
        grd.addColorStop(1, `rgba(0,0,0,${-hi})`);
        fill = grd;
      }
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.lineTo(cx, cy);
      ctx.closePath();
      ctx.fill();
    }
  }

  // lighting match
  const gain = opts.gain ?? 1;
  if (Math.abs(gain - 1) > 0.01) {
    ctx.globalCompositeOperation = 'source-atop';
    ctx.fillStyle = gain < 1 ? `rgba(0,0,0,${1 - gain})` : `rgba(255,255,255,${(gain - 1) * 0.6})`;
    const bx = opts.box;
    if (bx) ctx.fillRect(bx.x, bx.y, bx.w, bx.h);
    else ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }
  ctx.restore();
}

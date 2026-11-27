// three.js renderer for the 3D garment: real depth buffer, front and back sheets, lit by normals.
// Draws into its own transparent WebGL canvas; main.js composites that canvas onto the scene.
//
// Input positions are in "hybrid pixel space" (x right, y down, z into the screen). They are converted to
// three.js world space (x right, y up, z toward the viewer) with an orthographic camera that maps 1 unit = 1 pixel.

import * as THREE from 'three';

const VERT = /* glsl */ `
  attribute float aCrease;
  varying vec2 vUv;
  varying vec3 vN;
  varying float vCrease;
  varying vec3 vP;
  void main() {
    vUv = uv;
    vN = normalize(normal);
    vCrease = aCrease;
    vP = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D uFront;
  uniform sampler2D uBack;
  uniform float uGain;
  uniform vec3 uTint;   // scene colour cast (white balance of the room)
  uniform float uLightX; // -1 light from the left of the picture .. +1 from the right
  uniform float uLightY; // -0.6 low light .. +0.6 overhead light
  uniform float uBlackFloor; // lifted camera black level (0..0.22)
  uniform float uFabric; // 0 = cotton, 1 = silk, 2 = denim, 3 = knit
  uniform float uNoise; // camera sensor noise to match
  uniform float uSeed;
  uniform float uMode;      // 0 = shaded colour, 1 = mask of inner faces (what is seen through the neck / hem openings)
  uniform float uInner;     // 1 = draw the inside of the garment
  uniform float uPlain;     // 1 = this fragment belongs to the back sheet
  uniform vec2 uTexSize;
  uniform float uDetail;    // 1 = knit relief + edge thickness (extra texture taps); 0 on slow GPUs
  uniform float uFlipU;     // 2*midU when the view is mirrored (selfie): the print then reads the way the product photo does, -1 = off
  varying vec2 vUv;
  varying vec3 vN;
  varying float vCrease;
  varying vec3 vP;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
  }
  // creases: ridged noise (sharp valleys), slightly stretched, strongest where the cloth is compressed (vCrease)
  float ridged(vec2 p) { return 1.0 - abs(2.0 * vnoise(p) - 1.0); }
  float foldRidge(vec2 uv) {
    vec2 p = uv * uTexSize / 52.0;
    return ridged(p * vec2(1.0, 1.85)) * 0.62 + ridged(p * vec2(2.4, 4.3) + 3.7) * 0.38;
  }
  float foldAmount() { return smoothstep(0.08, 0.65, vCrease); } // only where the cloth is really compressed
  float foldHeight(vec2 uv) {
    float scale = uFabric > 2.5 ? 2.6 : (uFabric > 0.5 && uFabric < 1.5 ? 2.8 : 2.2);
    return (foldRidge(uv) - 0.5) * 2.0 * scale * foldAmount();
  }
  // material-aware micro relief in pixels; fades out when it would alias
  float weaveHeight(vec2 uv) {
    float pitch = uFabric > 2.5 ? 4.8 : (uFabric > 1.5 ? 3.8 : (uFabric > 0.5 ? 2.4 : 3.2));
    vec2 p = uv * uTexSize / pitch;
    float fw = max(fwidth(p.x), fwidth(p.y));
    float amp = (uFabric > 2.5 ? 0.85 : (uFabric > 0.5 && uFabric < 1.5 ? 0.18 : 0.5)) * (1.0 - smoothstep(0.3, 0.72, fw));
    if (uFabric > 1.5 && uFabric < 2.5) {
      // diagonal denim twill weave
      float tw = sin((p.x + p.y) * 6.2831) * 0.5 + 0.5;
      float crossW = sin((p.x - p.y * 0.4) * 6.2831) * 0.5 + 0.5;
      return amp * mix(tw, crossW, 0.35);
    }
    if (uFabric > 2.5) {
      // ribbed knit stitch
      return amp * (0.65 * (sin(p.x * 6.2831) * 0.5 + 0.5) + 0.35 * (sin(p.y * 6.2831 + sin(p.x * 3.1415)) * 0.5 + 0.5));
    }
    return amp * (sin(p.x * 6.2831) * 0.5 + 0.5) * (sin(p.y * 6.2831 + 1.7) * 0.5 + 0.5);
  }
  vec3 bumpNormal(vec3 n, vec3 pos, float hgt, float k) {
    vec3 dpdx = dFdx(pos), dpdy = dFdy(pos);
    float dhx = dFdx(hgt), dhy = dFdy(hgt);
    vec3 r1 = cross(dpdy, n), r2 = cross(n, dpdx);
    float det = dot(dpdx, r1);
    if (abs(det) < 1e-8) return n;
    vec3 grad = sign(det) * (dhx * r1 + dhy * r2);
    return normalize(abs(det) * n - k * grad);
  }

  void main() {
    // the front and back sheets are two meshes; uPlain tells this draw which texture belongs to it
    vec2 tuv = vUv;
    if (uFlipU > 0.0) tuv.x = clamp(uFlipU - vUv.x, 0.0, 1.0);
    vec4 tex = uPlain > 0.5 ? texture2D(uBack, tuv) : texture2D(uFront, tuv);
    if (tex.a < 0.04) discard;
    if (uMode > 0.5 && tex.a < 0.5) discard; // the mask pass is a hard test
    float cov = smoothstep(0.32, 0.68, tex.a); // soft alpha -> MSAA coverage: a smooth edge, not a ragged cut-out
    bool outer = gl_FrontFacing;
    if (!outer && uInner < 0.5) discard;
    if (uMode > 0.5) {
      gl_FragColor = outer ? vec4(0.0) : vec4(1.0); // alpha 1 ONLY where an inside face is what the camera sees
      return;
    }
    vec3 nGeom = normalize(vN);
    if (!outer) nGeom = -nGeom;
    float hgt = foldHeight(vUv) + (uDetail > 0.5 ? weaveHeight(vUv) * 0.6 : 0.0);
    vec3 n = bumpNormal(nGeom, vP, hgt, 1.0);

    // key light steered by room direction (left/right + overhead/low), plus soft wrap and sky/floor hemisphere
    vec3 L = normalize(vec3(-0.28 + 0.92 * uLightX, 0.45 + 0.55 * uLightY, 0.78));
    float ndotl = dot(n, L);
    float wrapLam = clamp((ndotl + 0.35) / 1.35, 0.0, 1.0); // wrapped cloth diffuse (fibers scatter light into grazing zones)
    float lam = max(ndotl, 0.0);
    vec3 Lfill = normalize(vec3(0.65 - 0.5 * uLightX, -0.15, 0.55));
    float fill = max(dot(n, Lfill), 0.0);
    float sky = 0.5 + 0.5 * n.y;
    float bodyWrap = mix(0.86, 1.03, pow(clamp(abs(nGeom.z), 0.0, 1.0), 0.45));

    // fabric-dependent diffuse & curvature ambient occlusion
    float curv = clamp((length(dFdx(nGeom)) + length(dFdy(nGeom))) * 6.5, 0.0, 1.0);
    float shade = (0.64 + 0.34 * wrapLam + 0.11 * fill + 0.08 * sky) * bodyWrap;
    float ridge = foldRidge(vUv);
    shade *= 1.0 - 0.16 * smoothstep(0.08, 0.8, vCrease) - 0.13 * foldAmount() * (1.0 - ridge) - 0.05 * curv;
    shade += 0.05 * foldAmount() * ridge * lam; // crease peaks catch subtle key light

    vec3 V = vec3(0.0, 0.0, 1.0);
    vec3 H = normalize(L + V);
    float rim = pow(1.0 - clamp(abs(n.z), 0.0, 1.0), 2.3);
    float specPow = (uFabric > 0.5 && uFabric < 1.5) ? 34.0 : (uFabric > 1.5 && uFabric < 2.5 ? 24.0 : 16.0);
    float specAmp = (uFabric > 0.5 && uFabric < 1.5) ? 0.15 : (uFabric > 2.5 ? 0.025 : 0.045);
    float spec = pow(max(dot(n, H), 0.0), specPow) * specAmp;

    // edge thickness + subtle optical room light wrap along the garment silhouette
    float edgeWrap = 0.0;
    if (uDetail > 0.5) {
      vec2 px = 5.0 / uTexSize;
      float aAvg = (texture2D(uFront, tuv + vec2(px.x, 0.0)).a + texture2D(uFront, tuv - vec2(px.x, 0.0)).a +
                    texture2D(uFront, tuv + vec2(0.0, px.y)).a + texture2D(uFront, tuv - vec2(0.0, px.y)).a) * 0.25;
      shade *= mix(0.85, 1.0, smoothstep(0.35, 0.95, aAvg));
      edgeWrap = (1.0 - smoothstep(0.45, 0.95, aAvg)) * 0.06;
    }

    // fuzzy fibres catch light at grazing angles: stronger on knit/cotton, sleeker on silk
    float fuzzGain = uFabric > 2.5 ? 0.24 : (uFabric > 0.5 && uFabric < 1.5 ? 0.18 : 0.14);
    vec3 sheen = mix(tex.rgb, vec3(1.0), uFabric > 0.5 && uFabric < 1.5 ? 0.35 : 0.05) * rim * (0.08 + fuzzGain * lam);
    vec3 col = tex.rgb * uTint * shade * uGain + sheen * uTint + spec * uTint + uTint * edgeWrap;

    // match the camera's lifted black floor so dark shirts do not crush unnaturally against a webcam frame
    col = mix(vec3(uBlackFloor), col, 1.0 - uBlackFloor * 0.55);

    // webcam chroma + luma grain match
    float nz = fract(sin(dot(gl_FragCoord.xy + uSeed, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
    float nzC = fract(sin(dot(gl_FragCoord.xy + uSeed * 1.37, vec2(39.346, 11.135))) * 43758.5453) - 0.5;
    col += vec3(nz + nzC * 0.22, nz, nz - nzC * 0.22) * 1.8 * uNoise;

    // the inside (seen through the neckline) is lit like fabric too, just a little darker and more shadowed
    if (!outer) col *= 0.76;
    gl_FragColor = vec4(clamp(col, 0.0, 1.0), cov);
  }
`;

export class Garment3DRenderer {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.gl = new THREE.WebGLRenderer({ canvas: this.canvas, alpha: true, antialias: true, premultipliedAlpha: true, preserveDrawingBuffer: false });
    this.gl.setClearColor(0x000000, 0);
    this.gl.outputColorSpace = THREE.LinearSRGBColorSpace; // all shading is done directly in sRGB values
    this.scene = new THREE.Scene();
    this.cam = new THREE.OrthographicCamera(0, 100, 0, -100, -5000, 5000);
    this.cam.position.set(0, 0, 100);
    this.W = 0;
    this.H = 0;
    this.geo = null;
    this.meshes = [];
    this.mats = [];
    this.n = 0;
    this.tex = [];
    this.innerOn = true;
    this.scale = 1;
    this.detail = 1;
  }

  get ready() {
    return !!this.geo;
  }

  /** Internal render resolution as a fraction of the frame (the compositor scales it back up). Cheaper on weak GPUs. */
  setQuality(scale, detail) {
    this.scale = scale;
    this.detail = detail ? 1 : 0;
    for (const m of this.mats) if (m.uniforms?.uDetail) m.uniforms.uDetail.value = this.detail;
    if (this.W) this.gl.setSize(Math.max(2, Math.round(this.W * scale)), Math.max(2, Math.round(this.H * scale)), false);
  }

  resize(W, H) {
    if (W === this.W && H === this.H) return;
    this.W = W;
    this.H = H;
    this.gl.setPixelRatio(1);
    const k = this.scale ?? 1;
    this.gl.setSize(Math.max(2, Math.round(W * k)), Math.max(2, Math.round(H * k)), false);
    this.cam.left = 0;
    this.cam.right = W;
    this.cam.top = 0;
    this.cam.bottom = -H;
    this.cam.updateProjectionMatrix();
  }

  _texture(canvas) {
    const t = new THREE.CanvasTexture(canvas);
    t.flipY = false;
    t.colorSpace = THREE.NoColorSpace;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true;
    t.premultiplyAlpha = false;
    t.anisotropy = 8;
    t.needsUpdate = true;
    return t;
  }

  /** @param g3d buildGarment3D() result  @param frontCanvas / backCanvas textures */
  setGarment(g3d, frontCanvas, backCanvas) {
    this.dispose();
    if (!g3d) return;
    const n = g3d.n;
    this.n = n;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 2 * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 2 * 3), 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('uv', new THREE.BufferAttribute(g3d.uv, 2));
    geo.setAttribute('aCrease', new THREE.BufferAttribute(new Float32Array(n * 2), 1).setUsage(THREE.DynamicDrawUsage));
    // two index ranges: [0, 3*nt) = front sheet, [3*nt, 6*nt) = back sheet (interleaved per triangle in g3d.index)
    const nt = g3d.index.length / 6;
    const fi = new Uint32Array(nt * 3);
    const bi = new Uint32Array(nt * 3);
    for (let t = 0; t < nt; t++) {
      fi.set(g3d.index.subarray(t * 6, t * 6 + 3), t * 3);
      bi.set(g3d.index.subarray(t * 6 + 3, t * 6 + 6), t * 3);
    }
    this.geo = geo;
    this.texFront = this._texture(frontCanvas);
    this.texBack = this._texture(backCanvas || frontCanvas);
    const mk = (plain, idx) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', geo.getAttribute('position'));
      g.setAttribute('normal', geo.getAttribute('normal'));
      g.setAttribute('uv', geo.getAttribute('uv'));
      g.setAttribute('aCrease', geo.getAttribute('aCrease'));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      const m = new THREE.ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        side: THREE.DoubleSide,
        transparent: false,
        alphaToCoverage: true, // MSAA-smoothed cut-out edge
        uniforms: {
          uFront: { value: this.texFront },
          uBack: { value: this.texBack },
          uGain: { value: 1 },
          uTint: { value: new THREE.Vector3(1, 1, 1) },
          uLightX: { value: 0 },
          uLightY: { value: 0.25 },
          uBlackFloor: { value: 0.03 },
          uFabric: { value: 0 },
          uNoise: { value: 0 },
          uSeed: { value: 0 },
          uMode: { value: 0 },
          uInner: { value: 1 },
          uPlain: { value: plain },
          uFlipU: { value: -1 },
          uTexSize: { value: new THREE.Vector2(frontCanvas.width, frontCanvas.height) },
          uDetail: { value: this.detail },
        },
      });
      const mesh = new THREE.Mesh(g, m);
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      this.meshes.push(mesh);
      this.mats.push(m);
      return g;
    };
    this.geoFront = mk(0, fi);
    this.geoBack = mk(1, bi);
    this.g3d = g3d;
  }

  dispose() {
    for (const m of this.meshes) {
      this.scene.remove(m);
      m.geometry.dispose();
    }
    for (const m of this.mats) m.dispose();
    this.texFront?.dispose();
    this.texBack?.dispose();
    this.meshes = [];
    this.mats = [];
    this.geo?.dispose();
    this.geo = null;
    this.g3d = null;
  }

  /** Upload positions (hybrid pixel space, front sheet then back sheet) and recompute normals. */
  setPositions(pos, crease) {
    const n2 = this.n * 2;
    const P = this.geo.getAttribute('position');
    const arr = P.array;
    for (let i = 0; i < n2; i++) {
      arr[i * 3] = pos[i * 3];
      arr[i * 3 + 1] = -pos[i * 3 + 1];
      arr[i * 3 + 2] = -pos[i * 3 + 2];
    }
    P.needsUpdate = true;
    const C = this.geo.getAttribute('aCrease').array;
    for (let i = 0; i < this.n; i++) {
      C[i] = crease[i];
      C[this.n + i] = crease[i];
    }
    this.geo.getAttribute('aCrease').needsUpdate = true;
    this._normals(arr);
  }

  _normals(arr) {
    // area-weighted vertex normals over both sheets
    const N = this.geo.getAttribute('normal');
    const out = N.array;
    out.fill(0);
    const idx = this.g3d.index;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3;
      const b = idx[t + 1] * 3;
      const c = idx[t + 2] * 3;
      const ux = arr[b] - arr[a];
      const uy = arr[b + 1] - arr[a + 1];
      const uz = arr[b + 2] - arr[a + 2];
      const vx = arr[c] - arr[a];
      const vy = arr[c + 1] - arr[a + 1];
      const vz = arr[c + 2] - arr[a + 2];
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      for (const q of [a, b, c]) {
        out[q] += nx;
        out[q + 1] += ny;
        out[q + 2] += nz;
      }
    }
    for (let i = 0; i < out.length; i += 3) {
      const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
      out[i] /= l;
      out[i + 1] /= l;
      out[i + 2] /= l;
    }
    N.needsUpdate = true;
  }

  /** Render the shaded garment into this.canvas (transparent where there is no garment). */
  /** @param mirror  true when the picture is shown mirrored: the texture is flipped so prints stay readable */
  renderColor(gain = 1, showInner = true, mirror = false, light = null, opts = {}) {
    const flip = mirror ? (2 * (this.g3d?.info?.bodyMidX ?? this.g3d.w / 2)) / this.g3d.w : -1;
    const fabMap = { cotton: 0, silk: 1, denim: 2, knit: 3 };
    const fab = fabMap[opts.fabric] ?? 0;
    for (const m of this.mats) {
      m.uniforms.uFlipU.value = flip;
      m.uniforms.uMode.value = 0;
      m.uniforms.uGain.value = gain;
      m.uniforms.uInner.value = showInner ? 1 : 0;
      m.uniforms.uTint.value.set(...(light ? light.tint : [1, 1, 1]));
      m.uniforms.uLightX.value = light ? light.dirX : 0;
      m.uniforms.uLightY.value = light?.dirY ?? 0.25;
      m.uniforms.uBlackFloor.value = light?.blackFloor ?? 0.03;
      m.uniforms.uFabric.value = fab;
      m.uniforms.uNoise.value = light ? light.noise : 0;
      m.uniforms.uSeed.value = (performance.now() % 1000) * 0.37;
    }
    this.gl.render(this.scene, this.cam);
  }

  /** Render a mask: white where the nearest visible surface is the INSIDE of the garment. */
  renderInnerMask() {
    for (const m of this.mats) {
      m.uniforms.uMode.value = 1;
      m.uniforms.uInner.value = 1;
      m.alphaToCoverage = false; // outer faces must still write depth (alpha 0 would drop their coverage)
    }
    this.gl.render(this.scene, this.cam);
    for (const m of this.mats) m.alphaToCoverage = true;
  }

  /** Tracks which three.js objects exist, for tests. */
  stats() {
    return { drawCalls: this.gl.info.render.calls, triangles: this.gl.info.render.triangles };
  }
}

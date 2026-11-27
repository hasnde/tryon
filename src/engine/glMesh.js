// WebGL renderer for the deformed garment mesh: one draw call per frame.
// Textured triangles, per-vertex crease shading (interpolated, so smooth) and a lighting gain.
// Output is a transparent WebGL canvas the size of the camera frame; the 2D renderer composites it.
// If WebGL is unavailable (or the context is lost) the app falls back to clothRender.js (Canvas 2D).

const VS = `
attribute vec2 aPos;
attribute vec2 aUV;
attribute float aShade;
uniform vec2 uRes;
varying vec2 vUV;
varying float vShade;
void main() {
  vUV = aUV;
  vShade = aShade;
  gl_Position = vec4(aPos.x / uRes.x * 2.0 - 1.0, 1.0 - aPos.y / uRes.y * 2.0, 0.0, 1.0);
}`;

const FS = `
precision mediump float;
uniform sampler2D uTex;
uniform float uGain;
varying vec2 vUV;
varying float vShade;
void main() {
  vec4 c = texture2D(uTex, vUV);            // premultiplied alpha
  float k = clamp(1.0 + vShade, 0.0, 1.0);  // creases darken (vShade <= 0)
  vec3 rgb = c.rgb * k;
  if (uGain < 1.0) rgb *= uGain;
  else rgb += (vec3(c.a) - rgb) * (uGain - 1.0) * 0.6;   // brighten toward white
  gl_FragColor = vec4(rgb, c.a);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`Shader compile failed: ${gl.getShaderInfoLog(s)}`);
  return s;
}

export class GLGarment {
  /** @throws if WebGL is unavailable */
  constructor() {
    this.canvas = document.createElement('canvas');
    const gl = this.canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL not available');
    this.gl = gl;
    this.lost = false;
    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
    });
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`Program link failed: ${gl.getProgramInfoLog(prog)}`);
    this.prog = prog;
    this.loc = {
      aPos: gl.getAttribLocation(prog, 'aPos'),
      aUV: gl.getAttribLocation(prog, 'aUV'),
      aShade: gl.getAttribLocation(prog, 'aShade'),
      uRes: gl.getUniformLocation(prog, 'uRes'),
      uTex: gl.getUniformLocation(prog, 'uTex'),
      uGain: gl.getUniformLocation(prog, 'uGain'),
    };
    this.mesh = null;
  }

  resize(w, h) {
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  /** Upload the mesh topology, UVs and the garment texture. */
  setMesh(mesh, texCanvas) {
    const gl = this.gl;
    this.mesh = mesh;
    const n = mesh.n;
    const uv = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      uv[i * 2] = mesh.rest[i * 2] / texCanvas.width;
      uv[i * 2 + 1] = mesh.rest[i * 2 + 1] / texCanvas.height;
    }
    const mk = (target, data, usage) => {
      const b = gl.createBuffer();
      gl.bindBuffer(target, b);
      gl.bufferData(target, data, usage);
      return b;
    };
    this.bufPos = mk(gl.ARRAY_BUFFER, n * 2 * 4, gl.DYNAMIC_DRAW);
    this.bufShade = mk(gl.ARRAY_BUFFER, n * 4, gl.DYNAMIC_DRAW);
    this.bufUV = mk(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
    const idx = n < 65535 ? Uint16Array.from(mesh.tris) : Uint32Array.from(mesh.tris);
    if (idx instanceof Uint32Array && !gl.getExtension('OES_element_index_uint')) throw new Error('Mesh too large for this WebGL context');
    this.idxType = idx instanceof Uint16Array ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT;
    this.bufIdx = mk(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    this.idxCount = idx.length;
    this.zero = new Float32Array(n);

    if (this.tex) gl.deleteTexture(this.tex);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, texCanvas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** @param pos Float32Array(n*2) frame px; @param shade Float32Array(n) or null; @param gain lighting gain */
  draw(pos, shade, gain = 1) {
    const gl = this.gl;
    if (this.lost || !this.mesh) return false;
    const { w, h } = { w: this.canvas.width, h: this.canvas.height };
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // premultiplied

    gl.useProgram(this.prog);
    gl.uniform2f(this.loc.uRes, w, h);
    gl.uniform1f(this.loc.uGain, gain);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.uniform1i(this.loc.uTex, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufPos);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, pos);
    gl.enableVertexAttribArray(this.loc.aPos);
    gl.vertexAttribPointer(this.loc.aPos, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufUV);
    gl.enableVertexAttribArray(this.loc.aUV);
    gl.vertexAttribPointer(this.loc.aUV, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufShade);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, shade || this.zero);
    gl.enableVertexAttribArray(this.loc.aShade);
    gl.vertexAttribPointer(this.loc.aShade, 1, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.bufIdx);
    gl.drawElements(gl.TRIANGLES, this.idxCount, this.idxType, 0);
    return true;
  }
}

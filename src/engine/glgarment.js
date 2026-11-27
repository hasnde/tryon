// WebGL renderer for the deformed garment mesh.
// Draws into its own (offscreen) canvas; the 2D renderer then composites it with drawImage(),
// so mirroring, video, clothes-hiding and hand overlays all share one pipeline.
//
// Why WebGL here: per-triangle texture mapping with per-vertex shading is awkward and seam-prone
// in Canvas 2D, and cheap on the GPU. If WebGL is unavailable, main.js falls back to the rigid
// Canvas 2D overlay.

const VS = `
attribute vec2 a_pos;
attribute vec2 a_uv;
attribute float a_shade;
uniform vec2 u_res;
varying vec2 v_uv;
varying float v_shade;
void main() {
  vec2 c = a_pos / u_res * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
  v_uv = a_uv;
  v_shade = a_shade;
}`;

const FS = `
precision mediump float;
uniform sampler2D u_tex;
uniform vec3 u_light;   // per-channel multiplier (exposure * tint)
uniform float u_alpha;
varying vec2 v_uv;
varying float v_shade;
void main() {
  vec4 c = texture2D(u_tex, v_uv);           // premultiplied alpha
  c.rgb *= v_shade * u_light;                // scaling premultiplied rgb keeps it valid
  gl_FragColor = c * u_alpha;
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader compile failed: ' + gl.getShaderInfoLog(s));
  return s;
}

export class GLGarment {
  /** @throws if WebGL is not available */
  constructor(width = 640, height = 480) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    const opts = { alpha: true, premultipliedAlpha: true, antialias: true, preserveDrawingBuffer: false };
    this.gl = this.canvas.getContext('webgl2', opts) || this.canvas.getContext('webgl', opts);
    if (!this.gl) throw new Error('WebGL is not available in this browser.');
    const gl = this.gl;
    this.isGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;

    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('Shader link failed: ' + gl.getProgramInfoLog(prog));
    this.prog = prog;
    this.loc = {
      pos: gl.getAttribLocation(prog, 'a_pos'),
      uv: gl.getAttribLocation(prog, 'a_uv'),
      shade: gl.getAttribLocation(prog, 'a_shade'),
      res: gl.getUniformLocation(prog, 'u_res'),
      tex: gl.getUniformLocation(prog, 'u_tex'),
      light: gl.getUniformLocation(prog, 'u_light'),
      alpha: gl.getUniformLocation(prog, 'u_alpha'),
    };
    this.posBuf = gl.createBuffer();
    this.uvBuf = gl.createBuffer();
    this.shadeBuf = gl.createBuffer();
    this.idxBuf = gl.createBuffer();
    this.tex = gl.createTexture();
    this.mesh = null;
    this.posData = null;
  }

  resize(w, h) {
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  /** @param mesh from buildMesh  @param textureCanvas the prepared garment as a canvas */
  setGarment(mesh, textureCanvas) {
    const gl = this.gl;
    this.mesh = mesh;
    this.posData = new Float32Array(mesh.n * 2);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.uv, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    const idx = mesh.n < 65536 ? Uint16Array.from(mesh.tri) : Uint32Array.from(mesh.tri);
    this.idxType = idx instanceof Uint16Array ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT;
    if (this.idxType === gl.UNSIGNED_INT && !this.isGL2 && !gl.getExtension('OES_element_index_uint')) {
      throw new Error('Garment mesh too large for this WebGL implementation.');
    }
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    this.nIdx = idx.length;

    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, textureCanvas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (this.isGL2) {
      gl.generateMipmap(gl.TEXTURE_2D); // WebGL2 allows mipmaps on non-power-of-two textures: smoother when the garment is small
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
  }

  /**
   * @param x,y   Float32Array vertex positions in frame pixels
   * @param shade Float32Array per-vertex brightness
   * @param light {gain, tint:[r,g,b]} or null
   */
  draw(x, y, shade, light, opacity = 1) {
    const gl = this.gl;
    const m = this.mesh;
    if (!m) return;
    const W = this.canvas.width;
    const H = this.canvas.height;
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const P = this.posData;
    for (let i = 0; i < m.n; i++) {
      P[2 * i] = x[i];
      P[2 * i + 1] = y[i];
    }
    gl.useProgram(this.prog);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, P, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(this.loc.pos);
    gl.vertexAttribPointer(this.loc.pos, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
    gl.enableVertexAttribArray(this.loc.uv);
    gl.vertexAttribPointer(this.loc.uv, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.shadeBuf);
    gl.bufferData(gl.ARRAY_BUFFER, shade, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(this.loc.shade);
    gl.vertexAttribPointer(this.loc.shade, 1, gl.FLOAT, false, 0, 0);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.uniform1i(this.loc.tex, 0);
    gl.uniform2f(this.loc.res, W, H);
    const g = light?.gain ?? 1;
    const t = light?.tint ?? [1, 1, 1];
    gl.uniform3f(this.loc.light, g * t[0], g * t[1], g * t[2]);
    gl.uniform1f(this.loc.alpha, opacity);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    gl.drawElements(gl.TRIANGLES, this.nIdx, this.idxType, 0);
  }
}

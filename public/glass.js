// Liquid Glass renderer for the Token Meter debug panel (WebGL2, no dependencies).
//
// One canvas draws the ambient backdrop and every glass surface on the page:
//   pass 1  a procedural aurora backdrop into a texture with mipmaps (the "page behind the glass")
//   pass 2  the backdrop blitted to the screen
//   pass 3  each [data-glass] element as a rounded glass body that bends, frosts and splits the
//           backdrop at its rim, shades its inner edge, collects specular light under the pointer
//           and casts a soft drop shadow
//
// Optics and spring values follow the Liquid Glass UI kit (MIT, github.com/bilalgursen/liquid-glass):
// SDF glass body, edge refraction with chromatic dispersion, radial bend + frost, fresnel rim light,
// damped springs (HOVER_X 17/0.42, HOVER_Y 12/0.34, PRESS 16/0.6). The backdrop is generated here;
// nothing is read from the screen, other windows or the DOM.
//
// Without WebGL2 the page keeps its plain CSS glass look (see styles.css).

const REDUCED = matchMedia('(prefers-reduced-motion: reduce)');

/** Damped spring toward `target` (omega = speed, zeta = damping ratio; 1 = critical). */
function stepSpring(s, target, omega, zeta, dt) {
  const d = s.x - target;
  if (zeta > 0.9995) {
    const b = s.v + omega * d;
    const e = Math.exp(-omega * dt);
    s.x = target + (d + b * dt) * e;
    s.v = (s.v - omega * b * dt) * e;
  } else {
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const b = (s.v + zeta * omega * d) / wd;
    const e = Math.exp(-zeta * omega * dt);
    const cos = Math.cos(wd * dt);
    const sin = Math.sin(wd * dt);
    const x = (d * cos + b * sin) * e;
    s.x = target + x;
    s.v = e * wd * (b * cos - d * sin) - zeta * omega * x;
  }
  const settled = Math.abs(s.x - target) < 5e-4 * Math.max(1, Math.abs(target)) && Math.abs(s.v) < 0.005;
  if (settled) { s.x = target; s.v = 0; }
  return !settled;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Materials. Lengths are CSS px, colours are sRGB 0..1.
//   card: frosted clear glass for surfaces that hold content (radial bend + frost + tint)
//   pill: clearer lens glass for floating capsules / controls (edge bend + chromatic dispersion)
const MATERIALS = {
  card: {
    mode: 0, pad: 58,
    optics: [20, 0.0, 0.86, 7.5],      // refract px, dispersion, bend depth, bend curve
    frost: [3.6, 0, 1.45, 0.0],        // frost sigma, bevel (runtime), saturation, tint thinning at rim
    tint: [0.035, 0.039, 0.052, 0.44], // tint colour + how much it covers
    light: [0.55, 0.75, 0.22, 0.16],   // rim, fresnel, top reflection, inner shading
    look: [0.34, 0, 0, 0],             // caustic, -, -, -
    edge: [1.0, 0.46, 0.9, 0.22],      // border width, border alpha, outline width, outline alpha
    shadow: [0.50, 36, 13, 0],         // opacity, softness, offset, -
    swell: 0, pointerLight: 0.15, pointerRadius: 280,
  },
  pill: {
    mode: 1, pad: 36,
    optics: [17, 0.6, 0.0, 1.7],
    frost: [0.5, 0, 1.55, 0.55],
    tint: [0.04, 0.045, 0.06, 0.28],
    light: [0.9, 1.0, 0.26, 0.15],
    look: [0.55, 0, 0, 0],
    edge: [1.0, 0.58, 0.8, 0.18],
    shadow: [0.42, 22, 9, 0],
    swell: 1, pointerLight: 0.24, pointerRadius: 240,
  },
};

const FULLSCREEN_VS = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
  vUv = p;
}
`;

const BACKDROP_FS = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform vec2 uPointer;
out vec4 outColor;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.02 + vec2(13.1, 7.7); a *= 0.5; }
  return s;
}
float blob(vec2 p, vec2 c, float r) { vec2 d = (p - c) / r; return exp(-dot(d, d)); }
float ring(vec2 p, vec2 c, float r, float w) { return smoothstep(w, 0.0, abs(length(p - c) - r)); }

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float aspect = uRes.x / uRes.y;
  vec2 p = vec2((uv.x - 0.5) * aspect, uv.y - 0.5) + uPointer * 0.05;
  float t = uTime;
  vec3 col = vec3(0.008, 0.011, 0.020);
  col += vec3(0.020, 0.028, 0.060) * smoothstep(1.05, 0.05, uv.y);
  vec2 cMint = vec2(-0.36 * aspect + 0.10 * sin(t * 0.21), 0.09 + 0.08 * cos(t * 0.17));
  vec2 cBlue = vec2( 0.34 * aspect + 0.12 * cos(t * 0.15), -0.02 + 0.10 * sin(t * 0.19));
  vec2 cViolet = vec2( 0.05 * aspect + 0.16 * sin(t * 0.11 + 1.7), -0.29 + 0.05 * cos(t * 0.23));
  vec2 cAmber = vec2(-0.24 * aspect + 0.14 * cos(t * 0.13 + 0.4), -0.27 + 0.06 * sin(t * 0.27));
  col += vec3(0.20, 0.95, 0.66) * blob(p, cMint, 0.36) * 0.52;
  col += vec3(0.22, 0.50, 1.00) * blob(p, cBlue, 0.40) * 0.44;
  col += vec3(0.56, 0.36, 0.98) * blob(p, cViolet, 0.34) * 0.38;
  col += vec3(1.00, 0.62, 0.30) * blob(p, cAmber, 0.30) * 0.24;
  // Thin ribbons and rings give the rim something legible to bend.
  float r1 = ring(vec2(p.x + 0.03 * sin(t * 0.3 + p.y * 5.0), p.y), cBlue, 0.30 + 0.02 * sin(t * 0.4), 0.010);
  float r2 = ring(p, cMint, 0.24 + 0.015 * cos(t * 0.33), 0.008);
  col += vec3(0.64, 0.86, 1.0) * r1 * 0.26;
  col += vec3(0.66, 1.0, 0.86) * r2 * 0.24;
  float streak = fbm(p * vec2(1.6, 4.2) + vec2(t * 0.06, 0.0));
  col += vec3(0.30, 0.42, 0.70) * smoothstep(0.58, 0.80, streak) * 0.12;
  vec2 v = uv - 0.5;
  col *= 1.0 - dot(v, v) * 0.55;
  col += (hash21(gl_FragCoord.xy) - 0.5) * 0.010;
  outColor = vec4(max(col, 0.0), 1.0);
}
`;

const PRESENT_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
in vec2 vUv;
out vec4 outColor;
void main() { outColor = vec4(texture(uTex, vUv).rgb, 1.0); }
`;

const GLASS_FS = `#version 300 es
precision highp float;
out vec4 outColor;

uniform sampler2D uBack;
uniform vec2 uRes;        // canvas, device px
uniform vec2 uCss;        // canvas, CSS px
uniform float uDpr;
uniform float uBackScale; // backdrop texels per CSS px (base level)

uniform vec4 uQuad;       // scissor quad, CSS px: x0, y0, x1, y1
uniform vec2 uCenter;     // glass centre, CSS px (viewport, y down)
uniform vec2 uHalf;       // glass half extents, CSS px
uniform float uRadius;    // corner radius, CSS px

uniform float uMode;      // 0 = frosted card (radial bend), 1 = clear lens pill (edge bend)
uniform vec4 uOptics;     // refract (px), dispersion, bend depth, bend curve
uniform vec4 uFrost;      // frost sigma (px), bevel (px), saturation, tint thinning at rim
uniform vec4 uTint;       // rgb, cover
uniform vec4 uLightParams;// rim, fresnel, top reflection, inner shading
uniform vec4 uLook;       // caustic
uniform vec4 uEdge;       // border width, border alpha, outline width, outline alpha
uniform vec4 uShadow;     // opacity, softness, offset
uniform vec2 uLightDir;   // direction the rim light comes from
uniform float uLightMix;  // how far the rim light leans toward the pointer
uniform vec4 uPointerLight; // centre (local px), radius, strength
uniform vec4 uGlow;       // centre (local px), radius, strength

const vec3 LUM = vec3(0.2126, 0.7152, 0.0722);

float sdRound(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
float glassDist(vec2 local) { return sdRound(local, uHalf, uRadius); }

// Backdrop at a point of the viewport (CSS px, y down); textures are uploaded y-up.
vec3 backdropAt(vec2 cssPos, float lod) {
  vec2 uv = clamp(vec2(cssPos.x / uCss.x, 1.0 - cssPos.y / uCss.y), vec2(0.001), vec2(0.999));
  return textureLod(uBack, uv, max(lod, 0.0)).rgb;
}

// Height field of the rounded bevel: 0 at the rim, 1 where the bevel ends.
float heightAt(vec2 local, float bevel) {
  float t = pow(clamp(-glassDist(local) / bevel, 0.0, 1.0), 1.0 / 1.4);
  return sqrt(1.0 - (1.0 - t) * (1.0 - t));
}

void main() {
  vec2 fc = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) / uDpr; // CSS px, y down
  vec2 local = fc - uCenter;
  float dist = glassDist(local);
  float aa = max(fwidth(dist), 1e-4);
  float mask = 1.0 - smoothstep(-aa, aa, dist);

  // ---- drop shadow: tight + ambient, fading before the scissor quad ends ----
  float soft = max(uShadow.y, 1.0);
  float off = uShadow.z;
  float nearS = 1.0 - smoothstep(-4.0, soft, sdRound(local - vec2(0.0, off), uHalf, uRadius));
  float farS = 1.0 - smoothstep(-8.0, soft * 1.5, sdRound(local - vec2(0.0, off * 1.7), uHalf, uRadius));
  float border = min(min(fc.x - uQuad.x, fc.y - uQuad.y), min(uQuad.z - fc.x, uQuad.w - fc.y));
  float sh = clamp((nearS + farS) * uShadow.x * 0.55, 0.0, 0.85) * smoothstep(0.0, 14.0, border);
  vec4 outsideCol = vec4(0.0, 0.0, 0.0, 1.0 - pow(1.0 - sh, 1.0 / 2.2));
  if (mask <= 0.0) { outColor = outsideCol; return; }

  float inside = max(-dist, 0.0);
  float bevel = max(uFrost.y, 1.0);
  float edge = 1.0 - smoothstep(0.0, bevel, inside);
  float e = 1.25;
  float dx = sdRound(local + vec2(e, 0.0), uHalf, uRadius) - dist;
  float dy = sdRound(local + vec2(0.0, e), uHalf, uRadius) - dist;
  vec2 dir = normalize(vec2(dx, dy) + 1e-6); // outward

  vec3 glass;
  if (uMode < 0.5) {
    // ---- frosted card: radial bend toward the centre, then frost ----
    float sigma = max(uFrost.x, 0.0);
    float band = max(min(uHalf.x, uHalf.y) * uOptics.z, 1.0);
    float k = pow(clamp(1.0 - inside / band, 0.0, 1.0), uOptics.w);
    vec2 bend = -local / max(length(local), 1e-4) * k * uOptics.x;
    float lod = max(log2(max(sigma, 0.5) * uBackScale) - 0.5, 0.0);
    if (sigma > 0.05) {
      vec3 sum = vec3(0.0);
      float total = 0.0;
      for (int i = 0; i < 10; i++) {
        float f = float(i) + 0.5;
        float r = sqrt(f / 10.0) * 2.4 * sigma;
        float a = f * 2.39996323;
        vec2 t = local + r * vec2(cos(a), sin(a));
        float dt = glassDist(t);
        float w = exp(-0.5 * r * r / (sigma * sigma)) * step(dt, 0.0);
        float kt = pow(clamp(1.0 + dt / band, 0.0, 1.0), uOptics.w);
        vec2 bt = -t / max(length(t), 1e-4) * kt * uOptics.x;
        sum += backdropAt(uCenter + t + bt, lod) * w;
        total += w;
      }
      glass = total > 1e-4 ? sum / total : backdropAt(uCenter + local + bend, lod);
    } else {
      float split = uOptics.y * 0.35;
      glass = vec3(
        backdropAt(uCenter + local + bend * (1.0 + split), 0.0).r,
        backdropAt(uCenter + local + bend, 0.0).g,
        backdropAt(uCenter + local + bend * (1.0 - split), 0.0).b);
    }
  } else {
    // ---- clear lens pill: bend in from the rim, splitting colour along the bend ----
    float powEdge = pow(clamp(edge, 0.0, 1.0), uOptics.w);
    vec2 bend = -dir * uOptics.x * powEdge;
    float split = uOptics.y * 0.35 * powEdge;
    float lod = max(log2(max(uFrost.x, 0.5) * uBackScale) - 0.5, 0.0);
    glass = vec3(
      backdropAt(uCenter + local + bend * (1.0 + split), lod).r,
      backdropAt(uCenter + local + bend, lod).g,
      backdropAt(uCenter + local + bend * (1.0 - split), lod).b);
  }

  // Vibrancy, then the tint cover (thinner right at the rim of clear lenses).
  glass = max(mix(vec3(dot(glass, LUM)), glass, uFrost.z), 0.0);
  glass = mix(glass, uTint.rgb, clamp(uTint.a * (1.0 - uFrost.w * edge), 0.0, 1.0));

  // ---- top reflection ----
  float ny = local.y / uHalf.y;
  float nx = local.x / uHalf.x;
  float top = (1.0 - smoothstep(-0.9, 0.1, ny)) * (1.0 - nx * 0.12) * uLightParams.z * 0.6;
  glass *= pow(clamp(vec3(1.0) - vec3(1.0, 1.0, 0.72) * top, 0.0, 1.0), vec3(1.0 / 2.2));

  // ---- inner shading: a band just inside the rim, a wide left band, a soft deep ring ----
  float up = clamp(-dir.y, 0.0, 1.0);
  float down = clamp(dir.y, 0.0, 1.0);
  float right = clamp(dir.x, 0.0, 1.0);
  float left = clamp(-dir.x, 0.0, 1.0);
  float inner = uLightParams.w;
  float innerBand = smoothstep(bevel * -0.19, bevel * -0.024, dist);
  glass *= pow(clamp(vec3(1.0 - innerBand * (up + left * 0.6 + right * 0.3 + down * 0.15) * inner * 2.2), 0.0, 1.0), vec3(1.0 / 2.2));
  float deepBand = smoothstep(bevel * -0.73, bevel * -0.13, dist);
  glass *= pow(clamp(vec3(1.0 - deepBand * left * inner * 2.0), 0.0, 1.0), vec3(1.0 / 2.2));
  float hx = (dist + bevel * 0.45) / (bevel * 0.26);
  float ring = exp(-hx * hx);
  glass *= pow(clamp(vec3(1.0 - ring * (right * 0.9 + up * 0.5 + left * 0.4 + down * 0.3) * inner * 1.5), 0.0, 1.0), vec3(1.0 / 2.2));

  // ---- rim light + fresnel, leaning toward the pointer ----
  float hh = heightAt(local, bevel);
  vec2 gradh = vec2(heightAt(local + vec2(e, 0.0), bevel) - hh, heightAt(local + vec2(0.0, e), bevel) - hh) / e;
  vec3 normal = normalize(vec3(-gradh * 42.0, 1.0));
  float fresnel = pow(clamp(1.0 - normal.z, 0.0, 1.0), 6.0);
  float rimW = max(uDpr * 0.9, 0.9);
  float rimLine = 1.0 - smoothstep(0.0, rimW * 2.6, abs(dist + rimW * 1.7));
  float ly = local.y;
  float fall = exp(-(ly / (uHalf.y * 0.5)) * (ly / (uHalf.y * 0.5)));
  float studio = right * right * fall * 0.9 + down * down * 0.2 + left * left * 0.55;
  float lightCos = dot(dir, uLightDir);
  float facing = clamp(lightCos, 0.0, 1.0);
  float away = clamp(-lightCos, 0.0, 1.0);
  float aimed = facing * facing * 0.9 + away * away * 0.55;
  float lean = uLightMix * 0.4;
  float rimDir = mix(studio, aimed, lean);
  float front = mix(right, facing, lean);
  glass += vec3(1.0) * (rimLine * rimDir * uLightParams.x + fresnel * front * uLightParams.y * 0.6);

  // ---- specular light under the pointer ----
  if (uPointerLight.w > 0.0) {
    float white = uPointerLight.w * max(1.0 - length(local - uPointerLight.xy) / max(uPointerLight.z, 1.0), 0.0);
    glass = mix(glass, vec3(1.0), clamp(white, 0.0, 1.0));
  }

  // ---- caustic: warm light gathering inside the bottom edge ----
  float depth = clamp(1.0 - hh, 0.0, 1.0);
  glass += vec3(1.0, 0.92, 0.86) * smoothstep(0.72, 0.98, depth) * down * uLook.x;

  // ---- pulse: light let in at one point, brightening the glass around it ----
  if (uGlow.w > 0.0) {
    vec2 gd = (local - uGlow.xy) / max(uGlow.z, 1.0);
    float glowAt = uGlow.w * exp(-dot(gd, gd));
    float l = max(dot(glass, LUM), 1e-4);
    glass *= pow(l, 1.0 / (1.0 + glowAt)) / l;
  }

  // ---- rim lines: a light line just inside the rim, a dark outline on the very edge ----
  glass = mix(glass, vec3(1.0), smoothstep(-uEdge.x - aa, -uEdge.x + aa, dist) * uEdge.y);
  glass = mix(glass, vec3(0.0), smoothstep(-uEdge.z - aa, -uEdge.z + aa, dist) * uEdge.w);

  vec4 col = mix(outsideCol, vec4(clamp(glass, 0.0, 1.0), 1.0), mask);
  outColor = vec4(col.rgb * col.a, col.a);
}
`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error('glass shader: ' + log);
  }
  return shader;
}

function program(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('glass link: ' + gl.getProgramInfoLog(p));
  const u = {};
  const count = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(p, i);
    u[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, info.name);
  }
  return { p, u };
}

function createEngine() {
  const reduced = REDUCED.matches;
  const canvas = document.getElementById('glass');
  const gl = canvas.getContext('webgl2', {
    alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false,
    preserveDrawingBuffer: true, powerPreference: 'low-power',
  });
  if (!gl) return null;

  const backdrop = program(gl, FULLSCREEN_VS, BACKDROP_FS);
  const present = program(gl, FULLSCREEN_VS, PRESENT_FS);
  const glass = program(gl, FULLSCREEN_VS, GLASS_FS);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);

  const items = [...document.querySelectorAll('[data-glass]')].map(el => {
    const kind = MATERIALS[el.dataset.glass] ? el.dataset.glass : 'pill';
    return {
      el, material: MATERIALS[kind],
      radius: 0, rect: null,
      hoverX: { x: 0, v: 0 }, hoverY: { x: 0, v: 0 }, press: { x: 0, v: 0 },
      presence: { x: 0, v: 0 }, glow: { x: 0, v: 0 },
      glowAt: { x: 0, y: 0, r: 1 },
    };
  });
  const pointer = { x: -1e4, y: -1e4, active: false, down: false };

  let cssW = 0, cssH = 0, dpr = 1, W = 1, H = 1;
  let backTex = null, backFbo = null, backW = 1, backH = 1, backScale = 0.8;
  let time = 0, last = 0, lastPaint = -1e9, dirty = true, raf = 0;
  let reducedNow = reduced;

  function resize() {
    dpr = clamp(window.devicePixelRatio || 1, 1, 2);
    cssW = Math.max(1, window.innerWidth);
    cssH = Math.max(1, window.innerHeight);
    W = canvas.width = Math.round(cssW * dpr);
    H = canvas.height = Math.round(cssH * dpr);
    backW = Math.max(320, Math.round(cssW * 0.8));
    backH = Math.max(200, Math.round(cssH * 0.8));
    backScale = backW / cssW;
    if (backTex) gl.deleteTexture(backTex);
    if (backFbo) gl.deleteFramebuffer(backFbo);
    backTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, backTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, backW, backH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    backFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, backFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, backTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    dirty = true;
  }

  function measure() {
    for (const it of items) {
      const r = it.el.getBoundingClientRect();
      it.rect = r.width > 0.5 && r.height > 0.5 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
      const style = getComputedStyle(it.el);
      it.radius = parseFloat(style.borderTopLeftRadius) || 0;
    }
  }

  function step(dt, still) {
    let moving = false;
    for (const it of items) {
      const r = it.rect;
      if (!r) continue;
      const over = pointer.active && pointer.x >= r.x && pointer.x <= r.x + r.w && pointer.y >= r.y && pointer.y <= r.y + r.h;
      const target = over ? 1 : 0;
      if (still) {
        it.hoverX.x = target; it.hoverX.v = 0;
        it.hoverY.x = target; it.hoverY.v = 0;
        it.press.x = 0; it.press.v = 0;
        it.presence.x = target; it.presence.v = 0;
        it.glow.x = 0; it.glow.v = 0;
        continue;
      }
      if (it.material.swell) {
        moving = stepSpring(it.hoverX, target, 17, 0.42, dt) || moving;
        moving = stepSpring(it.hoverY, target, 12, 0.34, dt) || moving;
      }
      const pressed = pointer.down && over ? 1 : 0;
      moving = stepSpring(it.press, pressed, 16, 0.6, dt) || moving;
      moving = stepSpring(it.presence, target, 11, 1, dt) || moving;
      if (it.glow.x > 0 || it.glow.v !== 0) moving = stepSpring(it.glow, 0, 4.2, 0.85, dt) || moving;
    }
    return moving;
  }

  function drawBackdrop() {
    gl.bindFramebuffer(gl.FRAMEBUFFER, backFbo);
    gl.viewport(0, 0, backW, backH);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(backdrop.p);
    gl.uniform2f(backdrop.u.uRes, backW, backH);
    gl.uniform1f(backdrop.u.uTime, time);
    gl.uniform2f(backdrop.u.uPointer, pointer.active ? (pointer.x / cssW) * 2 - 1 : 0, pointer.active ? (pointer.y / cssH) * 2 - 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindTexture(gl.TEXTURE_2D, backTex);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function drawPresent() {
    gl.viewport(0, 0, W, H);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(present.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, backTex);
    gl.uniform1i(present.u.uTex, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  const DEFAULT_LIGHT = (() => { const l = Math.hypot(0.55, 0.83); return [-0.55 / l, -0.83 / l]; })();

  function drawGlassItem(it, still) {
    const r = it.rect;
    if (!r) return;
    const P = it.material;
    const press = still ? 0 : it.press.x;
    const sx = P.swell ? it.hoverX.x + press * 0.35 : 0;
    const sy = P.swell ? it.hoverY.x + press * 0.55 : 0;
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    const hx = r.w / 2 * (1 + 0.018 * sx);
    const hy = r.h / 2 * (1 + 0.032 * sy);
    const minHalf = Math.min(hx, hy);
    const radius = Math.min(it.radius, minHalf);

    const pad = P.pad;
    const qx0 = Math.max(0, cx - hx - pad), qy0 = Math.max(0, cy - hy - pad);
    const qx1 = Math.min(cssW, cx + hx + pad), qy1 = Math.min(cssH, cy + hy + pad);
    if (qx1 - qx0 < 2 || qy1 - qy0 < 2) return;

    const scX = Math.max(0, Math.floor(qx0 * dpr));
    const scY = Math.max(0, Math.floor((cssH - qy1) * dpr));
    const scW = Math.min(W, Math.ceil(qx1 * dpr)) - scX;
    const scH = Math.min(H, Math.ceil((cssH - qy0) * dpr)) - scY;
    if (scW < 1 || scH < 1) return;
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(scX, scY, scW, scH);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(glass.p);
    const u = glass.u;

    const refract = P.mode === 0 ? Math.min(P.optics[0], minHalf * 0.22) : Math.min(P.optics[0], minHalf * 0.62);
    const bevel = P.mode === 0 ? Math.min(minHalf * 0.92, 120) : minHalf * 0.92;
    const presence = clamp(it.presence.x, 0, 1);
    let lx = pointer.x - cx, ly = pointer.y - cy;
    const len = Math.hypot(lx, ly);
    const within = presence > 0.001 && len > 0.5;
    const ldx = within ? lx / len : 0, ldy = within ? ly / len : 0;

    gl.uniform2f(u.uRes, W, H);
    gl.uniform2f(u.uCss, cssW, cssH);
    gl.uniform1f(u.uDpr, dpr);
    gl.uniform1f(u.uBackScale, backScale);
    gl.uniform4f(u.uQuad, qx0, qy0, qx1, qy1);
    gl.uniform2f(u.uCenter, cx, cy);
    gl.uniform2f(u.uHalf, hx, hy);
    gl.uniform1f(u.uRadius, radius);
    gl.uniform1f(u.uMode, P.mode);
    gl.uniform4f(u.uOptics, refract, P.optics[1], P.optics[2], P.optics[3]);
    gl.uniform4f(u.uFrost, P.frost[0], bevel, P.frost[2], P.frost[3]);
    gl.uniform4f(u.uTint, P.tint[0], P.tint[1], P.tint[2], P.tint[3]);
    gl.uniform4f(u.uLightParams, P.light[0] * (1 + 0.2 * sx), P.light[1], P.light[2], P.light[3]);
    gl.uniform4f(u.uLook, P.look[0], P.look[1], P.look[2], P.look[3]);
    gl.uniform4f(u.uEdge, P.edge[0], P.edge[1], P.edge[2], P.edge[3]);
    gl.uniform4f(u.uShadow, P.shadow[0], P.shadow[1], P.shadow[2], 0);
    const lean = clamp(presence, 0, 1) * 0.85;
    gl.uniform2f(u.uLightDir, DEFAULT_LIGHT[0] * (1 - lean) + ldx * lean, DEFAULT_LIGHT[1] * (1 - lean) + ldy * lean);
    gl.uniform1f(u.uLightMix, lean);
    gl.uniform4f(u.uPointerLight, lx, ly, P.pointerRadius, P.pointerLight * presence);
    // A non-finite uniform turns the fragment output into NaN, which some GPUs composite as solid black.
    const glow = still || !Number.isFinite(it.glowAt.x) || !Number.isFinite(it.glowAt.y) || !Number.isFinite(it.glowAt.r)
      ? 0 : Math.max(0, it.glow.x);
    gl.uniform4f(u.uGlow, it.glowAt.x, it.glowAt.y, it.glowAt.r, glow);
    gl.uniform1i(u.uBack, 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, backTex);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (document.hidden) { last = now; return; }
    const dt = last ? Math.min((now - last) / 1000, 1 / 20) : 1 / 60;
    last = now;
    reducedNow = REDUCED.matches;
    if (!reducedNow) time += dt;
    if (dirty) measure();
    const moving = step(dt, reducedNow);
    // With reduced motion the backdrop stands still and frames are drawn only when something changed.
    const live = !reducedNow;
    if (!dirty && !moving && (!live || now - lastPaint < 30)) return;
    drawBackdrop();
    drawPresent();
    for (const it of items) drawGlassItem(it, reducedNow);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
    dirty = false;
    lastPaint = now;
  }

  function invalidate() { dirty = true; }
  // A hidden tab pauses rAF, so the browser may drop the last presented WebGL frame.
  // Redraw once the page becomes visible again instead of showing a stale buffer.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    last = 0;
    dirty = true;
    if (!raf) raf = requestAnimationFrame(frame);
  });

  window.addEventListener('resize', () => { resize(); dirty = true; }, { passive: true });
  window.addEventListener('scroll', () => { dirty = true; }, { passive: true });
  window.addEventListener('pointermove', e => {
    pointer.x = e.clientX; pointer.y = e.clientY;
    pointer.active = e.pointerType !== 'touch';
    dirty = true;
  }, { passive: true });
  window.addEventListener('pointerdown', e => {
    pointer.x = e.clientX; pointer.y = e.clientY;
    pointer.down = true; dirty = true;
  }, { passive: true });
  const release = () => { if (pointer.down) { pointer.down = false; dirty = true; } };
  window.addEventListener('pointerup', release, { passive: true });
  window.addEventListener('pointercancel', release, { passive: true });
  document.documentElement.addEventListener('pointerleave', () => { pointer.active = false; dirty = true; });
  window.addEventListener('blur', () => { pointer.active = false; pointer.down = false; dirty = true; });
  REDUCED.addEventListener('change', () => { dirty = true; });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { dirty = true; });

  resize();
  measure();
  raf = requestAnimationFrame(frame);

  return {
    supported: true,
    invalidate,
    /** Brighten the glass around an element once (a value changed): the kit's "pulse". */
    pulse(target) {
      const el = typeof target === 'string' ? document.querySelector(target) : target;
      if (!el) return;
      const host = el.closest('[data-glass]');
      const it = items.find(candidate => candidate.el === host);
      if (!it) return;
      const r = el.getBoundingClientRect();
      const h = host.getBoundingClientRect();
      if (!h.width || !h.height) return;
      it.glowAt.x = r.left + r.width / 2 - (h.left + h.width / 2);
      it.glowAt.y = r.top + r.height / 2 - (h.top + h.height / 2);
      it.glowAt.r = Math.max(h.width, h.height) * 0.75;
      if (reducedNow) return;
      it.glow.x = 1.15; it.glow.v = 0;
      dirty = true;
    },
    destroy() { cancelAnimationFrame(raf); },
  };
}

let instance = null;
try {
  instance = createEngine();
} catch (error) {
  console.warn('Liquid Glass unavailable, keeping CSS glass:', error);
  instance = null;
}
document.documentElement.dataset.glass = instance ? 'ready' : 'fallback';

/** Glass API for app.js. Safe when WebGL2 is unavailable (every call is a no-op). */
export const liquidGlass = {
  get supported() { return !!instance; },
  pulse(target) { if (instance) instance.pulse(target); },
  invalidate() { if (instance) instance.invalidate(); },
};
// Video remains the decoder and playback clock. Only presentation belongs to WebGL.
// NONE is essential: the texture contains nonlinear source values, not browser-tonemapped RGB.
// https://registry.khronos.org/webgl/specs/latest/1.0/#PIXEL_STORAGE_PARAMETERS
//
// Pipeline reproduisant mpv vo=gpu-next (profil high-quality) pour HDR -> SDR :
// linearisation, IPT, tone map spline a pivot statique (pic de la source,
// comme mpv --hdr-compute-peak=no : la detection dynamique en lecture
// clignotait, la mesure arrivant une frame trop tard), contrast recovery 0.30,
// gamut map perceptual via LUT 3D ICh, sortie gamma 2.2 apres remap du point
// noir, dither blue noise 64x64. Reference : docs/research/mpv-pipeline.md,
// portee depuis libplacebo (tone_mapping.c, gamut_mapping.c, shaders/colorspace.c).
import { videoCodec } from './device.js';

const vertex = `#version 300 es
in vec2 position;
out vec2 uv;
void main() { uv = vec2(position.x, -position.y) * .5 + .5; gl_Position = vec4(position, 0., 1.); }
`;

// Conversion vers des unites « blanc SDR » (1.0 = 203 cd/m²), partagee par les
// shaders de mesure et le shader principal.
const pq = `
float pqOetf(float x) { x = pow(max(x, 0.), .1593017578125); return pow((.8359375 + 18.8515625 * x) / (1. + 18.6875 * x), 78.84375); }
float pqEotf(float x) { x = pow(clamp(x, 0., 1.), 1. / 78.84375); return pow(max(x - .8359375, 0.) / max(18.8515625 - 18.6875 * x, 1e-10), 1. / .1593017578125); }
float hlgOetfInv(float v) { return v <= .5 ? v * v / 3. : (exp((v - .55991073) / .17883277) + .28466892) / 12.; }
vec3 linearize(vec3 v, int transfer) {
  if (transfer == 1) return vec3(pqEotf(v.r), pqEotf(v.g), pqEotf(v.b)) * (10000. / 203.);
  v = vec3(hlgOetfInv(v.r), hlgOetfInv(v.g), hlgOetfInv(v.b));
  return v * (1000. / 203.) * pow(max(dot(v, vec3(.2627, .678, .0593)), 0.), .2);
}
`;

// Feature map pour le contrast recovery : I (IPT, encodee PQ) demi-resolution,
// sous-echantillonnee ensuite vers dst/3.5.
const featureFragment = `#version 300 es
precision highp float;
uniform sampler2D picture;
uniform int transfer;
uniform mat3 rgb2lms;
in vec2 uv;
out vec4 frag;
${pq}
void main() {
  vec3 rgb = linearize(max(texture(picture, uv).rgb, vec3(0.)), transfer);
  vec3 lms = rgb2lms * rgb;
  vec3 lp = vec3(pqOetf(lms.x * .0203), pqOetf(lms.y * .0203), pqOetf(lms.z * .0203));
  frag = vec4(.4 * lp.x + .4 * lp.y + .2 * lp.z, 0., 0., 1.);
}
`;

// Copie filtree : downsampling de la feature map et sortie directe pour les
// transferts non HDR (mpv fait early exit en SDR -> SDR).
const copyFragment = `#version 300 es
precision highp float;
uniform sampler2D picture;
in vec2 uv;
out vec4 frag;
void main() { frag = texture(picture, uv); }
`;

const mainFragment = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D picture;
uniform int transfer;
uniform mat3 rgb2lms;
uniform mat3 lms2rgb;
uniform sampler2D toneLut;
uniform float inputMin, inputRange, outputMin, outputMax;
uniform sampler2D featureMap;
uniform float recovery;
uniform sampler3D gamutLut;
uniform float gamutMin, gamutInvRange, gamutOn;
uniform float dstScale, dstOffset;
uniform sampler2D ditherLut;
in vec2 uv;
out vec4 frag;
${pq}
const mat3 LMS2IPT = mat3(0.4000, 4.4550, 0.8056, 0.4000, -4.8510, 0.3572, 0.2000, 0.3960, -1.1628);
const mat3 IPT2LMS = mat3(1.0, 1.0, 1.0, 0.0975689, -0.1138760, 0.0326151, 0.205226, 0.133217, -0.676887);

float toneMap(float x) {
  float t = clamp((x - inputMin) / inputRange, 0., 1.);
  return texture(toneLut, vec2((t * 255. + .5) / 256., .5)).r;
}

// Interpolation bicubique de la feature map basse resolution (4 taps
// bilineaires, meme poids que le shader libplacebo), puis
// mix(base, sharp + detail, 0.30).
vec3 recover(vec3 ipt, vec2 dims) {
  vec2 lpt = 1. / dims;
  vec2 fr = fract(uv * dims + .5);
  vec2 fr2 = fr * fr, inv = 1. - fr, inv2 = inv * inv;
  vec2 w0 = 1. / 6. * inv2 * inv;
  vec2 w1 = 2. / 3. - .5 * fr2 * (2. - fr);
  vec2 w2 = 2. / 3. - .5 * inv2 * (2. - inv);
  vec2 w3 = 1. / 6. * fr2 * fr;
  vec4 g = vec4(w0 + w1, w2 + w3);
  vec4 h = vec4(w1, w3) / g + inv.xyxy;
  h.xy -= 2.;
  vec4 p = uv.xyxy + lpt.xyxy * h;
  float l00 = texture(featureMap, p.xy).r;
  float l01 = texture(featureMap, p.xw).r;
  float l10 = texture(featureMap, p.zy).r;
  float l11 = texture(featureMap, p.zw).r;
  float lowres = clamp(mix(mix(l11, l10, g.y), mix(l01, l00, g.y), g.x), 0., 1.);
  float highres = clamp(ipt.x, 0., 1.);
  ipt.x = clamp(mix(toneMap(highres), toneMap(lowres) + highres - lowres, recovery), outputMin, outputMax);
  return ipt;
}

// LUT 3D ICh : I et C bornes, h cyclique (les noeuds 0 et 255 partagent la teinte).
vec3 gamutSample(vec3 idx) {
  vec3 coord = (vec3(clamp(idx.xy, 0., 1.), fract(idx.z)) * vec3(47., 31., 255.) + .5) / vec3(48., 32., 256.);
  return texture(gamutLut, coord).rgb;
}

void main() {
  // The texture is already decoded with the source matrix: the VUI wins when the stream
  // is tagged, and the container repeats the same matrix for untagged streams.
  vec3 rgb = linearize(max(texture(picture, uv).rgb, vec3(0.)), transfer);
  vec3 lms = rgb2lms * rgb;
  vec3 ipt = LMS2IPT * vec3(pqOetf(lms.x * .0203), pqOetf(lms.y * .0203), pqOetf(lms.z * .0203));
  float iOrig = ipt.x;
  ipt.x = recovery > 0. ? recover(ipt, vec2(textureSize(featureMap, 0))).x : toneMap(ipt.x);
  // Hull rescale : evite la sursaturation quand I monte, desature quand il descend.
  vec2 hull = vec2(iOrig, ipt.x);
  hull = ((hull - 6.) * hull + 9.) * hull;
  ipt.yz *= min(iOrig / max(ipt.x, 1e-6), hull.y / max(hull.x, 1e-6));
  if (gamutOn > 0.) {
    vec3 idx = vec3((ipt.x - gamutMin) * gamutInvRange, 2. * length(ipt.yz), .15915494 * atan(ipt.z, ipt.y) + .5);
    ipt = gamutSample(idx);
  }
  lms = IPT2LMS * ipt;
  lms = vec3(pqEotf(lms.x), pqEotf(lms.y), pqEotf(lms.z)) * (10000. / 203.);
  rgb = lms2rgb * lms;
  // Sortie gamma 2.2 avec remap du point noir (delinearize GAMMA22,
  // csp_min/csp_max = noir et blanc de la cible exprimes en 1/203 nit).
  rgb = pow(max(rgb * dstScale + dstOffset, 0.), vec3(1. / 2.2));
  float bias = texelFetch(ditherLut, ivec2(gl_FragCoord.xy) & 63, 0).r;
  frag = vec4(floor(rgb * 255. + bias) / 255., 1.);
}
`;

// --- Ports libplacebo (CPU) -------------------------------------------------

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
const mix = (a, b, t) => a + (b - a) * t;
const sstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
const nitsToPq = nits => {
  const p = Math.pow(Math.max(nits, 0) / 10000, .1593017578125);
  return Math.pow((.8359375 + 18.8515625 * p) / (1 + 18.6875 * p), 78.84375);
};
const pqDecode = v => {
  const p = Math.pow(Math.min(Math.max(v, 0), 1), 1 / 78.84375);
  return Math.pow(Math.max(p - .8359375, 0) / Math.max(18.8515625 - 18.6875 * p, 1e-10), 1 / .1593017578125);
};

// pl_tone_map_spline + st2094_pick_knee, entrees en unites PQ.
function splineLut(inputMin, inputMax, inputAvg, outputMin, outputMax) {
  const srcKnee = clamp(inputAvg > 0 ? inputAvg : mix(inputMin, inputMax, .4),
    mix(inputMin, inputMax, .1), mix(inputMin, inputMax, .8));
  const target = (srcKnee - inputMin) / (inputMax - inputMin);
  const adapted = mix(outputMin, outputMax, target);
  const tuning = 1 - sstep(.8, .4, target) * sstep(.1, .4, target);
  const dstKnee = clamp(mix(srcKnee, adapted, mix(.4, 1, tuning)),
    mix(outputMin, outputMax, .1), mix(outputMin, outputMax, .8));
  let slope = (dstKnee - outputMin) / (srcKnee - inputMin);
  const ratio = clamp(1.5 * (inputMax / outputMax - 1), .2, 1.2);
  slope = Math.pow(slope, (1 - .5) * ratio);
  const inMin = inputMin - srcKnee, inMax = inputMax - srcKnee;
  const outMin = outputMin - dstKnee, outMax = outputMax - dstKnee;
  const Pa = (outMin - slope * inMin) / (inMin * inMin), Pb = slope;
  const t2 = 2 * inMax * inMax;
  const Qa = (slope * inMax - outMax) / (inMax * t2), Qb = -3 * (slope * inMax - outMax) / t2, Qc = slope;
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    let x = inputMin + (inputMax - inputMin) * i / 255 - srcKnee;
    x = x > 0 ? ((Qa * x + Qb) * x + Qc) * x : (Pa * x + Pb) * x;
    lut[i] = clamp(x + dstKnee, outputMin, outputMax);
  }
  return lut;
}

// Matrices RGB <-> XYZ/LMS selon les primaires (pl_get_rgb2xyz_matrix,
// pl_ipt_rgb2lms : crosstalk 4 % * HPE * rgb2xyz, tout est en blanc D65 ici).
const PRIMARIES = {
  bt709: { red: [.64, .33], green: [.30, .60], blue: [.15, .06] },
  bt2020: { red: [.708, .292], green: [.17, .797], blue: [.131, .046] },
  smpte432: { red: [.68, .32], green: [.265, .69], blue: [.15, .06] },
  smpte170m: { red: [.63, .34], green: [.31, .595], blue: [.155, .07] },
  bt470bg: { red: [.64, .33], green: [.29, .60], blue: [.15, .06] },
};
function invert3(m) {
  const [a, b, c, d, e, f, g, h, k] = m;
  const A = e * k - f * h, B = -(d * k - f * g), C = d * h - e * g;
  const id = 1 / (a * A + b * B + c * C);
  return [A * id, (c * h - b * k) * id, (b * f - c * e) * id,
    B * id, (a * k - c * g) * id, (c * d - a * f) * id,
    C * id, (b * g - a * h) * id, (a * e - b * d) * id];
}
function mul3(a, b) {
  const out = new Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++)
    out[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return out;
}
const mv3 = (m, v) => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
const colMajor = m => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
function rgb2xyz({ red, green, blue }) {
  const X = [red[0] / red[1], green[0] / green[1], blue[0] / blue[1]];
  const Z = [(1 - red[0] - red[1]) / red[1], (1 - green[0] - green[1]) / green[1], (1 - blue[0] - blue[1]) / blue[1]];
  const wx = .3127 / .329, wz = (1 - .3127 - .329) / .329;
  const inv = invert3([X[0], X[1], X[2], 1, 1, 1, Z[0], Z[1], Z[2]]);
  const S = [inv[0] * wx + inv[1] + inv[2] * wz, inv[3] * wx + inv[4] + inv[5] * wz, inv[6] * wx + inv[7] + inv[8] * wz];
  return [S[0] * X[0], S[1] * X[1], S[2] * X[2], S[0], S[1], S[2], S[0] * Z[0], S[1] * Z[1], S[2] * Z[2]];
}
function iptRgb2lms(primaries) {
  const c = .04;
  return mul3(mul3([1 - 2 * c, c, c, c, 1 - 2 * c, c, c, c, 1 - 2 * c],
    [.40024, .7076, -.08081, -.2263, 1.16532, .0457, 0, 0, .91822]), rgb2xyz(primaries));
}
const pqOetf = x => { x = Math.pow(Math.max(x, 0), .1593017578125); return Math.pow((.8359375 + 18.8515625 * x) / (1 + 18.6875 * x), 78.84375); };
const ipt2lms = v => [v[0] + .0975689 * v[1] + .205226 * v[2],
  v[0] - .113876 * v[1] + .133217 * v[2], v[0] + .0326151 * v[1] - .676887 * v[2]];
// Le code gamut travaille en unites nits/10000 : pqOetf prend la lumiere
// lineaire normalisee, pqDecode rend la meme unite.
const rgb2ipt = (rgb, rgb2lms) => { const l = mv3(rgb2lms, rgb).map(pqOetf); return [.4 * l[0] + .4 * l[1] + .2 * l[2], 4.455 * l[0] - 4.851 * l[1] + .396 * l[2], .8056 * l[0] + .3572 * l[1] - 1.1628 * l[2]]; };
const ipt2rgb = (ipt, lms2rgb) => mv3(lms2rgb, ipt2lms(ipt).map(pqDecode));

// Tables cubiques precalculees pour PQ EOTF et OETF : accelerent gamutLut
// sans perdre en precision par rapport a Math.pow (< 1e-6 sur toute la LUT).
const PQ_SEGMENTS = 1024;
const OETF_MAX_U = 1.25;
const OETF_INV_SCALE = PQ_SEGMENTS / OETF_MAX_U;
const OETF_MIN_U = OETF_MAX_U / PQ_SEGMENTS;
let pqDecCoeff = null;
let pqOetfCoeff = null;

function fillCubicTable(raw, coeff) {
  for (let i = 0; i < PQ_SEGMENTS; i++) {
    const o = i << 2;
    if (i > 0 && i < PQ_SEGMENTS - 1) {
      const ym = raw[i - 1], y0 = raw[i], y1 = raw[i + 1], y2 = raw[i + 2];
      coeff[o] = -0.5 * ym + 1.5 * y0 - 1.5 * y1 + 0.5 * y2;
      coeff[o + 1] = ym - 2.5 * y0 + 2 * y1 - 0.5 * y2;
      coeff[o + 2] = -0.5 * ym + 0.5 * y1;
      coeff[o + 3] = y0;
    } else if (i === 0) {
      const y0 = raw[0], y1 = raw[1], y2 = raw[2], y3 = raw[3];
      const d1 = y1 - y0, d2 = y2 - y1, d3 = y3 - y2;
      const dd1 = (d2 - d1) * 0.5, dd2 = (d3 - d2) * 0.5, ddd = (dd2 - dd1) / 3;
      coeff[o] = ddd;
      coeff[o + 1] = dd1 - 3 * ddd;
      coeff[o + 2] = d1 - dd1 + 2 * ddd;
      coeff[o + 3] = y0;
    } else {
      const j = PQ_SEGMENTS - 3;
      const y0 = raw[j], y1 = raw[j + 1], y2 = raw[j + 2], y3 = raw[j + 3];
      const d1 = y1 - y0, d2 = y2 - y1, d3 = y3 - y2;
      const dd1 = (d2 - d1) * 0.5, dd2 = (d3 - d2) * 0.5, ddd = (dd2 - dd1) / 3;
      const A = ddd, B = dd1 - 3 * ddd, C = d1 - dd1 + 2 * ddd, D = y0;
      coeff[o] = A;
      coeff[o + 1] = 6 * A + B;
      coeff[o + 2] = 12 * A + 4 * B + C;
      coeff[o + 3] = 8 * A + 4 * B + 2 * C + D;
    }
  }
}

function initPqTables() {
  if (pqDecCoeff) return;
  const decRaw = new Float64Array(PQ_SEGMENTS + 1);
  const oetfRaw = new Float64Array(PQ_SEGMENTS + 1);
  for (let i = 0; i <= PQ_SEGMENTS; i++) {
    const f = i / PQ_SEGMENTS;
    decRaw[i] = pqDecode(f);
    const u = f * OETF_MAX_U, u2 = u * u, u4 = u2 * u2;
    oetfRaw[i] = pqOetf(u4 * u4);
  }
  pqDecCoeff = new Float64Array(PQ_SEGMENTS * 4);
  pqOetfCoeff = new Float64Array(PQ_SEGMENTS * 4);
  fillCubicTable(decRaw, pqDecCoeff);
  fillCubicTable(oetfRaw, pqOetfCoeff);
}

function fastPqDecode(v) {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  const f = v * PQ_SEGMENTS, i = f | 0, t = f - i, o = i << 2;
  return ((pqDecCoeff[o] * t + pqDecCoeff[o + 1]) * t + pqDecCoeff[o + 2]) * t + pqDecCoeff[o + 3];
}

function fastPqOetf(x) {
  if (x <= 0) return 0;
  const u = Math.sqrt(Math.sqrt(Math.sqrt(x)));
  if (u >= OETF_MAX_U || u < OETF_MIN_U) return pqOetf(x);
  const f = u * OETF_INV_SCALE, i = f | 0, t = f - i, o = i << 2;
  return ((pqOetfCoeff[o] * t + pqOetfCoeff[o + 1]) * t + pqOetfCoeff[o + 2]) * t + pqOetfCoeff[o + 3];
}

function float32ToFloat16(src) {
  const u32 = new Uint32Array(src.buffer, src.byteOffset, src.length);
  const out = new Uint16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const bits = u32[i];
    const sign = (bits >>> 16) & 0x8000;
    const exp = (bits >>> 23) & 0xff;
    const mant = bits & 0x7fffff;
    if (exp === 0xff) {
      out[i] = sign | 0x7c00 | (mant ? 0x0200 | (mant >>> 13) : 0);
    } else if (exp > 142) {
      out[i] = sign | 0x7c00;
    } else if (exp < 113) {
      if (exp < 102) out[i] = sign;
      else {
        const shift = 126 - exp;
        const m = mant | 0x800000;
        out[i] = sign | ((m + (1 << (shift - 1)) - 1 + ((m >>> shift) & 1)) >>> shift);
      }
    } else {
      const hExp = exp - 112;
      const rounded = mant + 0x0fff + ((mant >>> 13) & 1);
      out[i] = rounded & 0x800000 ? sign | ((hExp + 1) << 10) : sign | (hExp << 10) | (rounded >>> 13);
    }
  }
  return out;
}

// pl_gamut_map_generate « perceptual » : pour chaque noeud ICh, pics de gamut
// src/dst a cette teinte, mapping bidirectionnel protege par smoothstep
// (deadzone 0.30, strength 0.80), puis softclip mobius par canal RGB (genou
// 0.70). Les pics ne dependent que de la teinte : precalcules par tranche de h.
function gamutLut({ srcRgb2lms, srcLms2rgb, dstRgb2lms, dstLms2rgb }, minLuma, maxLuma) {
  initPqTables();
  const NI = 48, NC = 32, NH = 256, maxDelta = 5e-5;
  const minRgb = pqDecode(minLuma) - 1e-6, maxRgb = pqDecode(maxLuma) + 1e-6;
  const [s0, s1, s2, s3, s4, s5, s6, s7, s8] = srcLms2rgb;
  const [d0, d1, d2, d3, d4, d5, d6, d7, d8] = dstLms2rgb;
  const [r0, r1, r2, r3, r4, r5, r6, r7, r8] = dstRgb2lms;
  const [sd0, sd1, sd2, sd3, sd4, sd5, sd6, sd7, sd8] = mul3(dstRgb2lms, srcLms2rgb);

  const ingamut = (I, P, T, m0, m1, m2, m3, m4, m5, m6, m7, m8) => {
    const l0 = I + .0975689 * P + .205226 * T;
    if (l0 < minLuma || l0 > maxLuma) return false;
    const l1 = I - .113876 * P + .133217 * T;
    if (l1 < minLuma || l1 > maxLuma) return false;
    const l2 = I + .0326151 * P - .676887 * T;
    if (l2 < minLuma || l2 > maxLuma) return false;
    const p0 = fastPqDecode(l0), p1 = fastPqDecode(l1), p2 = fastPqDecode(l2);
    const v0 = m0 * p0 + m1 * p1 + m2 * p2;
    if (v0 < minRgb || v0 > maxRgb) return false;
    const v1 = m3 * p0 + m4 * p1 + m5 * p2;
    if (v1 < minRgb || v1 > maxRgb) return false;
    const v2 = m6 * p0 + m7 * p1 + m8 * p2;
    return v2 >= minRgb && v2 <= maxRgb;
  };
  const desatC = (I, cosH, sinH, Cmin, Cmax, m0, m1, m2, m3, m4, m5, m6, m7, m8) => {
    if (I <= minLuma || I >= maxLuma) return 0;
    const maxDI = I * maxDelta;
    let C = (Cmin + Cmax) * .5;
    while (Cmax - Cmin > maxDI) {
      if (ingamut(I, C * cosH, C * sinH, m0, m1, m2, m3, m4, m5, m6, m7, m8)) Cmin = C; else Cmax = C;
      C = (Cmin + Cmax) * .5;
    }
    return C;
  };
  const saturateC = (cosH, sinH, m0, m1, m2, m3, m4, m5, m6, m7, m8) => {
    const phi = .6180339887498948, phi2 = .38196601125010515;
    let de = maxLuma - minLuma, loI = minLuma, loC = 0, hiC = 0;
    let aI = minLuma + phi2 * de, aC = desatC(aI, cosH, sinH, 0, .5, m0, m1, m2, m3, m4, m5, m6, m7, m8);
    let bI = minLuma + phi * de, bC = desatC(bI, cosH, sinH, 0, .5, m0, m1, m2, m3, m4, m5, m6, m7, m8);
    while (de > maxDelta) {
      de *= phi;
      if (aC > bC) {
        hiC = bC; bI = aI; bC = aC;
        aI = loI + phi2 * de;
        aC = desatC(aI, cosH, sinH, Math.max(loC - maxDelta, 0), .5, m0, m1, m2, m3, m4, m5, m6, m7, m8);
      } else {
        loI = aI; loC = aC; aI = bI; aC = bC;
        bI = loI + phi * de;
        bC = desatC(bI, cosH, sinH, Math.max(hiC - maxDelta, 0), .5, m0, m1, m2, m3, m4, m5, m6, m7, m8);
      }
    }
    return aC > bC ? aC : bC;
  };
  const softclip = (value, source, target) => {
    if (target <= 0) return 0;
    const peak = source / target, x = Math.min(value / target, peak), j = .7;
    if (x <= j || peak <= 1) return value;
    const a = -j * j * (peak - 1) / (j * j - 2 * j + peak);
    const b = (j * j - 2 * j * peak + peak) / Math.max(1e-6, peak - 1);
    return (b * b + 2 * b * j + j * j) / (b - a) * (x + a) / (x + b) * target;
  };

  const lut = new Float32Array(NI * NC * NH * 4);
  const Is = new Float64Array(NI), Cs = new Float64Array(NC);
  for (let iI = 0; iI < NI; iI++) Is[iI] = mix(minLuma, maxLuma, iI / (NI - 1));
  for (let iC = 0; iC < NC; iC++) Cs[iC] = .5 * iC / (NC - 1);

  const sliceStride = NI * NC * 4;
  let o = 0;
  for (let ih = 0; ih < NH - 1; ih++) {
    const h = mix(-Math.PI, Math.PI, ih / (NH - 1));
    const cosH = Math.cos(h), sinH = Math.sin(h);
    const srcC = saturateC(cosH, sinH, s0, s1, s2, s3, s4, s5, s6, s7, s8);
    const dstC = saturateC(cosH, sinH, d0, d1, d2, d3, d4, d5, d6, d7, d8);
    const invMaxC = 1 / Math.max(srcC > dstC ? srcC : dstC, 1e-6);
    for (let iC = 0; iC < NC; iC++) {
      const C = Cs[iC];
      const P0 = C * cosH, T0 = C * sinH;
      const k = sstep(.3, 1, C * invMaxC) * .8;
      for (let iI = 0; iI < NI; iI++) {
        let I = Is[iI], P = P0, T = T0;
        if (k > 0) {
          const sl0 = fastPqDecode(I + .0975689 * P + .205226 * T);
          const sl1 = fastPqDecode(I - .113876 * P + .133217 * T);
          const sl2 = fastPqDecode(I + .0326151 * P - .676887 * T);
          const ml0 = fastPqOetf(sd0 * sl0 + sd1 * sl1 + sd2 * sl2);
          const ml1 = fastPqOetf(sd3 * sl0 + sd4 * sl1 + sd5 * sl2);
          const ml2 = fastPqOetf(sd6 * sl0 + sd7 * sl1 + sd8 * sl2);
          I += ((.4 * ml0 + .4 * ml1 + .2 * ml2) - I) * k;
          P += ((4.455 * ml0 - 4.851 * ml1 + .396 * ml2) - P) * k;
          T += ((.8056 * ml0 + .3572 * ml1 - 1.1628 * ml2) - T) * k;
        }
        const dl0 = I + .0975689 * P + .205226 * T;
        const dl1 = I - .113876 * P + .133217 * T;
        const dl2 = I + .0326151 * P - .676887 * T;
        const p0 = fastPqDecode(dl0), p1 = fastPqDecode(dl1), p2 = fastPqDecode(dl2);
        let vr = d0 * p0 + d1 * p1 + d2 * p2;
        let vg = d3 * p0 + d4 * p1 + d5 * p2;
        let vb = d6 * p0 + d7 * p1 + d8 * p2;
        const maxRGB = vr > vg ? (vr > vb ? vr : vb) : (vg > vb ? vg : vb);
        if (maxRGB > maxRgb || vr < minRgb || vg < minRgb || vb < minRgb || dl0 < 0 || dl0 > 1 || dl1 < 0 || dl1 > 1 || dl2 < 0 || dl2 > 1) {
          if (maxRGB > maxRgb) {
            vr = softclip(vr, maxRGB, maxRgb);
            vg = softclip(vg, maxRGB, maxRgb);
            vb = softclip(vb, maxRGB, maxRgb);
          }
          if (vr < minRgb) vr = minRgb;
          if (vg < minRgb) vg = minRgb;
          if (vb < minRgb) vb = minRgb;
          const ol0 = fastPqOetf(r0 * vr + r1 * vg + r2 * vb);
          const ol1 = fastPqOetf(r3 * vr + r4 * vg + r5 * vb);
          const ol2 = fastPqOetf(r6 * vr + r7 * vg + r8 * vb);
          lut[o++] = .4 * ol0 + .4 * ol1 + .2 * ol2;
          lut[o++] = 4.455 * ol0 - 4.851 * ol1 + .396 * ol2;
          lut[o++] = .8056 * ol0 + .3572 * ol1 - 1.1628 * ol2;
          lut[o++] = 0;
        } else {
          lut[o++] = I;
          lut[o++] = P;
          lut[o++] = T;
          lut[o++] = 0;
        }
      }
    }
  }
  // Slice 255 (+pi) matches slice 0 (-pi) bit-for-bit so linear hue wrapping stays seamless.
  lut.copyWithin((NH - 1) * sliceStride, 0, sliceStride);
  return lut;
}

const blueNoiseCache = new Map();
// pl_generate_blue_noise (void-and-cluster), 64x64, biais dans [0, 1).
function blueNoise(size) {
  const cached = blueNoiseCache.get(size);
  if (cached) return cached;
  const sizeb = Math.log2(size), size2 = size * size;
  const radius = (size >> 1) - 1, gs = radius * 2 + 1, gs2 = gs * gs;
  const sigma = -Math.log(1.5 / gs2) / radius, gauss = new Float64Array(size2);
  const mask1 = size - 1;
  const xy = (x, y) => (x & mask1) | ((y & mask1) << sizeb);
  for (let gy = 0; gy <= radius; gy++) for (let gx = 0; gx <= gy; gx++) {
    const v = Math.exp(-Math.hypot(gx - radius, gy - radius) * sigma) / gs2;
    gauss[xy(gx, gy)] = gauss[xy(gy, gx)] = gauss[xy(gx, gs - 1 - gy)] = gauss[xy(gy, gs - 1 - gx)] =
      gauss[xy(gs - 1 - gx, gy)] = gauss[xy(gs - 1 - gy, gx)] = gauss[xy(gs - 1 - gx, gs - 1 - gy)] = gauss[xy(gs - 1 - gy, gs - 1 - gx)] = v;
  }
  const acc = new Float64Array(size2), order = new Uint32Array(size2);
  const middle = xy(radius, radius), mask = size2 - 1;
  let pick = 0;
  for (let c = 0; c < size2; c++) {
    order[pick] = c;
    acc[pick] = Infinity;
    const offset = (middle + size2 - pick) & mask;
    const split = size2 - offset;
    let nextMin = Infinity, nextPick = 0;
    for (let i = 0; i < split; i++) {
      const v = acc[i] += gauss[i + offset];
      if (v < nextMin) { nextMin = v; nextPick = i; }
    }
    for (let i = split; i < size2; i++) {
      const v = acc[i] += gauss[i - split];
      if (v < nextMin) { nextMin = v; nextPick = i; }
    }
    pick = nextPick;
  }
  const lut = new Uint8Array(size2);
  for (let i = 0; i < size2; i++) lut[i] = Math.floor(order[i] * 255 / size2);
  blueNoiseCache.set(size, lut);
  return lut;
}

// Cible SDR calibree sur le poste de reference : le gate mpv tourne avec
// --target-peak=75 (blanc SDR Windows mesure, cf. docs de capture #9) et le
// contraste infere 1000:1 donne un noir a 0.075 nit.
const TARGET_NITS = 75, TARGET_CONTRAST = 1000;
const TARGET_BLACK = TARGET_NITS / TARGET_CONTRAST;
const GAMUT_MIN = nitsToPq(TARGET_BLACK), GAMUT_MAX = nitsToPq(TARGET_NITS);

// Une entrée par primaires source : la cible, elle, ne change pas.
const gamutLutCache = new Map();
const gamutMatrices = ({ rgb2lms, lms2rgb, dstRgb2lms, dstLms2rgb }) =>
  ({ srcRgb2lms: rgb2lms, srcLms2rgb: lms2rgb, dstRgb2lms, dstLms2rgb });
function cachedGamutLut(parameters) {
  let entry = gamutLutCache.get(parameters.primaries);
  if (!entry) {
    entry = { f32: gamutLut(gamutMatrices(parameters), GAMUT_MIN, GAMUT_MAX), f16: null };
    gamutLutCache.set(parameters.primaries, entry);
  }
  return entry;
}

// Calculées sur le fil principal, les tables bloquaient la page 150 à 220 ms sur un PC et
// environ une seconde sur un processeur six fois plus lent, pile quand le film doit se charger.
// Rend null quand elles sont déjà là ou que le navigateur refuse le worker : uploadTables()
// les calcule alors sur place. Même issue si le worker échoue ou ne répond jamais, sans quoi
// le rendu ne serait jamais prêt et retiendrait toute la séance.
const TABLES_TIMEOUT_MS = 10_000;
const pendingTables = new Map();
function prepareTables(parameters) {
  const { primaries } = parameters;
  if (parameters.sameGamut || gamutLutCache.has(primaries)) return null;
  if (pendingTables.has(primaries)) return pendingTables.get(primaries);
  let worker;
  try { worker = new Worker(new URL('./color-lut-worker.js', import.meta.url), { type: 'module' }); }
  catch { return null; }
  const pending = new Promise(resolve => {
    const done = () => { clearTimeout(timer); worker.terminate(); pendingTables.delete(primaries); resolve(); };
    const timer = setTimeout(done, TABLES_TIMEOUT_MS);
    worker.onmessage = ({ data }) => {
      gamutLutCache.set(primaries, { f32: data.gamut, f16: null }); blueNoiseCache.set(64, data.noise); done();
    };
    worker.onerror = done;
    worker.postMessage({ matrices: gamutMatrices(parameters), min: GAMUT_MIN, max: GAMUT_MAX });
  });
  pendingTables.set(primaries, pending);
  return pending;
}

// Briques pures du pipeline, réutilisées par le modèle de référence de
// scripts/check-colors.js (le décodage y reste remodélisé indépendamment).
export const pipeline = { splineLut, gamutLut, blueNoise, float32ToFloat16, rgb2ipt, ipt2rgb, iptRgb2lms, invert3, nitsToPq, PRIMARIES, TARGET_NITS, TARGET_BLACK };

// Mark Windows hosts on the root element so the Firefox anti-MPO overlay only
// activates on Windows instead of penalizing Android, macOS or Linux Gecko GPUs.
export function markWindowsOs(doc = globalThis.document, nav = globalThis.navigator) {
  const root = doc?.documentElement;
  if (!root?.dataset) return false;
  const ua = nav?.userAgent ?? '';
  const platform = nav?.userAgentData?.platform ?? nav?.platform ?? '';
  const windows = /Windows|Win32|Win64|WOW64/i.test(platform) || /Windows NT/i.test(ua);
  if (windows) root.dataset.os = 'windows';
  else delete root.dataset.os;
  return windows;
}
markWindowsOs();

export function colorParameters(color) {
  const matrix = { bt709: 1, bt2020nc: 1, smpte170m: 1, bt470bg: 1 }[color.matrix];
  const primaries = PRIMARIES[color.primaries];
  const transfer = { bt709: 0, smpte170m: 0, bt2020_10: 0, bt2020_12: 0, smpte2084: 1, 'arib-std-b67': 2, 'iec61966-2-1': 3 }[color.transfer];
  if (color.version !== 1 || !matrix || !primaries || transfer === undefined) throw new Error('Format couleur non pris en charge.');
  const rgb2lms = iptRgb2lms(primaries), lms2rgb = invert3(rgb2lms);
  const dstRgb2lms = iptRgb2lms(PRIMARIES.bt709), dstLms2rgb = invert3(dstRgb2lms);
  return {
    transfer,
    primaries: color.primaries,
    peakNits: color.peakNits || (transfer === 1 ? 10000 : 1000),
    rgb2lms, lms2rgb, dstRgb2lms, dstLms2rgb,
    sameGamut: color.primaries === 'bt709',
  };
}

// Le rendu WebGL ne sert qu'aux transferts HDR : en SDR tous les navigateurs
// affichent la meme chose et la video native suffit, ce qui epargne
// texImage2D 4K par frame aux GPU qui ne suivent pas.
export function colorNeedsRenderer(color) {
  if (color?.version !== 1) return true;
  return ['smpte2084', 'arib-std-b67'].includes(color.transfer);
}

// Sur un ecran HDR la video native presente le PQ/HLG avec la fidelite du
// passthrough de mpv, a cout GPU nul : le shader n'y sert plus. Les champs HDR
// de decodingInfo confirment que le pipeline video sait presenter ce flux en
// HDR ; la ou ils ne sont pas implementes ils sont ignores et la reponse ne
// porte que sur le codec, ce qui reste un garde-fou utile.
export async function nativeHdrPipeline(rendition, bitrate) {
  try {
    const pq = rendition.color?.transfer === 'smpte2084';
    const info = await navigator.mediaCapabilities?.decodingInfo({
      type: window.MediaSource ? 'media-source' : 'file',
      video: {
        contentType: `video/mp4${rendition.codecs ? `; codecs="${videoCodec(rendition.codecs)}"` : ''}`,
        width: rendition.width || 1920, height: rendition.height || 1080,
        bitrate: bitrate || 20_000_000, framerate: 24,
        transferFunction: pq ? 'pq' : 'hlg',
        colorGamut: rendition.color?.primaries === 'bt2020' ? 'rec2020' : 'srgb',
        ...(pq ? { hdrMetadataType: 'smpteSt2086' } : {}),
      },
    });
    return Boolean(info?.supported);
  } catch { return false; }
}

// Wait briefly for the browser to restore a lost WebGL context before failing playback.
const CONTEXT_RESTORE_MS = 2000;
// Chrome, Edge et les autres navigateurs Chromium annoncent tous ce fabricant.
const chromium = () => globalThis.navigator?.vendor === 'Google Inc.';

export class ColorRenderer {
  constructor(video, color, onFailure, onEvent) {
    this.video = video; this.onFailure = onFailure; this.onEvent = onEvent;
    this.listeners = []; this.disposed = false; this.failed = false; this.contextLost = false;
    this.contextRestoreMs = CONTEXT_RESTORE_MS;
    // Compteurs lus par la télémétrie : tirages réussis, erreurs de draw().
    this.drawn = 0; this.errors = 0;
    this.emit = fields => { try { this.onEvent?.('renderer', fields); } catch { } };
    this.parameters = colorParameters(color);
    this.canvas = document.createElement('canvas'); this.canvas.className = 'color-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.captions = document.createElement('div'); this.captions.className = 'color-captions';
    const gl = this.canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!gl || !gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT).precision) throw new Error('Le rendu des couleurs nécessite l’accélération graphique.');
    this.gl = gl;
    try {
      const { transfer } = this.parameters;
      // Une image est déjà là quand la fenêtre passe d'un écran HDR à un écran SDR en plein film :
      // les tables se calculent sur place, car attendre le worker figerait toute la séance.
      const tables = (transfer === 1 || transfer === 2) && video.readyState < 2 ? prepareTables(this.parameters) : null;
      this.pending = Boolean(tables);
      this.initGL();
      // Les scripts de mesure attendent cette promesse avant de lire une image.
      this.prepared = tables?.then(() => {
        this.pending = false;
        // Contexte perdu entre-temps : initGL() enverra les tables à sa restauration.
        if (this.disposed || this.contextLost) return;
        this.uploadTables(); this.draw();
      });
      video.parentElement.append(this.canvas, this.captions);
      this.showNative(false);
      this.listen(this.canvas, 'webglcontextlost', event => {
        event.preventDefault();
        this.contextLost = true;
        this.ready = false;
        this.featureSize = null;
        clearTimeout(this.retryTimer);
        clearTimeout(this.restoreTimer);
        this.stopLoop();
        this.showNative(true);
        this.emit({ ctx: 'lost' });
        this.restoreTimer = setTimeout(() => {
          this.restoreTimer = undefined;
          if (this.disposed || !this.contextLost || this.failed) return;
          this.failed = true;
          this.emit({ ctx: 'restore-timeout' });
          this.onFailure('Le rendu des couleurs a été interrompu. Rechargez la page.');
        }, this.contextRestoreMs);
      });
      this.listen(this.canvas, 'webglcontextrestored', () => {
        clearTimeout(this.restoreTimer);
        this.restoreTimer = undefined;
        if (this.disposed || this.failed) return;
        try {
          this.initGL();
          this.contextLost = false;
          this.failed = false;
          this.drawErrors = 0;
          this.lastTotalFrames = undefined;
          this.lastTime = undefined;
          this.lastStamp = undefined;
          this.showNative(false);
          this.emit({ ctx: 'restored' });
          this.draw();
          this.startLoop();
        } catch (error) {
          this.failed = true;
          this.emit({ ctx: 'restore-failed', reason: error.message });
          this.onFailure('Le rendu des couleurs a été interrompu. Rechargez la page.');
        }
      });
      for (const event of ['loadeddata', 'canplay', 'pause']) this.listen(video, event, () => this.draw());
      // Une frame déjà présentée est sautée : un seek ou un changement de flux
      // repart d'un compteur vierge pour forcer le rendu de la frame suivante.
      for (const event of ['seeked', 'resize']) this.listen(video, event, () => {
        this.lastTotalFrames = undefined; this.lastTime = undefined; this.lastStamp = undefined; this.draw();
      });
      // video.play() met ~80-250 ms à amorcer le décodeur : aucune sonde GPU
      // synchrone pendant la reprise, le pipeline reste sans stall.
      for (const event of ['play', 'playing']) this.listen(video, event, () => { this.resumeGraceUntil = performance.now() + 2500; });
      // Chrome tient la vidéo transparente pour invisible et n'en renouvelle les
      // images que 250 ms après play() : un rappel rVFC redemandé là la réveille.
      this.listen(video, 'play', () => this.watchFrames());
      this.resizeObserver = new ResizeObserver(([entry]) => {
        this.displayWidth = entry.contentRect.width; this.displayHeight = entry.contentRect.height; this.draw();
      });
      this.resizeObserver.observe(video);
      this.listen(window, 'resize', () => { this.captionsLayoutKey = null; this.draw(); });
      this.listen(video.textTracks, 'change', () => this.updateCaptions());
      this.listen(video.textTracks, 'addtrack', event => this.watchTrack(event.track));
      for (const track of video.textTracks) this.watchTrack(track);
      this.watchFrames();
      this.draw(false);
      this.startLoop();
    } catch (error) { this.dispose(); throw error; }
  }
  initGL() {
    const { gl, parameters } = this;
    const shaders = [];
    this.featureSize = null;
    this.toneTex = null; this.featureTex = null; this.featureLowTex = null;
    this.gamutTex = null; this.ditherTex = null;
    this.featureFbo = null; this.featureLowFbo = null;
    try {
      const build = frag => {
        const program = gl.createProgram();
        for (const [type, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, frag]]) {
          const shader = gl.createShader(type); shaders.push(shader); gl.shaderSource(shader, text); gl.compileShader(shader);
          if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
          gl.attachShader(program, shader);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
        return program;
      };
      const hdr = parameters.transfer === 1 || parameters.transfer === 2;
      this.programs = { copy: build(copyFragment) };
      if (hdr) Object.assign(this.programs, { feature: build(featureFragment), main: build(mainFragment) });
      this.u = {};
      this.buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      for (const [name, program] of Object.entries(this.programs)) {
        gl.useProgram(program);
        const attribute = gl.getAttribLocation(program, 'position');
        gl.enableVertexAttribArray(attribute); gl.vertexAttribPointer(attribute, 2, gl.FLOAT, false, 0, 0);
        this.u[name] = new Proxy({}, { get: (cache, key) => cache[key] ??= gl.getUniformLocation(program, key) });
      }
      this.texture = this.createTexture(0, gl.LINEAR);
      if (hdr) {
        // Pic statique tire des metadonnees de la source (MaxCLL, mastering,
        // 1000 nits sinon), comme mpv --hdr-compute-peak=no : la LUT de ton est
        // donc fixe. inMax >= min(cible, 100 nits) comme pl_tone_map_params_infer.
        const inMin = nitsToPq(1e-6);
        let outMin = nitsToPq(TARGET_BLACK), outMax = nitsToPq(TARGET_NITS);
        const inMax = Math.max(nitsToPq(parameters.peakNits), Math.min(outMax, nitsToPq(100)));
        if (Math.abs(inMin - outMin) < 1e-6) outMin = inMin;
        if (Math.abs(inMax - outMax) < 1e-6) outMax = inMax;
        outMax = Math.min(outMax, inMax);
        this.tone = { inMin, inRange: inMax - inMin, outMin, outMax };
        // Prefer full float32 linear filtering when supported (exact match to
        // reference math), falling back to core WebGL2 half-float linear filtering.
        const floatLinear = !!gl.getExtension('OES_texture_float_linear');
        this.floatLinear = floatLinear;
        const toneData = splineLut(inMin, inMax, 0, outMin, outMax);
        this.toneTex = this.createTexture(1, gl.LINEAR);
        if (floatLinear) gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 256, 1, 0, gl.RED, gl.FLOAT, toneData);
        else gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, 256, 1, 0, gl.RED, gl.HALF_FLOAT, float32ToFloat16(toneData));
        this.featureTex = this.createTexture(2, gl.LINEAR);
        this.featureLowTex = this.createTexture(3, gl.LINEAR);
        if (!this.pending) this.uploadTables();
        this.featureFbo = gl.createFramebuffer(); this.featureLowFbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        // EXT_color_buffer_float est quasi universel en WebGL2 : sans lui le
        // contrast recovery est saute.
        this.floatExt = !!gl.getExtension('EXT_color_buffer_float');
        this.recovery = this.floatExt ? .3 : 0;
        const u = this.u;
        gl.useProgram(this.programs.feature);
        gl.uniform1i(u.feature.transfer, parameters.transfer);
        gl.uniformMatrix3fv(u.feature.rgb2lms, false, colMajor(parameters.rgb2lms));
        gl.useProgram(this.programs.main);
        gl.uniform1i(u.main.transfer, parameters.transfer);
        gl.uniformMatrix3fv(u.main.rgb2lms, false, colMajor(parameters.rgb2lms));
        gl.uniformMatrix3fv(u.main.lms2rgb, false, colMajor(parameters.dstLms2rgb));
        gl.uniform1i(u.main.toneLut, 1);
        gl.uniform1i(u.main.featureMap, 3);
        gl.uniform1i(u.main.gamutLut, 4);
        gl.uniform1i(u.main.ditherLut, 5);
        gl.uniform1f(u.main.gamutMin, GAMUT_MIN);
        gl.uniform1f(u.main.gamutInvRange, 1 / (GAMUT_MAX - GAMUT_MIN));
        gl.uniform1f(u.main.gamutOn, parameters.sameGamut ? 0 : 1);
        // delinearize の黒点スケール: csp_min/csp_max は黒と白を 1/203 nit で表した値
        gl.uniform1f(u.main.dstScale, 203 / (TARGET_NITS - TARGET_BLACK));
        gl.uniform1f(u.main.dstOffset, -TARGET_BLACK / (TARGET_NITS - TARGET_BLACK));
      }
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.disable(gl.DITHER);
      if ('drawingBufferColorSpace' in gl) gl.drawingBufferColorSpace = 'srgb';
    } finally { for (const shader of shaders) gl.deleteShader(shader); }
  }
  createTexture(unit, filter = this.gl.NEAREST, target = this.gl.TEXTURE_2D) {
    const { gl } = this, tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target, tex);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (target === gl.TEXTURE_3D) gl.texParameteri(target, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    return tex;
  }
  uploadTables() {
    const { gl, parameters } = this;
    if (!parameters.sameGamut) {
      const entry = cachedGamutLut(parameters);
      this.gamutTex = this.createTexture(4, gl.LINEAR, gl.TEXTURE_3D);
      if (this.floatLinear) gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA32F, 48, 32, 256, 0, gl.RGBA, gl.FLOAT, entry.f32);
      else gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, 48, 32, 256, 0, gl.RGBA, gl.HALF_FLOAT, entry.f16 ??= float32ToFloat16(entry.f32));
    }
    this.ditherTex = this.createTexture(5);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 64, 64, 0, gl.RED, gl.UNSIGNED_BYTE, blueNoise(64));
  }
  // Même couverte par le canvas opaque, la vidéo HDR native était recomposée par
  // Chrome au passage en plein écran, et l'image gelait 2 s le temps qu'il compile
  // sa propre conversion. L'opacité nulle la sort de la composition et laisse
  // passer les clics, quand visibility: hidden faisait sauter des images. Réservé à
  // Chromium, seul à figer.
  showNative(on) {
    if (chromium()) this.video.style.opacity = on ? '' : '0';
  }
  watchFrames() {
    const { video } = this;
    video.cancelVideoFrameCallback?.(this.callback);
    this.callback = video.requestVideoFrameCallback?.(() => { this.presented = true; this.watchFrames(); });
  }
  // Instant exact, en microsecondes, de l'image que texImage2D lirait maintenant.
  // Firefox 162 le donne en secondes entières, qui ne distinguent rien : écarté.
  frameStamp() {
    if (typeof VideoFrame !== 'function') return undefined;
    try {
      const frame = new VideoFrame(this.video), { timestamp } = frame;
      frame.close();
      if (timestamp > this.video.currentTime + 1) return timestamp;
    } catch { }
  }
  // La vidéo montre-t-elle encore l'image du dernier tirage ? L'instant exact tranche.
  // Sans lui, le compteur d'images peut bouger en retard ou une seule fois pour deux
  // images, et rVFC omet des rappels : on les réunit, et on retire quand l'image
  // suivante est due. Ces indices évitent aussi de lire l'instant à chaque tour, sauf
  // sous Chromium : la lecture y est gratuite et les indices trop en retard.
  sameFrame(total, now) {
    const age = now - this.countedAt;
    const hint = this.presented || total !== this.lastTotalFrames
      || (total ? age >= .75 * this.period && age < 4 * this.period : this.lastTime !== this.video.currentTime);
    if (!hint && !chromium()) return true;
    this.stamp = this.frameStamp();
    if (this.stamp === undefined || this.lastStamp === undefined) return !hint;
    // Un rappel l'emporte sur un instant qui n'aurait pas bougé, l'image ne peut pas
    // rester figée. Ceux de Chromium arrivent un rafraîchissement après l'image.
    return this.stamp === this.lastStamp && (chromium() || !this.presented);
  }
  // Un tirage au plus par rafraîchissement d'écran, dédupliqué par draw(). Cadencer
  // le rendu sur les seuls rappels rVFC perdait chaque image dont le rappel manquait :
  // 22 % d'un film 24p à 60 Hz et 59 % d'un film 60p sous Firefox.
  startLoop() {
    this.stopLoop();
    const tick = () => {
      if (this.disposed || this.failed || this.contextLost) return;
      this.raf = requestAnimationFrame(tick);
      if (!this.video.paused || this.presented) this.draw(false);
    };
    this.raf = requestAnimationFrame(tick);
  }
  stopLoop() {
    cancelAnimationFrame(this.raf);
    this.raf = undefined;
  }
  listen(target, event, handler) { target.addEventListener(event, handler); this.listeners.push(() => target.removeEventListener(event, handler)); }
  watchTrack(track) { this.listen(track, 'cuechange', () => this.updateCaptions()); this.updateCaptions(); }
  updateCaptions() {
    // iPadOS expose parfois une piste HLS sous plusieurs TextTrack en mode showing :
    // sans déduplication la même cue serait dessinée une fois par doublon.
    const seen = new Set();
    const keys = [];
    const cues = [];
    for (const track of this.video.textTracks) {
      if (track.mode !== 'showing' || (track.kind !== 'subtitles' && track.kind !== 'captions')) continue;
      for (const cue of track.activeCues ?? []) {
        const key = `${cue.startTime}-${cue.endTime}-${cue.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        keys.push(key);
        cues.push(cue);
      }
    }
    const line = cues[0]?.line, bottom = typeof line === 'number' && !cues[0].snapToLines ? 100 - line : 16;
    const subtitleSize = this.video.closest?.('.video-stage')?.style?.getPropertyValue?.('--subtitle-size') ?? '';
    const cuesKey = keys.join('\0');
    const layoutKey = `${bottom}|${subtitleSize}|${this.displayWidth ?? ''}x${this.displayHeight ?? ''}`;
    if (cuesKey === this.captionsCuesKey && layoutKey === this.captionsLayoutKey) return;
    if (cuesKey !== this.captionsCuesKey) {
      this.captions.replaceChildren(...cues.map(cue => {
        const div = document.createElement('div'); div.append(cue.getCueAsHTML()); return div;
      }));
      this.captionsCuesKey = cuesKey;
    }
    this.captionsLayoutKey = layoutKey;
    this.captions.style.bottom = `${bottom}%`;
    // Lifted over the control bar of a short phone picture, a long cue grows
    // past the top edge: it stops there and overlaps the bar instead.
    const top = cues.length ? this.captions.offsetTop : 0;
    if (top < 0) this.captions.style.bottom = `calc(${bottom}% + ${top}px)`;
  }
  render(width, height) {
    const { gl, u } = this;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.texture);
    if (this.recovery > 0) {
      const fw = Math.max(1, width >> 1), fh = Math.max(1, height >> 1);
      const lw = Math.max(1, Math.floor(width / 3.5)), lh = Math.max(1, Math.floor(height / 3.5));
      if (this.featureSize?.[0] !== width || this.featureSize?.[1] !== height) {
        this.featureSize = [width, height];
        for (const [tex, w, h] of [[this.featureTex, fw, fh], [this.featureLowTex, lw, lh]]) {
          gl.activeTexture(gl.TEXTURE15); gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, w, h, 0, gl.RED, gl.HALF_FLOAT, null);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.featureFbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.featureTex, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.featureLowFbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.featureLowTex, 0);
      }
      gl.useProgram(this.programs.feature);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.featureFbo);
      gl.viewport(0, 0, fw, fh);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.useProgram(this.programs.copy);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.featureLowFbo);
      gl.viewport(0, 0, lw, lh);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.featureTex);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.texture);
    }
    gl.useProgram(this.programs.main);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    const { inMin, inRange, outMin, outMax } = this.tone;
    gl.uniform1f(u.main.inputMin, inMin); gl.uniform1f(u.main.inputRange, inRange);
    gl.uniform1f(u.main.outputMin, outMin); gl.uniform1f(u.main.outputMax, outMax);
    gl.uniform1f(u.main.recovery, this.recovery > 0 ? this.recovery : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  draw(force = true) {
    const { video, gl, canvas } = this;
    if (this.disposed || this.failed || this.contextLost || this.pending || document.hidden || video.readyState < 2 || !video.videoWidth || video.seeking) return;
    try {
      // Match physical display pixels, including letterboxing, without upscaling the source.
      const ratio = window.devicePixelRatio || 1;
      const scale = Math.min(1, (this.displayWidth || video.videoWidth) * ratio / video.videoWidth,
        (this.displayHeight || video.videoHeight) * ratio / video.videoHeight);
      const width = Math.max(1, Math.round(video.videoWidth * scale)), height = Math.max(1, Math.round(video.videoHeight * scale));
      const resized = canvas.width !== width || canvas.height !== height;
      const totalFrames = video.getVideoPlaybackQuality?.().totalVideoFrames;
      // 120-240 Hz displays must not re-upload duplicate 4K textures.
      const now = performance.now();
      this.stamp = undefined;
      if (!force && !resized && this.sameFrame(totalFrames, now)) { this.presented = false; return; }
      const stamp = this.stamp ?? this.frameStamp();
      if (resized) {
        const maximum = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        if (video.videoWidth > maximum || video.videoHeight > maximum) throw new Error('Définition vidéo non prise en charge par le rendu des couleurs.');
        canvas.width = width; canvas.height = height;
      }
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      if (this.programs?.main) this.render(width, height);
      else { gl.viewport(0, 0, width, height); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); }
      // Keep error detection without a synchronous GPU round trip on every frame.
      // Pendant la reprise (2,5 s après play), aucune sonde synchrone ne doit
      // bloquer le pipeline : getError et readPixels figent le GPU/IPC de Chrome
      // (15-80 ms) et font chuter la reprise sous 24 fps. Dès que l'import
      // texture est prouvé (importVerified), readPixels n'est plus jamais appelé.
      const resuming = this.ready && !this.drawErrors && now < (this.resumeGraceUntil ?? 0);
      const settled = this.ready && this.importVerified && !this.drawErrors && !resized && !video.paused;
      if (!resuming && !settled &&
        (!this.ready || resized || this.drawErrors || video.paused || now - this.lastErrorCheck >= 2000)) {
        this.lastErrorCheck = now;
        if (gl.getError() !== gl.NO_ERROR) throw new Error('Le rendu des couleurs a été interrompu. Rechargez la page.');
        // Sur certains appareils texImage2D ne reçoit jamais les pixels de la vidéo et la
        // texture garde une couleur sentinelle uniforme (violet sous Firefox Android,
        // bugzilla 1884282). On détecte la frame uniforme et la vidéo native reprend le relais.
        // Une frame en pause peut être légitimement unie : le test n'a de sens qu'en lecture.
        // La vidéo native affiche alors ses propres sous-titres : l'overlay se tait aussi.
        // Un film commence souvent par plusieurs secondes de noir : un tirage noir uni ne
        // prouve rien et la sonde continue. Masquer le canvas là-dessus laissait voir la
        // vidéo native délavée sur la première vraie image. Un import resté noir 30 s
        // (15 sondes) est quand même traité comme mort.
        const sample = !video.paused && !this.importVerified ? this.deadImport() : null;
        this.blackStreak = sample === 'black' ? (this.blackStreak || 0) + 1 : 0;
        if (sample !== null && (sample !== 'black' || this.blackStreak >= 15)) {
          // Un seul tirage uniforme peut etre une frame noire du film : on ne
          // bascule sur la video native qu'apres deux checks morts d'affilee,
          // sinon le canvas clignote sur les imports intermittents. Un tirage
          // non uniforme prouve l'import : readPixels ne sert alors plus jamais
          // jusqu'à la fin de la lecture.
          const deadFrame = sample !== false;
          this.deadStreak = deadFrame ? (this.deadStreak || 0) + 1 : 0;
          if (deadFrame) {
            const dead = this.deadStreak >= 2;
            if (dead !== (this.canvas.style.visibility === 'hidden'))
              try { this.onEvent?.('renderer-hidden', { uniform: dead }); } catch { }
            this.canvas.style.visibility = dead ? 'hidden' : '';
            this.showNative(dead);
            this.captions.style.display = dead ? 'none' : '';
          } else {
            this.importVerified = true;
            if (this.canvas.style.visibility === 'hidden')
              try { this.onEvent?.('renderer-hidden', { uniform: false }); } catch { }
            this.canvas.style.visibility = '';
            this.showNative(false);
            this.captions.style.display = '';
          }
        }
      }
      this.lastTime = video.currentTime; this.lastStamp = stamp; this.presented = false;
      if (totalFrames !== this.lastTotalFrames) {
        const step = (now - this.countedAt) / (totalFrames - this.lastTotalFrames);
        if (step > 0 && step < 100) this.period = (this.period ?? step) + (step - (this.period ?? step)) / 16;
        this.countedAt = now; this.lastTotalFrames = totalFrames;
      }
      this.drawErrors = 0; this.drawn++;
      if (!this.ready) { this.ready = true; canvas.dataset.ready = 'true'; }
    } catch (error) {
      if (gl.isContextLost?.()) { this.contextLost = true; return; }
      // Texture upload can fail while the first frame is still being presented: retry before giving up.
      this.errors++;
      if ((this.drawErrors = (this.drawErrors || 0) + 1) < 8) { clearTimeout(this.retryTimer); this.retryTimer = setTimeout(() => this.draw(), 400); }
      else { this.failed = true; try { this.onEvent?.('renderer', { ctx: 'failed', reason: error.message }); } catch { } this.onFailure(error.message); }
    }
  }
  get size() { return { w: this.canvas.width, h: this.canvas.height }; }
  deadImport() {
    const { gl, canvas } = this, pixel = new Uint8Array(4);
    let reference;
    for (const [x, y] of [[.1, .1], [.3, .7], [.5, .5], [.7, .2], [.9, .8]]) {
      gl.readPixels(canvas.width * x | 0, canvas.height * y | 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      if (!reference) reference = [...pixel];
      else if (pixel[0] !== reference[0] || pixel[1] !== reference[1] || pixel[2] !== reference[2]) return false;
    }
    return reference[0] <= 3 && reference[1] <= 3 && reference[2] <= 3 ? 'black' : true;
  }
  dispose() {
    this.disposed = true; clearTimeout(this.retryTimer); clearTimeout(this.restoreTimer); this.listeners.forEach(remove => remove());
    this.resizeObserver?.disconnect();
    this.stopLoop();
    this.video.cancelVideoFrameCallback?.(this.callback);
    this.showNative(true);
    if (this.gl) {
      for (const tex of [this.texture, this.toneTex, this.featureTex, this.featureLowTex, this.gamutTex, this.ditherTex])
        if (tex) this.gl.deleteTexture(tex);
      for (const fbo of [this.featureFbo, this.featureLowFbo]) if (fbo) this.gl.deleteFramebuffer(fbo);
      for (const program of Object.values(this.programs ?? {})) this.gl.deleteProgram(program);
      if (this.buffer) this.gl.deleteBuffer(this.buffer);
      if (!this.contextLost && !this.gl.isContextLost?.()) this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    this.canvas.remove(); this.captions.remove();
  }
}

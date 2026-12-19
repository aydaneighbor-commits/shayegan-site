/* Attendance v4 — Fuzzy-commitment vault.
 *
 * The most literal form of the "encryption" idea: the stored record is
 * useless without a close-enough signature. Enrollment derives stable bits
 * from the student's dynamic signature, picks a random Reed-Solomon
 * codeword, and stores only:
 *     offset = selectedBits XOR codeword
 *     SHA-256(codeword)
 *     selected-bit indices (helper data) + public parameters
 * Verification XORs fresh signature bits with the offset, RS-decodes, and
 * checks the hash. On success the recovered codeword HMACs the session ID
 * into an attendance proof token. There is no similarity score and no
 * review band: it unlocks or it does not. The teacher cannot see anything
 * image-like and cannot compute how close a probe was.
 *
 * Honest positioning: this is the cryptographic showcase version. As a
 * matcher it is weaker than score-based versions (binary outcome, sharp
 * false-reject cliff). See the limitations section on the page.
 *
 * Code parameters (tuned, see tests/test-vault.js for the flip-rate curve):
 *   projection dimension      1024 bits (sign of seeded random projection)
 *   selected stable bits       512 bits = 64 bytes
 *   Reed-Solomon over GF(256)  n = 64, k = 16, nsym = 48
 *   correction capacity        t = 24 byte errors (37.5% of bytes)
 *   codeword space             256^16 = 2^128, so the stored SHA-256
 *                              cannot be brute-forced offline. (A smaller
 *                              k would correct more errors but would make
 *                              the hash brute-forceable; k=16 is the floor
 *                              for a defensible cryptographic claim.)
 *   With iid bit-flip rate p, a byte is corrupted with prob 1-(1-p)^8.
 *   Unlock needs <=24 of 64 bytes corrupted: reliable at p<=3%, ~75% at
 *   p=5%, ~3% at p=8%, and effectively never at forgery-like p>=20%.
 *   Selected bits are packed reliability-sorted (most stable byte first),
 *   which concentrates the least stable bits into a few sacrificial bytes
 *   and beats the iid curve when bit reliabilities are heterogeneous.
 *
 * No image is ever stored. Raw points live in memory only, are wiped after
 * feature extraction, and the canvas is cleared.
 */
'use strict';

/* ============================== parameters ============================== */

const VAULT_PARAMS = {
  projDim: 1024,        // sign bits from seeded random projection
  selectBits: 512,      // most stable bits kept (= n * 8)
  n: 64,                // RS codeword length in bytes
  k: 16,                // RS message length in bytes (128-bit secret)
  nsym: 48,             // n - k parity bytes
  t: 24,                // byte errors corrected = nsym / 2
  timeSteps: 64,        // resampled dynamics timesteps
  channels: 5,          // sin, cos, log-speed, curvature, pen-state
  enrollSamples: 5,
  seedVersion: 'vault-seed-v1',
  storageKey: 'shayegan_vault_v1'
};

/* ============================== seeded PRNG ============================= */

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ============================ GF(256) arithmetic ======================== */
/* Primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d), generator 2.   */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function buildGfTables() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}
function gfDiv(a, b) {
  if (b === 0) throw new Error('GF division by zero');
  if (a === 0) return 0;
  return GF_EXP[(GF_LOG[a] - GF_LOG[b] + 255) % 255];
}
function gfPow(a, p) {
  if (a === 0) return 0;
  return GF_EXP[((GF_LOG[a] * p) % 255 + 255) % 255];
}
function gfInv(a) {
  if (a === 0) throw new Error('GF inverse of zero');
  return GF_EXP[255 - GF_LOG[a]];
}
/* Evaluate polynomial with coefficients highest-degree first at point x. */
function gfPolyEval(poly, x) {
  let y = poly[0];
  for (let i = 1; i < poly.length; i++) y = gfMul(y, x) ^ poly[i];
  return y;
}
/* Evaluate polynomial with coefficients lowest-degree first at point x. */
function gfPolyEvalLow(poly, x) {
  let y = 0;
  for (let i = poly.length - 1; i >= 0; i--) y = gfMul(y, x) ^ poly[i];
  return y;
}

/* ============================ Reed-Solomon ============================== */
/* Systematic RS over GF(256), generator roots alpha^0 .. alpha^(nsym-1)   */
/* (first consecutive root fcr = 0). Codeword byte 0 is the coefficient   */
/* of x^(n-1). Decoder: syndromes -> Berlekamp-Massey -> Chien search ->  */
/* Forney magnitudes -> syndrome re-check. Errors only, no erasures.      */

function rsGeneratorPoly(nsym) {
  let g = [1];
  for (let i = 0; i < nsym; i++) {
    const root = GF_EXP[i]; // alpha^i
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];                    // multiply by x
      next[j + 1] ^= gfMul(g[j], root);   // multiply by alpha^i (minus = plus)
    }
    g = next;
  }
  return g; // highest-degree first, g[0] = 1
}

function rsEncode(msg, nsym) {
  const k = msg.length;
  const g = rsGeneratorPoly(nsym);
  const buf = new Uint8Array(k + nsym);
  buf.set(msg);
  for (let i = 0; i < k; i++) {
    const coef = buf[i];
    if (coef !== 0) {
      for (let j = 0; j <= nsym; j++) buf[i + j] ^= gfMul(g[j], coef);
    }
  }
  const codeword = new Uint8Array(k + nsym);
  codeword.set(msg);
  codeword.set(buf.subarray(k), k);
  return codeword;
}

function rsSyndromes(received, nsym) {
  const s = new Array(nsym);
  for (let i = 0; i < nsym; i++) s[i] = gfPolyEval(received, GF_EXP[i]);
  return s; // S_i = r(alpha^i), i = 0..nsym-1
}

/* Berlekamp-Massey on syndrome sequence S_0..S_{nsym-1}.
 * Returns error locator polynomial Lambda(x) = prod(1 - X_j x),
 * coefficients lowest-degree first, Lambda[0] = 1. */
function berlekampMassey(S) {
  let C = [1];       // current connection polynomial
  let B = [1];       // previous connection polynomial
  let L = 0;         // current number of errors
  let m = 1;         // steps since B was set
  let b = 1;         // discrepancy at the time B was set
  for (let N = 0; N < S.length; N++) {
    let d = S[N];
    for (let i = 1; i <= L; i++) d ^= gfMul(C[i] || 0, S[N - i]);
    if (d === 0) {
      m++;
    } else if (2 * L <= N) {
      const T = C.slice();
      const coef = gfDiv(d, b);
      while (C.length < B.length + m) C.push(0);
      for (let i = 0; i < B.length; i++) C[i + m] ^= gfMul(coef, B[i]);
      L = N + 1 - L;
      B = T;
      b = d;
      m = 1;
    } else {
      const coef = gfDiv(d, b);
      while (C.length < B.length + m) C.push(0);
      for (let i = 0; i < B.length; i++) C[i + m] ^= gfMul(coef, B[i]);
      m++;
    }
  }
  C.length = L + 1;
  return { lambda: C, errors: L };
}

/* Decode a received word. Returns { codeword, errorsCorrected,
 * errorPositions } or null if decoding fails (too many errors, locator
 * roots not found, or corrected word still has nonzero syndromes).
 * Note: beyond capacity the decoder can occasionally miscorrect to a
 * different valid codeword; callers must verify (the vault checks
 * SHA-256(codeword), which catches miscorrection). */
function rsDecode(received, nsym) {
  const n = received.length;
  const t = Math.floor(nsym / 2);
  const S = rsSyndromes(received, nsym);
  if (S.every(v => v === 0)) {
    return { codeword: Uint8Array.from(received), errorsCorrected: 0, errorPositions: [] };
  }
  const { lambda, errors } = berlekampMassey(S);
  if (errors === 0 || errors > t) return null;

  // Omega(x) = (S(x) * Lambda(x)) mod x^nsym, coefficients lowest first.
  const omega = new Array(nsym).fill(0);
  for (let i = 0; i < nsym; i++) {
    if (S[i] === 0) continue;
    for (let j = 0; j < lambda.length && i + j < nsym; j++) {
      omega[i + j] ^= gfMul(S[i], lambda[j]);
    }
  }
  // Lambda'(x): in characteristic 2 only odd-degree terms survive.
  const deriv = new Array(Math.max(1, lambda.length - 1)).fill(0);
  for (let i = 1; i < lambda.length; i++) {
    if (i % 2 === 1) deriv[i - 1] = lambda[i];
  }

  // Chien search + Forney magnitudes.
  const corrected = Uint8Array.from(received);
  const positions = [];
  for (let p = 0; p < n; p++) {
    const exp = n - 1 - p;                    // X = alpha^exp
    const xInv = GF_EXP[(255 - (exp % 255)) % 255];
    if (gfPolyEvalLow(lambda, xInv) !== 0) continue;
    const X = GF_EXP[exp % 255];
    const denom = gfPolyEvalLow(deriv, xInv);
    if (denom === 0) return null;
    // fcr = 0, so magnitude Y = X * Omega(X^-1) / Lambda'(X^-1).
    const Y = gfMul(X, gfDiv(gfPolyEvalLow(omega, xInv), denom));
    corrected[p] ^= Y;
    positions.push(p);
  }
  if (positions.length !== errors) return null;
  if (!rsSyndromes(corrected, nsym).every(v => v === 0)) return null;
  return { codeword: corrected, errorsCorrected: positions.length, errorPositions: positions };
}

/* ====================== dynamics feature extraction ===================== */
/* Input: strokes = array of strokes, each an array of {x, y, t} points    */
/* (t in ms). Output: Float64Array(timeSteps * channels), dynamics only:   */
/* direction sin/cos, mean-normalised log-speed, curvature, pen-state.     */
/* No absolute x/y is used, so translation and uniform scaling of the      */
/* signature do not change the features.                                   */

function extractFeatures(strokes) {
  const T = VAULT_PARAMS.timeSteps;
  const segments = []; // {t0, t1, sin, cos, logSpeed, pen}
  let totalPoints = 0;
  let firstT = Infinity, lastT = -Infinity;

  for (let s = 0; s < strokes.length; s++) {
    // Moving-average smoothing (window 5) per stroke: pointer jitter
    // otherwise dominates direction/speed derivatives and destroys bit
    // stability. Timestamps are kept as-is.
    const raw = strokes[s];
    const pts = raw.map((p, i) => {
      let sx = 0, sy = 0, cnt = 0;
      for (let j = Math.max(0, i - 2); j <= Math.min(raw.length - 1, i + 2); j++) {
        sx += raw[j].x; sy += raw[j].y; cnt++;
      }
      return { x: sx / cnt, y: sy / cnt, t: p.t };
    });
    totalPoints += pts.length;
    for (const p of pts) {
      if (p.t < firstT) firstT = p.t;
      if (p.t > lastT) lastT = p.t;
    }
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const dx = b.x - a.x, dy = b.y - a.y;
      const dt = Math.max(1, b.t - a.t);
      const dist = Math.hypot(dx, dy);
      const theta = Math.atan2(dy, dx);
      segments.push({
        t0: a.t, t1: b.t,
        sin: dist > 0 ? Math.sin(theta) : 0,
        cos: dist > 0 ? Math.cos(theta) : 0,
        theta,
        logSpeed: Math.log(dist / dt + 1e-6),
        pen: 1
      });
    }
    if (s + 1 < strokes.length && pts.length && strokes[s + 1].length) {
      segments.push({
        t0: pts[pts.length - 1].t, t1: strokes[s + 1][0].t,
        sin: 0, cos: 0, theta: 0, logSpeed: Math.log(1e-6), pen: 0
      });
    }
  }
  if (totalPoints < 20 || segments.length === 0 || lastT - firstT < 300) {
    throw new Error('Signature too short — sign naturally, a bit larger and slower.');
  }
  segments.sort((a, b) => a.t0 - b.t0);

  // Resample onto T evenly spaced times.
  const sin = new Float64Array(T), cos = new Float64Array(T);
  const theta = new Float64Array(T), logSpeed = new Float64Array(T);
  const pen = new Float64Array(T);
  let segIdx = 0;
  for (let i = 0; i < T; i++) {
    const tau = firstT + (lastT - firstT) * (i / (T - 1));
    while (segIdx < segments.length - 1 && segments[segIdx].t1 < tau) segIdx++;
    const seg = segments[segIdx];
    sin[i] = seg.sin; cos[i] = seg.cos; theta[i] = seg.theta;
    logSpeed[i] = seg.logSpeed; pen[i] = seg.pen;
  }
  // Mean-normalise log-speed over pen-down steps (removes global tempo
  // and uniform spatial scale).
  let mean = 0, cnt = 0;
  for (let i = 0; i < T; i++) if (pen[i] === 1) { mean += logSpeed[i]; cnt++; }
  mean = cnt ? mean / cnt : 0;

  // Light temporal smoothing (window 3) of direction and log-speed.
  for (const arr of [sin, cos, logSpeed]) {
    const src = Float64Array.from(arr);
    for (let i = 0; i < T; i++) {
      const a = src[Math.max(0, i - 1)], b = src[i], c = src[Math.min(T - 1, i + 1)];
      arr[i] = (a + 2 * b + c) / 4;
    }
  }

  const out = new Float64Array(T * VAULT_PARAMS.channels);
  for (let i = 0; i < T; i++) {
    let curv = 0;
    if (i > 0 && pen[i] === 1 && pen[i - 1] === 1) {
      curv = Math.sin(theta[i] - theta[i - 1]);
    }
    const ls = pen[i] === 1
      ? Math.max(-2, Math.min(2, logSpeed[i] - mean)) / 2
      : -1;
    out[i * 5 + 0] = sin[i];
    out[i * 5 + 1] = cos[i];
    out[i * 5 + 2] = ls * 0.7;
    out[i * 5 + 3] = curv * 0.7;
    out[i * 5 + 4] = (pen[i] - 0.75) * 1.2;
  }
  return out;
}

/* ==================== seeded projection -> sign bits ==================== */

let projectionCache = null;
function projectionMatrix(seedVersion) {
  if (projectionCache && projectionCache.seedVersion === seedVersion) {
    return projectionCache.matrix;
  }
  const rows = VAULT_PARAMS.projDim;
  const cols = VAULT_PARAMS.timeSteps * VAULT_PARAMS.channels;
  const rnd = mulberry32(hashSeed(seedVersion));
  const matrix = new Float64Array(rows * cols);
  const scale = 1 / Math.sqrt(cols);
  for (let i = 0; i < matrix.length; i += 2) {
    // Box-Muller pair.
    let u = 0;
    while (u === 0) u = rnd();
    const r = Math.sqrt(-2 * Math.log(u));
    const a = 2 * Math.PI * rnd();
    matrix[i] = r * Math.cos(a) * scale;
    if (i + 1 < matrix.length) matrix[i + 1] = r * Math.sin(a) * scale;
  }
  projectionCache = { seedVersion, matrix };
  return matrix;
}

function projectBits(features, seedVersion) {
  const rows = VAULT_PARAMS.projDim;
  const cols = features.length;
  const matrix = projectionMatrix(seedVersion || VAULT_PARAMS.seedVersion);
  const values = new Float64Array(rows);
  const bits = new Uint8Array(rows);
  for (let r = 0; r < rows; r++) {
    let acc = 0;
    const base = r * cols;
    for (let c = 0; c < cols; c++) acc += matrix[base + c] * features[c];
    values[r] = acc;
    bits[r] = acc >= 0 ? 1 : 0;
  }
  return { bits, values };
}

function signatureBits(strokes, seedVersion) {
  return projectBits(extractFeatures(strokes), seedVersion);
}

/* ===================== stable-bit selection ============================= */
/* samples: [{bits, values}] from enrollment signatures. For each bit,     */
/* reliability = agreement count across samples (primary) and signed       */
/* margin of the mean projection (secondary). Returns the `count` most     */
/* reliable bit indices sorted most-reliable-first, plus the majority      */
/* bit for each, in the same order. Packing in this order concentrates     */
/* the least stable bits into the last bytes, which RS then sacrifices.    */

function selectStableBits(samples, count) {
  const dim = samples[0].bits.length;
  const scored = [];
  for (let i = 0; i < dim; i++) {
    let ones = 0, marginSum = 0;
    for (const s of samples) {
      ones += s.bits[i];
      marginSum += s.values[i];
    }
    const majority = ones * 2 >= samples.length ? 1 : 0;
    const agreement = Math.max(ones, samples.length - ones);
    const signedMargin = (majority === 1 ? 1 : -1) * (marginSum / samples.length);
    scored.push({ index: i, majority, agreement, signedMargin });
  }
  scored.sort((a, b) =>
    (b.agreement - a.agreement) || (b.signedMargin - a.signedMargin));
  const chosen = scored.slice(0, count);
  return {
    indices: chosen.map(c => c.index),
    majorityBits: Uint8Array.from(chosen.map(c => c.majority)),
    minAgreement: chosen.length ? chosen[chosen.length - 1].agreement : 0,
    fullAgreement: chosen.filter(c => c.agreement === samples.length).length
  };
}

function packBits(bits) {
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) bytes[i >> 3] |= 1 << (7 - (i & 7));
  }
  return bytes;
}

function countBitFlips(a, b) {
  let flips = 0;
  for (let i = 0; i < a.length; i++) {
    let x = a[i] ^ b[i];
    while (x) { flips += x & 1; x >>= 1; }
  }
  return flips;
}

/* ============================ crypto helpers ============================ */

function bytesToHex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

async function sha256(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return new Uint8Array(digest);
}
async function sha256Hex(bytes) {
  return bytesToHex(await sha256(bytes));
}

/* Proof token: HMAC-SHA256(key = SHA256(domain || codeword), sessionId),
 * truncated to 64 bits of hex for display. Deterministic per
 * (codeword, sessionId); a different session gives an unlinkable token. */
async function proofToken(codeword, sessionId) {
  const domain = new TextEncoder().encode('shayegan-vault-key-v1');
  const keyMaterial = new Uint8Array(domain.length + codeword.length);
  keyMaterial.set(domain);
  keyMaterial.set(codeword, domain.length);
  const keyBytes = await sha256(keyMaterial);
  const key = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign(
    'HMAC', key, new TextEncoder().encode(String(sessionId)));
  return bytesToHex(new Uint8Array(sig)).slice(0, 16);
}

/* ========================= fuzzy commitment ============================= */

/* Enroll from projection samples. Returns the storable record only; the
 * codeword itself is never returned to the UI layer or stored. */
async function enrollFromSamples(samples) {
  const P = VAULT_PARAMS;
  const sel = selectStableBits(samples, P.selectBits);
  const enrolledBytes = packBits(sel.majorityBits);
  const message = new Uint8Array(P.k);
  crypto.getRandomValues(message);
  const codeword = rsEncode(message, P.nsym);
  const offset = new Uint8Array(P.n);
  for (let i = 0; i < P.n; i++) offset[i] = enrolledBytes[i] ^ codeword[i];
  const record = {
    version: 1,
    seedVersion: P.seedVersion,
    params: { projDim: P.projDim, selectBits: P.selectBits, n: P.n, k: P.k, nsym: P.nsym },
    indices: sel.indices,               // helper data
    offsetHex: bytesToHex(offset),      // bits XOR codeword
    hashHex: await sha256Hex(codeword), // SHA-256(codeword)
    enrolledAt: new Date().toISOString()
  };
  message.fill(0);
  codeword.fill(0);
  enrolledBytes.fill(0);
  return {
    record,
    stats: { fullAgreement: sel.fullAgreement, minAgreement: sel.minAgreement }
  };
}

/* Attempt unlock with probe projection bits (full projDim array).
 * Returns { ok, codeword?, errorsCorrected?, bitFlipsCorrected?, reason? }.
 * reason is for demo diagnostics only; production UI must show a generic
 * reject so the response is not an oracle. */
async function unlockWithBits(probeBits, record) {
  const P = VAULT_PARAMS;
  const selected = new Uint8Array(record.indices.length);
  for (let i = 0; i < record.indices.length; i++) {
    selected[i] = probeBits[record.indices[i]];
  }
  const probeBytes = packBits(selected);
  const offset = hexToBytes(record.offsetHex);
  const noisy = new Uint8Array(P.n);
  for (let i = 0; i < P.n; i++) noisy[i] = probeBytes[i] ^ offset[i];

  const decoded = rsDecode(noisy, record.params.nsym);
  if (!decoded) return { ok: false, reason: 'decode-failed' };
  const hashHex = await sha256Hex(decoded.codeword);
  if (hashHex !== record.hashHex) return { ok: false, reason: 'hash-mismatch' };
  return {
    ok: true,
    codeword: decoded.codeword,
    errorsCorrected: decoded.errorsCorrected,
    bitFlipsCorrected: countBitFlips(noisy, decoded.codeword)
  };
}

/* ================================ exports =============================== */

const VAULT = {
  VAULT_PARAMS, hashSeed, mulberry32,
  gfMul, gfDiv, gfPow, gfInv, gfPolyEval, gfPolyEvalLow,
  rsGeneratorPoly, rsEncode, rsSyndromes, rsDecode, berlekampMassey,
  extractFeatures, projectBits, signatureBits, selectStableBits,
  packBits, countBitFlips, bytesToHex, hexToBytes,
  sha256, sha256Hex, proofToken, enrollFromSamples, unlockWithBits
};
if (typeof module !== 'undefined' && module.exports) module.exports = VAULT;
if (typeof window !== 'undefined') window.VAULT = VAULT;

/* ================================ browser UI ============================ */

if (typeof document !== 'undefined') {
  const DEMO_ROSTER = [
    'Fatemeh Ashtarian', 'Ilya Afzali', 'Mohammad Mahdi Eqlimi',
    'Parham Amiri', 'Mahdis Amiri', 'Kian Amini', 'Ali Olya',
    'Mohammad Mahdi Baqeri', 'Shayan Bashartloo', 'Narges Jafari',
    'Shayan Khademi', 'Parsa Khodayari'
  ];

  const $ = id => document.getElementById(id);

  function loadDB() {
    try {
      const raw = localStorage.getItem(VAULT_PARAMS.storageKey);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* fall through */ }
    return { people: {}, sessions: {} };
  }
  function saveDB(db) {
    localStorage.setItem(VAULT_PARAMS.storageKey, JSON.stringify(db));
  }
  let DB = loadDB();

  /* ---- signature capture: raw points in memory only, wiped on use ---- */
  function makePad(canvasId) {
    const canvas = $(canvasId);
    const ctx = canvas.getContext('2d');
    let strokes = [];
    let current = null;
    function resize() {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.lineWidth = 2.4;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#ff4fd8';
      ctx.shadowColor = 'rgba(255,47,136,.55)';
      ctx.shadowBlur = 6;
    }
    function pos(e) {
      const rect = canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top, t: e.timeStamp };
    }
    canvas.addEventListener('pointerdown', e => {
      canvas.setPointerCapture(e.pointerId);
      current = [pos(e)];
      strokes.push(current);
      e.preventDefault();
    });
    canvas.addEventListener('pointermove', e => {
      if (!current) return;
      const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ev of events) {
        const p = pos(ev);
        const prev = current[current.length - 1];
        ctx.beginPath();
        ctx.moveTo(prev.x, prev.y);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();
        current.push(p);
      }
      e.preventDefault();
    });
    const end = () => { current = null; };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    resize();
    window.addEventListener('resize', resize);
    return {
      /* Extract bits, then wipe points and clear the canvas. The raw
       * signature never leaves this function. */
      takeBits() {
        try {
          return signatureBits(strokes);
        } finally {
          strokes = [];
          current = null;
          ctx.clearRect(0, 0, canvas.width, canvas.height);
        }
      },
      clear() {
        strokes = [];
        current = null;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      },
      pointCount() {
        return strokes.reduce((a, s) => a + s.length, 0);
      }
    };
  }

  function fillRoster(select) {
    const prev = select.value;
    select.innerHTML = '';
    for (const name of DEMO_ROSTER) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name + (DB.people[name] ? '  ✓ enrolled' : '');
      select.appendChild(opt);
    }
    if (prev) select.value = prev;
  }

  function show(el, kind, html) {
    el.className = 'result ' + kind;
    el.innerHTML = html;
    el.hidden = false;
  }

  function renderProfessor() {
    const sessionId = $('sessionId').value.trim();
    const list = $('unlockList');
    const entries = Object.entries(DB.sessions[sessionId] || {});
    if (!entries.length) {
      list.innerHTML = '<li class="muted">No unlocks yet for this session.</li>';
    } else {
      list.innerHTML = entries.map(([name, rec]) =>
        `<li><strong>${name}</strong> — token <code>${rec.token}</code> ` +
        `<span class="muted">${new Date(rec.at).toLocaleTimeString()}</span></li>`
      ).join('');
    }
    $('attSummary').textContent =
      `${entries.length} present / ${DEMO_ROSTER.length} on demo roster`;
  }

  function renderInspector() {
    const name = $('inspectName').value;
    const rec = DB.people[name];
    const box = $('recordBox');
    if (!rec) {
      box.textContent = name + ' is not enrolled yet. Nothing is stored for them.';
      return;
    }
    box.textContent = JSON.stringify({
      person: name,
      version: rec.version,
      seedVersion: rec.seedVersion,
      params: rec.params,
      helperData_indices: rec.indices.slice(0, 24).concat(['… (' + rec.indices.length + ' total)']),
      offsetHex_bitsXorCodeword: rec.offsetHex,
      sha256_codeword: rec.hashHex,
      enrolledAt: rec.enrolledAt
    }, null, 2);
  }

  function refresh() {
    fillRoster($('enrollName'));
    fillRoster($('checkinName'));
    fillRoster($('inspectName'));
    renderProfessor();
    renderInspector();
  }

  document.addEventListener('DOMContentLoaded', () => {
    const enrollPad = makePad('enrollCanvas');
    const checkinPad = makePad('checkinCanvas');
    let enrollSamples = [];

    const today = new Date().toISOString().slice(0, 10);
    $('sessionId').value = 'CV-lecture-' + today;

    function updateEnrollProgress() {
      $('enrollProgress').textContent =
        `Sample ${Math.min(enrollSamples.length + 1, VAULT_PARAMS.enrollSamples)} of ${VAULT_PARAMS.enrollSamples}` +
        (enrollSamples.length ? ` (${enrollSamples.length} captured)` : '');
    }
    updateEnrollProgress();
    refresh();

    $('enrollName').addEventListener('change', () => {
      enrollSamples = [];
      enrollPad.clear();
      updateEnrollProgress();
      $('enrollResult').hidden = true;
    });
    $('enrollClear').addEventListener('click', () => enrollPad.clear());
    $('enrollUse').addEventListener('click', async () => {
      const name = $('enrollName').value;
      let sample;
      try {
        sample = enrollPad.takeBits();
      } catch (err) {
        show($('enrollResult'), 'err', err.message);
        return;
      }
      enrollSamples.push(sample);
      updateEnrollProgress();
      if (enrollSamples.length < VAULT_PARAMS.enrollSamples) {
        show($('enrollResult'), 'info',
          `Sample ${enrollSamples.length} captured and wiped. Sign again — same signature, naturally.`);
        return;
      }
      const existed = !!DB.people[name];
      const { record, stats } = await enrollFromSamples(enrollSamples);
      enrollSamples = []; // wipe projection samples
      DB.people[name] = record;
      saveDB(DB);
      refresh();
      updateEnrollProgress();
      show($('enrollResult'), 'ok',
        `<strong>${name} ${existed ? 're-enrolled (old vault revoked)' : 'enrolled'}.</strong> ` +
        `${stats.fullAgreement} of ${VAULT_PARAMS.selectBits} selected bits agreed on all ` +
        `${VAULT_PARAMS.enrollSamples} samples. Stored: helper indices, offset, and ` +
        `SHA-256(codeword) only — no image, no template, no score.`);
    });

    $('checkinClear').addEventListener('click', () => checkinPad.clear());
    $('checkinUse').addEventListener('click', async () => {
      const name = $('checkinName').value;
      const sessionId = $('sessionId').value.trim() || 'session';
      const record = DB.people[name];
      let probe;
      try {
        probe = checkinPad.takeBits();
      } catch (err) {
        show($('checkinResult'), 'err', err.message);
        return;
      }
      if (!record) {
        show($('checkinResult'), 'err', `${name} is not enrolled. Enroll first.`);
        return;
      }
      const res = await unlockWithBits(probe.bits, record);
      const diag = $('diagToggle').checked;
      if (!res.ok) {
        show($('checkinResult'), 'err',
          '<strong>Rejected.</strong> The vault did not unlock.' +
          (diag ? ` <span class="muted">[diagnostics: ${res.reason}; capacity is ` +
            `${VAULT_PARAMS.t} byte errors of ${VAULT_PARAMS.n}]</span>` : ''));
        return;
      }
      const token = await proofToken(res.codeword, sessionId);
      res.codeword.fill(0);
      DB.sessions[sessionId] = DB.sessions[sessionId] || {};
      const already = !!DB.sessions[sessionId][name];
      if (!already) {
        DB.sessions[sessionId][name] = { token, at: new Date().toISOString() };
        saveDB(DB);
      }
      renderProfessor();
      const grouped = token.replace(/(.{4})(?=.)/g, '$1-').toUpperCase();
      show($('checkinResult'), 'ok',
        `<strong>Unlocked — ${name} is present.</strong> Proof token for ` +
        `<code>${sessionId}</code>: <code>${grouped}</code>` +
        (already ? ' (already recorded for this session)' : '') +
        (diag ? ` <span class="muted">[diagnostics: ${res.bitFlipsCorrected} bit flips in ` +
          `${res.errorsCorrected} bytes corrected; capacity ${VAULT_PARAMS.t} bytes]</span>` : ''));
    });

    $('sessionId').addEventListener('input', renderProfessor);
    $('inspectName').addEventListener('change', renderInspector);
    $('exportCsv').addEventListener('click', () => {
      const sessionId = $('sessionId').value.trim();
      const rows = [['session', 'name', 'proof_token', 'unlocked_at']];
      for (const [name, rec] of Object.entries(DB.sessions[sessionId] || {})) {
        rows.push([sessionId, name, rec.token, rec.at]);
      }
      const csv = rows.map(r => r.map(v => '"' + String(v).replace(/"/g, '""') + '"').join(',')).join('\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      a.download = 'vault-attendance-' + sessionId + '.csv';
      a.click();
      URL.revokeObjectURL(a.href);
    });
    $('wipeAll').addEventListener('click', () => {
      if (!confirm('Delete all vault records and session unlocks on this device?')) return;
      DB = { people: {}, sessions: {} };
      saveDB(DB);
      enrollSamples = [];
      refresh();
      updateEnrollProgress();
    });
  });
}

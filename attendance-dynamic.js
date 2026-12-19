// SHAYEGAN ATTENDANCE v2 — DYNAMIC (online) signature attendance.
// Computer Vision course bonus project, second version.
//
// Why dynamic? The v1 photo-based (offline) signature matcher measured
// EER ~= 29% against skilled forgery on the CEDAR dataset: a static image
// can be traced. A dynamic signature also captures HOW it was written —
// stroke order, velocity profile, timing, pen lifts — which a forger who
// only sees the final shape cannot reproduce (literature: ICDAR 2009
// SigComp online EER 2.85% vs offline 9.15%; finger-on-phone skilled
// forgery is harder, random forgery < 1%).
//
// Privacy model (same hard rules as v1):
//  - Raw points exist ONLY in memory during capture and feature extraction,
//    then are wiped. The canvas is cleared; it is never exported as an image.
//  - The stored template contains NO absolute x/y coordinates. Features are
//    dynamics only (direction, log-speed, curvature, pen state), then passed
//    through a per-student seeded random projection (2:1 dimension
//    reduction) and int8 quantization. Nothing stored can be opened or
//    rendered as an image; the teacher cannot see anyone's signature.
//  - Templates are cancelable: re-enrolling bumps the seed version and the
//    old template becomes useless.
//  - Fully client-side (GitHub Pages static hosting). No server, no app.
//
// The pure core (features / projection / DTW / thresholds) is importable in
// Node for tests; all browser code is guarded at the bottom.

'use strict';

// ============================ CORE (pure, testable) ============================

const DYN = (() => {
  const N_SAMPLES = 128;        // uniform-in-time resampling length (signature)
  const N_SAMPLES_DIGIT = 64;   // same, for a single challenge digit
  const BLOCK = 8;              // samples per projection block
  const CHANNELS = ['sin', 'cos', 'logSpeed', 'dLogSpeed', 'curvature', 'pen'];
  const CHANNELS_PRESSURE = CHANNELS.concat(['dPressure']);
  // Global-feature layout (quantized before storage):
  // [logDuration, strokeCount, penUpCount, penUpRatio, aspect, logMeanSpeed, logMaxSpeed]
  const GLOBAL_DIM = 7;
  const GLOBAL_SCALE = [2, 4, 4, 1, 1.5, 2, 2]; // per-dim weight in distance
  const PRIOR = { accept: 0.34, review: 0.50 };  // global threshold prior (score units)

  // ---- deterministic PRNG (mulberry32) for seeded projection ----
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
  // Gaussian via Box-Muller on the seeded stream.
  function gauss(rnd) {
    let u = 0, v = 0;
    while (u === 0) u = rnd();
    while (v === 0) v = rnd();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  // ---- capture validation ----
  // points: [{x, y, t, pressure, tiltX, tiltY, pointerType, down}] in memory only.
  function validatePoints(points) {
    if (!points || points.length < 12) return 'Too few points — sign in one natural motion.';
    const down = points.filter(p => p.down);
    if (down.length < 10) return 'Signature too short.';
    const dur = points[points.length - 1].t - points[0].t;
    if (dur < 250) return 'Too fast to be a signature.';
    if (dur > 20000) return 'Took too long — sign naturally, then submit.';
    let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    for (const p of down) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    if (maxX - minX < 15 || maxY - minY < 8) return 'Signature area too small — use more of the pad.';
    return null;
  }

  function dominantInputType(points) {
    const counts = {};
    for (const p of points) if (p.down) counts[p.pointerType || 'touch'] = (counts[p.pointerType || 'touch'] || 0) + 1;
    let best = 'touch', n = -1;
    for (const k in counts) if (counts[k] > n) { n = counts[k]; best = k; }
    return best === 'pen' ? 'pen' : best === 'mouse' ? 'mouse' : 'finger';
  }

  // Real pressure (stylus) varies; finger/mouse report a constant 0.5.
  function hasRealPressure(points) {
    const ps = points.filter(p => p.down).map(p => p.pressure || 0);
    if (ps.length < 10) return false;
    const mean = ps.reduce((a, b) => a + b, 0) / ps.length;
    const sd = Math.sqrt(ps.reduce((a, b) => a + (b - mean) * (b - mean), 0) / ps.length);
    return sd > 0.02;
  }

  // ---- feature extraction: dynamics only, NO absolute x/y leaves this fn ----
  // Uniform-in-time resampling preserves the velocity/timing profile (the
  // part a tracer cannot copy). Positions are used transiently, normalized
  // by bounding-box diagonal for scale invariance, then discarded.
  function extractFeatures(points, nSamples) {
    const N = nSamples || N_SAMPLES;
    const t0 = points[0].t, t1 = points[points.length - 1].t;
    const duration = Math.max(1, t1 - t0);
    // bounding box over pen-down points (for scale normalization only)
    let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    for (const p of points) if (p.down) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    const diag = Math.max(1, Math.hypot(maxX - minX, maxY - minY));
    const aspect = (maxX - minX) / Math.max(1, maxY - minY);
    // stroke / pen-up statistics from the raw stream
    let strokeCount = 0, penUpCount = 0, penUpTime = 0, wasDown = false, upStart = null;
    for (const p of points) {
      if (p.down && !wasDown) { strokeCount++; if (upStart !== null) { penUpTime += p.t - upStart; upStart = null; } }
      if (!p.down && wasDown) { penUpCount++; upStart = p.t; }
      wasDown = p.down;
    }
    // resample uniformly in time (linear interpolation; pen state = nearest)
    const xs = new Float64Array(N), ys = new Float64Array(N),
          pen = new Float64Array(N), prs = new Float64Array(N);
    let j = 0;
    for (let i = 0; i < N; i++) {
      const t = t0 + (duration * i) / (N - 1);
      while (j < points.length - 2 && points[j + 1].t < t) j++;
      const a = points[j], b = points[Math.min(j + 1, points.length - 1)];
      const span = Math.max(1e-6, b.t - a.t);
      const f = Math.min(1, Math.max(0, (t - a.t) / span));
      xs[i] = (a.x + (b.x - a.x) * f) / diag;
      ys[i] = (a.y + (b.y - a.y) * f) / diag;
      prs[i] = (a.pressure || 0) + ((b.pressure || 0) - (a.pressure || 0)) * f;
      pen[i] = (f < 0.5 ? a.down : b.down) ? 1 : 0;
    }
    // smoothing (moving average, radius 2) before derivatives
    const smooth = arr => {
      const out = new Float64Array(N);
      for (let i = 0; i < N; i++) {
        let s = 0, c = 0;
        for (let k = -2; k <= 2; k++) {
          const idx = i + k;
          if (idx >= 0 && idx < N) { s += arr[idx]; c++; }
        }
        out[i] = s / c;
      }
      return out;
    };
    const sx = smooth(xs), sy = smooth(ys), sp = smooth(prs);
    const dt = duration / (N - 1) / 1000; // seconds per sample
    const vx = new Float64Array(N), vy = new Float64Array(N), speed = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const a = Math.max(0, i - 1), b = Math.min(N - 1, i + 1);
      vx[i] = (sx[b] - sx[a]) / ((b - a) * dt);
      vy[i] = (sy[b] - sy[a]) / ((b - a) * dt);
      speed[i] = Math.hypot(vx[i], vy[i]); // diag-lengths per second
    }
    const usePressure = hasRealPressure(points);
    const logSpeed = new Float64Array(N);
    let lsMean = 0, lsCount = 0, meanSpeed = 0, maxSpeed = 0, downCount = 0;
    for (let i = 0; i < N; i++) {
      logSpeed[i] = Math.log(speed[i] + 0.02);
      if (pen[i] > 0.5) {
        lsMean += logSpeed[i]; lsCount++;
        meanSpeed += speed[i]; downCount++;
        if (speed[i] > maxSpeed) maxSpeed = speed[i];
      }
    }
    lsMean /= Math.max(1, lsCount);
    meanSpeed /= Math.max(1, downCount);
    // per-sample dynamics vectors
    const C = usePressure ? CHANNELS_PRESSURE.length : CHANNELS.length;
    const seq = new Array(N);
    let prevTheta = null;
    for (let i = 0; i < N; i++) {
      const theta = Math.atan2(vy[i], vx[i]);
      let curv = 0;
      if (prevTheta !== null) {
        let d = theta - prevTheta;
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d < -Math.PI) d += 2 * Math.PI;
        curv = Math.max(-1.5, Math.min(1.5, d));
      }
      prevTheta = theta;
      const a = Math.max(0, i - 1), b = Math.min(N - 1, i + 1);
      const v = [
        Math.sin(theta),
        Math.cos(theta),
        Math.max(-2, Math.min(2, (logSpeed[i] - lsMean) * 0.7)), // normalized log-speed
        Math.max(-1.5, Math.min(1.5, (logSpeed[b] - logSpeed[a]) * 1.2)), // Δlog-speed
        curv * 0.8,
        pen[i] * 1.2 - 0.6
      ];
      if (usePressure) v.push(Math.max(-1, Math.min(1, (sp[b] - sp[a]) * 6)));
      seq[i] = v;
    }
    const global = [
      Math.log(duration / 1000),
      strokeCount,
      penUpCount,
      penUpTime / duration,
      Math.log(Math.max(0.05, aspect)),
      Math.log(meanSpeed + 0.02),
      Math.log(maxSpeed + 0.02)
    ];
    return { seq, global, channels: usePressure ? CHANNELS_PRESSURE.slice() : CHANNELS.slice(),
             inputType: dominantInputType(points), usePressure };
  }

  // ---- template protection: seeded random projection + int8 quantization ----
  // Each block of BLOCK samples x C channels is flattened and projected with a
  // per-student seeded Gaussian matrix to half the dimension (2:1), then
  // quantized to int8. Projection is many-to-one and the input has no x/y,
  // so the stored bytes cannot be integrated back into a signature image.
  function projectionMatrix(seed, inDim, outDim) {
    const rnd = mulberry32(seed);
    const M = new Array(outDim);
    const scale = 1 / Math.sqrt(inDim);
    for (let r = 0; r < outDim; r++) {
      M[r] = new Float64Array(inDim);
      for (let c = 0; c < inDim; c++) M[r][c] = gauss(rnd) * scale;
    }
    return M;
  }
  const QUANT_SCALE = 24; // float -> int8 (clamped)
  function quantize(v) { return Math.max(-127, Math.min(127, Math.round(v * QUANT_SCALE))); }
  function dequantize(q) { return q / QUANT_SCALE; }

  function protectSequence(seq, seed) {
    const C = seq[0].length;
    const inDim = BLOCK * C, outDim = Math.floor(inDim / 2);
    const M = projectionMatrix(seed, inDim, outDim);
    const blocks = [];
    for (let s = 0; s + BLOCK <= seq.length; s += BLOCK) {
      const flat = new Float64Array(inDim);
      for (let i = 0; i < BLOCK; i++)
        for (let c = 0; c < C; c++) flat[i * C + c] = seq[s + i][c];
      const out = new Array(outDim);
      for (let r = 0; r < outDim; r++) {
        let acc = 0;
        const row = M[r];
        for (let c = 0; c < inDim; c++) acc += row[c] * flat[c];
        out[r] = quantize(acc);
      }
      blocks.push(out);
    }
    return blocks; // array of int8 arrays — this is what gets stored
  }
  function protectGlobal(global) {
    return global.map((g, i) => quantize(g / GLOBAL_SCALE[i]));
  }
  function globalDistance(qa, qb) {
    let s = 0;
    for (let i = 0; i < GLOBAL_DIM; i++) {
      const d = dequantize(qa[i]) - dequantize(qb[i]);
      s += d * d;
    }
    return Math.sqrt(s / GLOBAL_DIM);
  }

  // ---- DTW with Sakoe-Chiba band (~12% of length), path-length normalized ----
  function dtw(A, B, bandFrac) {
    const n = A.length, m = B.length;
    const band = Math.max(2, Math.round((bandFrac || 0.12) * Math.max(n, m)));
    const INF = Infinity;
    let prev = new Float64Array(m).fill(INF);
    let prevLen = new Float64Array(m).fill(0);
    for (let i = 0; i < n; i++) {
      const cur = new Float64Array(m).fill(INF);
      const curLen = new Float64Array(m).fill(0);
      const jLo = Math.max(0, i - band), jHi = Math.min(m - 1, i + band);
      for (let j = jLo; j <= jHi; j++) {
        // local distance (dequantized block vectors)
        let s = 0;
        const a = A[i], b = B[j];
        for (let k = 0; k < a.length; k++) { const d = (a[k] - b[k]) / QUANT_SCALE; s += d * d; }
        const cost = Math.sqrt(s / a.length);
        let best = INF, bestLen = 0;
        if (i === 0 && j === 0) { best = 0; bestLen = 0; }
        else {
          if (prev[j] < best) { best = prev[j]; bestLen = prevLen[j]; }
          if (j > 0 && cur[j - 1] < best) { best = cur[j - 1]; bestLen = curLen[j - 1]; }
          if (j > 0 && prev[j - 1] < best) { best = prev[j - 1]; bestLen = prevLen[j - 1]; }
        }
        if (best < INF) { cur[j] = best + cost; curLen[j] = bestLen + 1; }
      }
      prev = cur; prevLen = curLen;
    }
    if (!isFinite(prev[m - 1]) || prevLen[m - 1] === 0) return INF;
    return prev[m - 1] / prevLen[m - 1];
  }

  // Score a probe against stored references: mean DTW + global component.
  // Lower = more similar. refs: [{blocks, globalQ}], probe likewise.
  function scoreAgainstRefs(probe, refs) {
    let sum = 0;
    for (const r of refs) sum += dtw(probe.blocks, r.blocks);
    const dtwMean = sum / refs.length;
    let g = 0;
    for (const r of refs) g += globalDistance(probe.globalQ, r.globalQ);
    const globalMean = g / refs.length;
    return { score: 0.8 * dtwMean + 0.45 * globalMean, dtwMean, globalMean };
  }

  // Per-user thresholds from enrollment pairwise (leave-one-out) scores,
  // shrunk toward the global prior (few samples -> trust the prior more).
  function estimateThresholds(refs) {
    const loo = [];
    for (let i = 0; i < refs.length; i++) {
      const others = refs.filter((_, k) => k !== i);
      loo.push(scoreAgainstRefs(refs[i], others).score);
    }
    const mean = loo.reduce((a, b) => a + b, 0) / loo.length;
    const sd = Math.sqrt(loo.reduce((a, b) => a + (b - mean) * (b - mean), 0) / loo.length);
    const w = refs.length / (refs.length + 4); // shrinkage weight on user estimate
    const acceptUser = mean + 1.6 * sd + 0.06;
    const reviewUser = mean + 3.2 * sd + 0.14;
    const accept = w * acceptUser + (1 - w) * PRIOR.accept;
    let review = w * reviewUser + (1 - w) * PRIOR.review;
    if (review < accept + 0.08) review = accept + 0.08;
    return { accept, review, looMean: mean, looSd: sd };
  }

  function decide(score, thresholds) {
    if (score <= thresholds.accept) return 'accept';
    if (score <= thresholds.review) return 'review';
    return 'reject';
  }

  // Consistency check during enrollment: flag the worst outlier sample.
  function enrollmentOutlier(refs) {
    if (refs.length < 3) return -1;
    // median pairwise distance (robust: one bad sample must not inflate others)
    const loo = refs.map((r, i) => {
      const ds = refs.filter((_, k) => k !== i)
        .map(o => scoreAgainstRefs(r, [o]).score).sort((a, b) => a - b);
      return ds[Math.floor(ds.length / 2)];
    });
    const sorted = loo.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    let worst = -1, worstVal = 0;
    loo.forEach((v, i) => { if (v > worstVal) { worstVal = v; worst = i; } });
    return worstVal > Math.max(0.26, median * 1.6) ? worst : -1;
  }

  // Replay guard: hash of the quantized probe (FNV-1a over int8 bytes).
  function probeHash(blocks) {
    let h = 0x811c9dc5;
    for (const blk of blocks) for (const q of blk) {
      h ^= (q & 0xff);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }

  return {
    N_SAMPLES, N_SAMPLES_DIGIT, BLOCK, CHANNELS, CHANNELS_PRESSURE, GLOBAL_DIM,
    PRIOR, mulberry32, validatePoints, dominantInputType, hasRealPressure,
    extractFeatures, protectSequence, protectGlobal, globalDistance,
    dtw, scoreAgainstRefs, estimateThresholds, decide, enrollmentOutlier, probeHash
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = DYN;

// ============================ BROWSER UI ============================
if (typeof document !== 'undefined') {
  const LS_KEY = 'shayegan_attendance_dynamic_v1';
  // Roster copied from attendance.js (v1) — 84 people. Do not edit v1.
  const ROSTER = [{"name": "Fatemeh Ashtarian", "nameFa": "فاطمه اشتریان", "role": "student"}, {"name": "Ilya Afzali", "nameFa": "ایلیا افضلی", "role": "student"}, {"name": "Mohammad Mahdi Eqlimi", "nameFa": "محمدمهدی اقلیمی", "role": "student"}, {"name": "Parham Amiri", "nameFa": "پرهام امیری", "role": "student"}, {"name": "Mahdis Amiri", "nameFa": "مهدیس امیری", "role": "student"}, {"name": "Kian Amini", "nameFa": "کیان امینی", "role": "student"}, {"name": "Ali Olya", "nameFa": "علی اولیا", "role": "student"}, {"name": "Mohammad Mahdi Baqeri", "nameFa": "محمدمهدی باقری", "role": "student"}, {"name": "Hossein Balazadeh Qazijahani", "nameFa": "حسین بالازاده قاضیجهانی", "role": "student"}, {"name": "Bahareh Bakhtiari", "nameFa": "بهاره بختیاری", "role": "student"}, {"name": "Amir Mohammad Barari", "nameFa": "امیرمحمد براری", "role": "student"}, {"name": "Pedram Barakat Mal Amir", "nameFa": "پدرام برکت مال امیر", "role": "student"}, {"name": "Reyhaneh Barhakht", "nameFa": "ریحانه برهخت", "role": "student"}, {"name": "Shayan Bashartloo", "nameFa": "شایان بشارتلو", "role": "student"}, {"name": "Alireza Bahramvand", "nameFa": "علیرضا بهرام وند", "role": "student"}, {"name": "Meraj Pourhosseini", "nameFa": "معراج پورحسینی", "role": "student"}, {"name": "Mohammad Reza Pirhadi", "nameFa": "محمدرضا پیرهادی", "role": "student"}, {"name": "Sina Piroozmandan", "nameFa": "سینا پیروزمندان", "role": "student"}, {"name": "Mohammad Taqi Zadeh Beyrami", "nameFa": "محمد تقی زاده بیرامی", "role": "student"}, {"name": "Teta Sabeti", "nameFa": "تتا ثابتی", "role": "student"}, {"name": "Narges Jafari", "nameFa": "نرگس جعفری", "role": "student"}, {"name": "Mohammad Amin Jangi", "nameFa": "محمدامین جنگی", "role": "student"}, {"name": "Ghazal Haji Ahmadi Barforoush", "nameFa": "غزل حاجی احمدی بارفروش", "role": "student"}, {"name": "Shayan Khademi", "nameFa": "شایان خادمی", "role": "student"}, {"name": "Parsa Khodayari", "nameFa": "پارسا خدایاری", "role": "student"}, {"name": "Paria Khalili", "nameFa": "پریا خلیلی", "role": "student"}, {"name": "Arman Khorshidi", "nameFa": "ارمان خورشیدی", "role": "student"}, {"name": "Ahmad Reza Dehqan", "nameFa": "احمدرضا دهقان", "role": "student"}, {"name": "Amir Ali Dehqani", "nameFa": "امیرعلی دهقانی", "role": "student"}, {"name": "Maryam Zolqadr", "nameFa": "مریم ذوالقدر", "role": "student"}, {"name": "Bardiya Raeisian", "nameFa": "بردیا رئیسیان", "role": "student"}, {"name": "Fatemeh Raeisi Hasani", "nameFa": "فاطمه رئیسی حسنی", "role": "student"}, {"name": "Zahra Rajabi", "nameFa": "زهرا رجبی", "role": "student"}, {"name": "Mohammad Hossein Rostami", "nameFa": "محمدحسین رستمی", "role": "student"}, {"name": "Ali Rezaei", "nameFa": "علی رضائی", "role": "student"}, {"name": "Ali Rouhi", "nameFa": "علی روحی", "role": "student"}, {"name": "Mostafa Zarei", "nameFa": "مصطفی زارعی", "role": "student"}, {"name": "Mohammad Zangeneh", "nameFa": "محمد زنگنه", "role": "student"}, {"name": "Parsa Saeednia", "nameFa": "پارسا سعیدنیا", "role": "student"}, {"name": "Farid Soltani", "nameFa": "فرید سلطانی", "role": "guest"}, {"name": "Mohammad Souri", "nameFa": "محمد سوری", "role": "student"}, {"name": "Mozhan Seyed Ali Lavasani", "nameFa": "موژان سیدعلی لواسانی", "role": "student"}, {"name": "Mehdi Seifi Pour", "nameFa": "مهدی سیفی پور", "role": "professor"}, {"name": "Fatemeh Shaeri", "nameFa": "فاطمه شاعری", "role": "student"}, {"name": "Seyed Mohammad Javad Sharifi", "nameFa": "سیدمحمدجواد شریفی", "role": "student"}, {"name": "Helia Sadeqi", "nameFa": "هلیا صادقی", "role": "student"}, {"name": "Bardiya Safari", "nameFa": "بردیا صفری", "role": "student"}, {"name": "Amir Hossein Safari", "nameFa": "امیرحسین صفری", "role": "student"}, {"name": "Shahla Zia", "nameFa": "شهلا ضیاء", "role": "student"}, {"name": "Teta Talebi", "nameFa": "تتا طالبی", "role": "student"}, {"name": "Arash Taheri Fard", "nameFa": "ارش طاهری فرد", "role": "student"}, {"name": "Amir Hossein Aref", "nameFa": "امیرحسین عارف", "role": "student"}, {"name": "Mohammad Sadra Abbasi", "nameFa": "محمدصدرا عباسی", "role": "student"}, {"name": "Paniz Alam ol-Hoda", "nameFa": "پانیذ علم الهدی", "role": "student"}, {"name": "Reyhaneh Ali Mohammadi", "nameFa": "ریحانه علی محمدی", "role": "student"}, {"name": "Bahareh Einollahi", "nameFa": "بهاره عین اللهی", "role": "student"}, {"name": "Kian Fotovat", "nameFa": "کیان فتوت", "role": "student"}, {"name": "Alireza Farahi Qahi", "nameFa": "علیرضا فرهی قهی", "role": "student"}, {"name": "Arian Feiz Abadi", "nameFa": "آرین فیض آبادی", "role": "student"}, {"name": "Mohammad Hossein Kordbacheh Mafi", "nameFa": "محمدحسین کردبچه‌ای مافی", "role": "student"}, {"name": "Zanko Karimi", "nameFa": "زانکو کریمی", "role": "student"}, {"name": "Parsa Kafshdouzi Boukani", "nameFa": "پارسا کفش دوزی بوکانی", "role": "student"}, {"name": "Mohaddeseh Mojahed", "nameFa": "محدثه مجاهد", "role": "student"}, {"name": "Parisa Mohammadi", "nameFa": "پریسا محمدی", "role": "student"}, {"name": "Ali Mohammadi", "nameFa": "علی محمدی", "role": "student"}, {"name": "Seyed Hamid Mahmoudi", "nameFa": "سیدحمید محمودی", "role": "student"}, {"name": "Najmeh Madadi", "nameFa": "نجمه مددی", "role": "student"}, {"name": "Mohammad Moshiri Belasour", "nameFa": "محمد مشیری بلاسور", "role": "guest"}, {"name": "Shayan Maleki", "nameFa": "شایان ملکی", "role": "student"}, {"name": "Mohammad Sadeq Mahdavi Pour", "nameFa": "محمدصادق مهدوی پور", "role": "student"}, {"name": "Ali Mahdian", "nameFa": "علی مهدیان", "role": "student"}, {"name": "Seyed Mani Mirshabani", "nameFa": "سیدمانی میرشعبانی", "role": "student"}, {"name": "Seyed Alireza Mirshafiei", "nameFa": "سیدعلیرضا میرشفیعی", "role": "student"}, {"name": "Hooman Mirnouri", "nameFa": "هومن میرنوری", "role": "student"}, {"name": "Atousa Naeij Nouri", "nameFa": "اتوسا نائیج نوری", "role": "student"}, {"name": "Asal Naderi", "nameFa": "عسل نادری", "role": "student"}, {"name": "Zahra Najmi", "nameFa": "زهرا نجمی", "role": "student"}, {"name": "Samina Nemati", "nameFa": "ثمینا نعمتی", "role": "student"}, {"name": "Kasra Nahavandi", "nameFa": "کسری نهاوندی", "role": "student"}, {"name": "Amir Hossein Nourani", "nameFa": "امیرحسین نورانی", "role": "student"}, {"name": "Melina Norouztajari", "nameFa": "ملینا نوروزطجری", "role": "student"}, {"name": "Aydin Niazmand", "nameFa": "ایدین نیازمند", "role": "guest"}, {"name": "Mohammad Niazi", "nameFa": "محمد نیازی", "role": "student"}, {"name": "Mohammad Vaziri", "nameFa": "محمد وزیری", "role": "student"}];
  const $ = id => document.getElementById(id);
  const esc = s => String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const randSeed = () => (Math.random() * 0xffffffff) >>> 0;

  function defaultData() {
    return {
      prof: null,
      people: ROSTER.map(p => ({ id: uid(), name: p.name, nameFa: p.nameFa,
        role: p.role, template: null })),
      sessions: [], attempts: [], currentSessionId: null
    };
  }
  function load() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* fall through */ }
    const d = defaultData();
    localStorage.setItem(LS_KEY, JSON.stringify(d));
    return d;
  }
  let DB = load();
  const save = () => localStorage.setItem(LS_KEY, JSON.stringify(DB));
  const currentSession = () => DB.sessions.find(s => s.id === DB.currentSessionId) || null;
  const personById = id => DB.people.find(p => p.id === id);

  async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
  }
  const randomSalt = () => Array.from(crypto.getRandomValues(new Uint8Array(8)),
    b => b.toString(16).padStart(2, '0')).join('');

  function showResult(kind, msg) {
    const el = $('result');
    el.className = 'result ' + kind;
    el.textContent = msg;
    el.style.display = 'block';
  }

  // ---------- signature pad capture (memory only) ----------
  const pad = $('pad');
  const ctx = pad.getContext('2d');
  let points = [];           // raw points, wiped after every extraction
  let activePointerId = null;
  let activePointerType = null;
  let penActive = false;

  function sizePad() {
    const r = pad.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    pad.width = Math.max(300, Math.round(r.width * dpr));
    pad.height = Math.round(260 * dpr);
    ctx.lineWidth = 2.2 * dpr;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = '#00e5ff';
  }
  function clearPad() {
    points = [];
    ctx.clearRect(0, 0, pad.width, pad.height);
  }
  function padPos(e) {
    const r = pad.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (pad.width / r.width),
             y: (e.clientY - r.top) * (pad.height / r.height) };
  }
  function record(e, down) {
    const pos = padPos(e);
    points.push({ x: pos.x, y: pos.y, t: e.timeStamp,
      pressure: e.pressure || 0, tiltX: e.tiltX || 0, tiltY: e.tiltY || 0,
      pointerType: e.pointerType || 'touch', down });
    return pos;
  }
  let lastDraw = null;
  pad.addEventListener('pointerdown', e => {
    // palm rejection: ignore touch while a pen is down / recently active
    if (penActive && e.pointerType === 'touch') return;
    if (activePointerId !== null) return;
    activePointerId = e.pointerId;
    activePointerType = e.pointerType;
    if (e.pointerType === 'pen') penActive = true;
    try { pad.setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ }
    lastDraw = record(e, true);
    e.preventDefault();
  });
  pad.addEventListener('pointermove', e => {
    if (e.pointerId !== activePointerId) return;
    const evs = (e.getCoalescedEvents && e.getCoalescedEvents().length)
      ? e.getCoalescedEvents() : [e];
    for (const ev of evs) {
      const pos = record(ev, true);
      if (lastDraw) {
        ctx.beginPath(); ctx.moveTo(lastDraw.x, lastDraw.y);
        ctx.lineTo(pos.x, pos.y); ctx.stroke();
      }
      lastDraw = pos;
    }
    e.preventDefault();
  });
  function endPointer(e) {
    if (e.pointerId !== activePointerId) return;
    record(e, false); // pen-up marker (timing of lifts is a feature)
    activePointerId = null; activePointerType = null; lastDraw = null;
    if (e.pointerType === 'pen') setTimeout(() => { penActive = false; }, 300);
  }
  pad.addEventListener('pointerup', endPointer);
  pad.addEventListener('pointercancel', endPointer);

  // Extract features from the pad, then WIPE raw points and clear the canvas.
  function takeSample(nSamples) {
    const err = DYN.validatePoints(points);
    if (err) { showResult('err', err); return null; }
    const feat = DYN.extractFeatures(points, nSamples);
    clearPad(); // raw points + ink gone; only dynamics features remain
    return feat;
  }

  // ---------- flow state ----------
  // flow = {kind:'enroll'|'checkin', personId, stage, samples:[], digits:{},
  //         digitQueue:[], mode, withDigits, sigScore, sigHash, inputType}
  let flow = null;
  function setPadPrompt(title, note) {
    $('padTitle').textContent = title;
    $('padNote').textContent = note || '';
  }
  function idlePrompt() {
    flow = null;
    setPadPrompt('Signature pad', 'Choose Enroll or Check-in above to begin. ' +
      'Your drawing is never stored — only its movement dynamics, in protected form.');
    $('submitSample').disabled = true;
  }

  // ---------- enrollment ----------
  function startEnroll() {
    const person = personById($('enrollStudent').value);
    if (!person) { showResult('err', 'Select a student first.'); return; }
    if (person.template && !confirm(person.name + ' is already enrolled (seed v' +
        person.template.seedVersion + '). Re-enrolling replaces the template and ' +
        'bumps the seed version; the old template becomes useless. Continue?')) return;
    flow = { kind: 'enroll', personId: person.id, stage: 'samples', samples: [],
      digits: {}, digitQueue: [],
      mode: document.querySelector('input[name=enrollMode]:checked').value,
      withDigits: $('enrollDigits').checked,
      seed: randSeed(),
      seedVersion: person.template ? person.template.seedVersion + 1
        : (person.pendingSeedVersion || 1) };
    $('submitSample').disabled = false;
    clearPad();
    enrollPrompt();
    showResult('info', 'Enrolling ' + person.name + ' (' +
      (flow.mode === 'pseudo' ? 'secret gesture' : 'real signature') + ').');
  }
  function enrollPrompt() {
    const person = personById(flow.personId);
    if (flow.stage === 'samples') {
      setPadPrompt('Enroll ' + person.name + ' — sample ' + (flow.samples.length + 1) + ' of 5',
        flow.mode === 'pseudo'
          ? 'Draw your secret gesture — invent a doodle you will use only here. Same gesture every time.'
          : 'Sign naturally, the way you always sign. Same input (pen/finger) every time.');
    } else if (flow.stage === 'redo') {
      setPadPrompt('Enroll ' + person.name + ' — redo sample ' + (flow.redoIndex + 1),
        'That sample looked inconsistent with the others. Draw it once more, naturally.');
    } else if (flow.stage === 'digits') {
      const d = flow.digitQueue[0];
      const done = (flow.digits[d] || []).length;
      setPadPrompt('Enroll ' + person.name + ' — write digit ' + d + ' (' + (done + 1) + ' of 2)',
        'Write the digit the way you naturally write it.');
    }
  }
  function enrollSample(feat) {
    if (flow.stage === 'digits') {
      const d = flow.digitQueue[0];
      const f = feat; // already extracted at digit length by caller
      (flow.digits[d] = flow.digits[d] || []).push({
        blocks: DYN.protectSequence(f.seq, flow.seed),
        globalQ: DYN.protectGlobal(f.global) });
      if (flow.digits[d].length >= 2) flow.digitQueue.shift();
      if (!flow.digitQueue.length) return finishEnroll();
      enrollPrompt(); return;
    }
    const ref = { blocks: DYN.protectSequence(feat.seq, flow.seed),
      globalQ: DYN.protectGlobal(feat.global) };
    if (flow.stage === 'redo') {
      flow.samples[flow.redoIndex] = ref;
      flow.stage = 'samples';
    } else {
      flow.samples.push(ref);
      flow.inputType = feat.inputType;
      flow.usePressure = feat.usePressure;
    }
    if (flow.samples.length < 5) { enrollPrompt(); return; }
    const outlier = DYN.enrollmentOutlier(flow.samples);
    if (outlier >= 0 && !flow.redoDone) {
      flow.redoDone = true; flow.redoIndex = outlier; flow.stage = 'redo';
      enrollPrompt();
      showResult('info', 'Sample ' + (outlier + 1) + ' was inconsistent — please redo it.');
      return;
    }
    if (flow.withDigits) {
      flow.stage = 'digits';
      flow.digitQueue = ['0','1','2','3','4','5','6','7','8','9'];
      enrollPrompt(); return;
    }
    finishEnroll();
  }
  function finishEnroll() {
    const person = personById(flow.personId);
    person.template = {
      seed: flow.seed, seedVersion: flow.seedVersion, mode: flow.mode,
      inputType: flow.inputType || 'finger', usePressure: !!flow.usePressure,
      refs: flow.samples,
      digits: flow.withDigits ? flow.digits : null,
      thresholds: DYN.estimateThresholds(flow.samples),
      enrolledAt: new Date().toISOString()
    };
    save(); renderAll();
    showResult('ok', person.name + ' enrolled. Protected template stored ' +
      '(seed v' + flow.seedVersion + ', input: ' + person.template.inputType +
      (flow.withDigits ? ', digit challenge on' : '') + '). No image was stored.');
    idlePrompt();
  }

  // ---------- check-in ----------
  function startCheckin() {
    const session = currentSession();
    if (!session) { showResult('err', 'No active session. The professor must start one first.'); return; }
    const person = personById($('checkinStudent').value);
    if (!person) { showResult('err', 'Select your name first.'); return; }
    if (!person.template) { showResult('err', person.name + ' is not enrolled yet — enroll first.'); return; }
    const already = DB.attempts.some(a => a.sessionId === session.id &&
      a.personId === person.id && a.decision === 'accept');
    if (already) { showResult('info', person.name + ' is already checked in for this session.'); return; }
    flow = { kind: 'checkin', personId: person.id, stage: 'signature',
      digitQueue: [], digitScores: [] };
    $('submitSample').disabled = false;
    clearPad();
    setPadPrompt('Check-in: ' + person.name,
      person.template.mode === 'pseudo'
        ? 'Draw your secret gesture.'
        : 'Sign naturally, with the same input you enrolled with (' + person.template.inputType + ').');
    showResult('info', 'Session code ' + session.code + '. Sign, then press Submit.');
  }
  function checkinSignature(feat) {
    const person = personById(flow.personId);
    const tpl = person.template;
    const session = currentSession();
    if (feat.usePressure !== tpl.usePressure) {
      logAttempt(person, session, null, 'review', feat.inputType);
      showResult('err', 'Different input type than enrollment (' + feat.inputType +
        ' vs ' + tpl.inputType + ') — marked for professor review.');
      idlePrompt(); renderAll(); return;
    }
    const probe = { blocks: DYN.protectSequence(feat.seq, tpl.seed),
      globalQ: DYN.protectGlobal(feat.global) };
    const hash = DYN.probeHash(probe.blocks);
    if (session.probeHashes.includes(hash)) {
      logAttempt(person, session, null, 'reject', feat.inputType);
      showResult('err', 'Replay detected: this exact signature was already submitted in this session.');
      idlePrompt(); renderAll(); return;
    }
    session.probeHashes.push(hash); save();
    const res = DYN.scoreAgainstRefs(probe, tpl.refs);
    flow.sigScore = res.score; flow.inputType = feat.inputType;
    if (session.digitChallenge && tpl.digits) {
      flow.stage = 'digits';
      flow.digitQueue = session.code.split('');
      setPadPrompt('Check-in: ' + person.name + ' — write digit ' + flow.digitQueue[0],
        'Session code ' + session.code + '. Write each digit naturally, one at a time.');
      return;
    }
    finishCheckin(res.score);
  }
  function checkinDigit(feat) {
    const person = personById(flow.personId);
    const tpl = person.template;
    const d = flow.digitQueue[0];
    const probe = { blocks: DYN.protectSequence(feat.seq, tpl.seed),
      globalQ: DYN.protectGlobal(feat.global) };
    flow.digitScores.push(DYN.scoreAgainstRefs(probe, tpl.digits[d]).score);
    flow.digitQueue.shift();
    if (flow.digitQueue.length) {
      setPadPrompt('Check-in: ' + person.name + ' — write digit ' + flow.digitQueue[0],
        'Session code ' + currentSession().code + '.');
      return;
    }
    const digitMean = flow.digitScores.reduce((a, b) => a + b, 0) / flow.digitScores.length;
    finishCheckin(0.7 * flow.sigScore + 0.3 * digitMean);
  }
  function finishCheckin(score) {
    const person = personById(flow.personId);
    const tpl = person.template;
    const session = currentSession();
    let decision = DYN.decide(score, tpl.thresholds);
    let note = '';
    if (flow.inputType === 'mouse' && tpl.inputType !== 'mouse' && decision === 'accept') {
      decision = 'review';
      note = ' Mouse input is the weakest channel, so this needs professor review.';
    }
    logAttempt(person, session, score, decision, flow.inputType);
    const msg = {
      accept: 'Checked in. Welcome, ' + person.name + '.',
      review: 'Borderline match — flagged for professor review, ' + person.name + '.',
      reject: 'No match. Try again, signing naturally with your enrolled input.'
    }[decision];
    showResult(decision === 'accept' ? 'ok' : decision === 'review' ? 'info' : 'err',
      msg + ' (score ' + score.toFixed(3) + ')' + note);
    idlePrompt(); renderAll();
  }
  function logAttempt(person, session, score, decision, inputType) {
    // Attempt log stores score + decision only — never signature data.
    DB.attempts.push({ sessionId: session.id, personId: person.id,
      score: score === null ? null : Math.round(score * 1000) / 1000,
      decision, inputType, ts: new Date().toISOString() });
    save();
  }

  $('submitSample').addEventListener('click', () => {
    if (!flow) return;
    const isDigit = flow.stage === 'digits';
    const feat = takeSample(isDigit ? DYN.N_SAMPLES_DIGIT : DYN.N_SAMPLES);
    if (!feat) return;
    if (flow.kind === 'enroll') enrollSample(feat);
    else if (isDigit) checkinDigit(feat);
    else checkinSignature(feat);
  });
  $('clearPad').addEventListener('click', clearPad);
  $('startEnroll').addEventListener('click', startEnroll);
  $('startCheckin').addEventListener('click', startCheckin);

  // ---------- professor panel ----------
  let profUnlocked = false;
  async function profGate() {
    const pw = $('profPassword').value;
    if (!pw) { showResult('err', 'Enter the professor password.'); return; }
    if (!DB.prof) {
      const salt = randomSalt();
      DB.prof = { salt, hash: await sha256Hex(salt + pw) };
      save(); profUnlocked = true;
      showResult('ok', 'Professor password set on this device.');
    } else {
      const hash = await sha256Hex(DB.prof.salt + pw);
      if (hash !== DB.prof.hash) { showResult('err', 'Wrong password.'); return; }
      profUnlocked = true;
      showResult('ok', 'Professor panel unlocked.');
    }
    $('profPassword').value = '';
    renderAll();
  }
  $('profGate').addEventListener('click', profGate);

  $('startSession').addEventListener('click', () => {
    if (!profUnlocked) { showResult('err', 'Unlock the professor panel first.'); return; }
    const code = String(Math.floor(1000 + Math.random() * 9000));
    const s = { id: uid(), code, startedAt: new Date().toISOString(), endedAt: null,
      digitChallenge: $('sessionDigits').checked, probeHashes: [] };
    DB.sessions.push(s); DB.currentSessionId = s.id; save(); renderAll();
    showResult('ok', 'Session started. Code ' + code +
      (s.digitChallenge ? ' (digit challenge on)' : '') + '.');
  });
  $('endSession').addEventListener('click', () => {
    const s = currentSession();
    if (!s) return;
    s.endedAt = new Date().toISOString(); DB.currentSessionId = null;
    save(); renderAll(); showResult('info', 'Session ended.');
  });

  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  $('exportCsv').addEventListener('click', () => {
    const rows = [['session_code', 'started_at', 'student', 'role', 'score',
      'decision', 'input_type', 'timestamp']];
    for (const a of DB.attempts) {
      const s = DB.sessions.find(x => x.id === a.sessionId) || {};
      const p = personById(a.personId) || {};
      rows.push([s.code || '', s.startedAt || '', p.name || '', p.role || '',
        a.score === null ? '' : a.score, a.decision, a.inputType, a.ts]);
    }
    download('attendance-dynamic.csv',
      rows.map(r => r.map(c => '"' + String(c).replace(/"/g, '""') + '"').join(',')).join('\n'),
      'text/csv');
  });
  $('exportJson').addEventListener('click', () => {
    download('attendance-dynamic.json', JSON.stringify({
      exportedAt: new Date().toISOString(),
      roster: DB.people.map(p => ({ name: p.name, role: p.role,
        enrolled: !!p.template,
        mode: p.template ? p.template.mode : null,
        inputType: p.template ? p.template.inputType : null,
        seedVersion: p.template ? p.template.seedVersion : null })),
      sessions: DB.sessions.map(s => ({ code: s.code, startedAt: s.startedAt,
        endedAt: s.endedAt, digitChallenge: s.digitChallenge })),
      attempts: DB.attempts.map(a => ({ student: (personById(a.personId) || {}).name,
        score: a.score, decision: a.decision, inputType: a.inputType, ts: a.ts }))
    }, null, 2), 'application/json');
  });
  $('clearData').addEventListener('click', () => {
    if (!profUnlocked) { showResult('err', 'Unlock the professor panel first.'); return; }
    if (!confirm('Delete ALL dynamic-attendance data on this device ' +
        '(templates, sessions, attempts)? This cannot be undone.')) return;
    DB = defaultData(); save(); profUnlocked = false; renderAll(); idlePrompt();
    showResult('info', 'All data cleared.');
  });
  $('rosterBody').addEventListener('click', e => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || !profUnlocked) return;
    const person = personById(btn.dataset.id);
    if (!person) return;
    if (btn.dataset.action === 'reenroll') {
      if (!confirm('Cancel ' + person.name + "'s template? The seed version bumps " +
          'and the old template becomes useless; they must enroll again.')) return;
      const v = person.template ? person.template.seedVersion + 1 : 1;
      person.template = null; person.pendingSeedVersion = v;
      save(); renderAll();
      showResult('info', person.name + ' must re-enroll (next seed v' + v + ').');
    }
  });

  // ---------- rendering ----------
  function fillStudentSelects() {
    const opts = DB.people.map(p =>
      '<option value="' + p.id + '">' + esc(p.name) +
      (p.role !== 'student' ? ' (' + p.role + ')' : '') +
      (p.template ? ' ✓' : '') + '</option>').join('');
    for (const id of ['enrollStudent', 'checkinStudent']) {
      const sel = $(id), cur = sel.value;
      sel.innerHTML = opts;
      if (cur) sel.value = cur;
    }
  }
  function renderAll() {
    fillStudentSelects();
    const s = currentSession();
    $('sessionBar').textContent = s
      ? 'Active session — code ' + s.code + (s.digitChallenge ? ' · digit challenge on' : '') +
        ' · started ' + new Date(s.startedAt).toLocaleTimeString()
      : 'No active session. The professor starts one from the panel below.';
    $('profTools').style.display = profUnlocked ? 'block' : 'none';
    $('profGateRow').style.display = profUnlocked ? 'none' : 'flex';
    if (!profUnlocked) return;
    const present = new Set(DB.attempts
      .filter(a => s && a.sessionId === s.id && a.decision === 'accept')
      .map(a => a.personId));
    const review = new Set(DB.attempts
      .filter(a => s && a.sessionId === s.id && a.decision === 'review')
      .map(a => a.personId));
    $('attSummary').textContent = present.size + ' present / ' + DB.people.length +
      ' on roster' + (review.size ? ' · ' + review.size + ' awaiting review' : '');
    $('rosterBody').innerHTML = DB.people.map(p => {
      const t = p.template;
      const status = present.has(p.id) ? 'present'
        : review.has(p.id) ? 'review' : '—';
      return '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.role) + '</td><td>' +
        (t ? esc(t.mode) + ' · ' + esc(t.inputType) + ' · seed v' + t.seedVersion +
             (t.digits ? ' · digits' : '') : 'not enrolled') +
        '</td><td>' + status + '</td><td>' +
        (t ? '<button class="mini danger" data-action="reenroll" data-id="' + p.id +
             '">Cancel template</button>' : '') + '</td></tr>';
    }).join('');
    const rows = DB.attempts.slice(-60).reverse().map(a => {
      const p = personById(a.personId) || {};
      const sess = DB.sessions.find(x => x.id === a.sessionId) || {};
      return '<tr><td>' + esc(p.name || '?') + '</td><td>' + esc(sess.code || '') +
        '</td><td>' + (a.score === null ? '—' : a.score.toFixed(3)) + '</td><td>' +
        esc(a.decision) + '</td><td>' + esc(a.inputType) + '</td><td>' +
        new Date(a.ts).toLocaleTimeString() + '</td></tr>';
    }).join('');
    $('attemptsBody').innerHTML = rows ||
      '<tr><td colspan="6">No attempts yet.</td></tr>';
  }

  // tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b === btn));
      for (const name of ['checkin', 'enroll', 'prof'])
        $('panel-' + name).style.display = name === btn.dataset.tab ? 'block' : 'none';
    });
  });

  window.addEventListener('resize', () => { if (!points.length) sizePad(); });
  sizePad();
  renderAll();
  idlePrompt();
}

// SHAYEGAN ATTENDANCE — client-side signature attendance (Computer Vision course project)
// Security model: photos are processed in-memory only and discarded. Nothing image-like
// is ever stored. Enrolled signatures are stored ONLY as a protected template:
// a 256-bit locality-sensitive hash (SimHash) of the signature's features, computed
// with a per-student random seed, plus coarse statistics. The template cannot be
// turned back into an image. Matching compares hashes, never images.

'use strict';

// ============================= CORE CV (pure, testable) =============================
// Images are { w, h, gray: Uint8Array } with values 0..255 (0 = black ink).

function rgbaToGray(data, w, h) {
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    gray[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) | 0;
  }
  return { w, h, gray };
}

function downscaleGray(img, maxW) {
  if (img.w <= maxW) return img;
  const scale = maxW / img.w;
  const w2 = Math.round(img.w * scale), h2 = Math.round(img.h * scale);
  const out = new Uint8Array(w2 * h2);
  for (let y = 0; y < h2; y++) {
    const sy = Math.min(img.h - 1, (y / scale) | 0);
    for (let x = 0; x < w2; x++) {
      const sx = Math.min(img.w - 1, (x / scale) | 0);
      out[y * w2 + x] = img.gray[sy * img.w + sx];
    }
  }
  return { w: w2, h: h2, gray: out };
}

function gaussianBlur3x3(img) {
  const { w, h, gray } = img;
  const out = new Uint8Array(w * h);
  const k = [1, 2, 1, 2, 4, 2, 1, 2, 1];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0, ki = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.min(h - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++, ki++) {
          const xx = Math.min(w - 1, Math.max(0, x + dx));
          sum += gray[yy * w + xx] * k[ki];
        }
      }
      out[y * w + x] = (sum / 16) | 0;
    }
  }
  return { w, h, gray: out };
}

function otsuThreshold(gray) {
  const hist = new Array(256).fill(0);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, maxVar = -1, threshold = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) { maxVar = between; threshold = t; }
  }
  return threshold;
}

// Binary image: 1 = ink (dark), 0 = paper.
function binarize(img) {
  const t = otsuThreshold(img.gray);
  const bin = new Uint8Array(img.w * img.h);
  for (let i = 0; i < bin.length; i++) bin[i] = img.gray[i] <= t ? 1 : 0;
  return { w: img.w, h: img.h, bin, threshold: t };
}

// Connected components (8-connectivity) via flood fill. Returns list of
// { pixels: [indices], minX, minY, maxX, maxY, area }.
function connectedComponents(bimg) {
  const { w, h, bin } = bimg;
  const label = new Int32Array(w * h).fill(-1);
  const comps = [];
  const stack = [];
  for (let start = 0; start < w * h; start++) {
    if (bin[start] !== 1 || label[start] !== -1) continue;
    const id = comps.length;
    const pixels = [];
    let minX = w, minY = h, maxX = 0, maxY = 0;
    stack.length = 0;
    stack.push(start);
    label[start] = id;
    while (stack.length) {
      const p = stack.pop();
      pixels.push(p);
      const x = p % w, y = (p / w) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const np = ny * w + nx;
          if (bin[np] === 1 && label[np] === -1) { label[np] = id; stack.push(np); }
        }
      }
    }
    comps.push({ pixels, minX, minY, maxX, maxY, area: pixels.length });
  }
  return comps;
}

// Group nearby components into signature clusters (a signature = several strokes).
// Two components merge when the gap between their bounding boxes is small relative
// to typical stroke size. Returns clusters: { comps, minX, minY, maxX, maxY, area }.
function clusterComponents(comps, imgW, imgH) {
  const minArea = Math.max(12, Math.round(imgW * imgH * 0.00004));
  const kept = comps.filter(c => c.area >= minArea);
  if (!kept.length) return [];
  const heights = kept.map(c => c.maxY - c.minY + 1).sort((a, b) => a - b);
  const medianH = heights[heights.length >> 1] || 10;
  const gap = Math.max(12, Math.round(medianH * 1.4));
  const parent = kept.map((_, i) => i);
  const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
  for (let i = 0; i < kept.length; i++) {
    for (let j = i + 1; j < kept.length; j++) {
      const a = kept[i], b = kept[j];
      const dx = Math.max(0, Math.max(a.minX, b.minX) - Math.min(a.maxX, b.maxX));
      const dy = Math.max(0, Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY));
      if (dx <= gap && dy <= gap) union(i, j);
    }
  }
  const groups = new Map();
  kept.forEach((c, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(c);
  });
  const clusters = [];
  for (const list of groups.values()) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, area = 0;
    for (const c of list) {
      minX = Math.min(minX, c.minX); minY = Math.min(minY, c.minY);
      maxX = Math.max(maxX, c.maxX); maxY = Math.max(maxY, c.maxY);
      area += c.area;
    }
    clusters.push({ comps: list, minX, minY, maxX, maxY, area });
  }
  // Second pass: merge clusters that look like parts of one signature — strong
  // overlap on one axis and a small gap on the other (e.g. a detached flourish
  // above the main stroke). Two different signatures on one page are normally
  // separated by a much larger gap.
  const mergeGap = Math.round(imgW * 0.07);
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i], b = clusters[j];
        const xOverlap = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
        const yOverlap = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
        const xGap = Math.max(0, Math.max(a.minX, b.minX) - Math.min(a.maxX, b.maxX));
        const yGap = Math.max(0, Math.max(a.minY, b.minY) - Math.min(a.maxY, b.maxY));
        const minW = Math.min(a.maxX - a.minX, b.maxX - b.minX) || 1;
        const minH = Math.min(a.maxY - a.minY, b.maxY - b.minY) || 1;
        if ((xOverlap > 0.35 * minW && yGap <= mergeGap) || (yOverlap > 0.35 * minH && xGap <= mergeGap)) {
          a.comps = a.comps.concat(b.comps);
          a.minX = Math.min(a.minX, b.minX); a.minY = Math.min(a.minY, b.minY);
          a.maxX = Math.max(a.maxX, b.maxX); a.maxY = Math.max(a.maxY, b.maxY);
          a.area += b.area;
          clusters.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  // Largest first.
  clusters.sort((a, b) => b.area - a.area);
  return clusters;
}

// Extract a cluster's binary crop (with margin) from the binary image.
function cropCluster(bimg, cluster, margin) {
  const x0 = Math.max(0, cluster.minX - margin), y0 = Math.max(0, cluster.minY - margin);
  const x1 = Math.min(bimg.w - 1, cluster.maxX + margin), y1 = Math.min(bimg.h - 1, cluster.maxY + margin);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  const bin = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) bin[y * w + x] = bimg.bin[(y0 + y) * bimg.w + (x0 + x)];
  }
  return { w, h, bin };
}

// Resize a binary crop to a fixed grid (area-average then threshold), centroid-aligned.
function normalizeSignature(crop, gw, gh) {
  // Centroid of ink
  let sx = 0, sy = 0, n = 0;
  for (let y = 0; y < crop.h; y++) for (let x = 0; x < crop.w; x++) {
    if (crop.bin[y * crop.w + x]) { sx += x; sy += y; n++; }
  }
  if (n === 0) return new Uint8Array(gw * gh);
  const cx = sx / n, cy = sy / n;
  // Shift so centroid lands at grid center, scale so bbox fits grid with padding.
  const scale = Math.min((gw - 8) / crop.w, (gh - 8) / crop.h);
  const grid = new Float32Array(gw * gh);
  for (let y = 0; y < crop.h; y++) {
    for (let x = 0; x < crop.w; x++) {
      if (!crop.bin[y * crop.w + x]) continue;
      const gx = Math.round(gw / 2 + (x - cx) * scale);
      const gy = Math.round(gh / 2 + (y - cy) * scale);
      if (gx >= 0 && gx < gw && gy >= 0 && gy < gh) grid[gy * gw + gx] += 1;
    }
  }
  const out = new Uint8Array(gw * gh);
  for (let i = 0; i < out.length; i++) out[i] = grid[i] > 0 ? 1 : 0;
  // One dilation pass: small drawing shifts between sessions still overlap.
  const dil = new Uint8Array(gw * gh);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    if (!out[y * gw + x]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx >= 0 && ny >= 0 && nx < gw && ny < gh) dil[ny * gw + nx] = 1;
    }
  }
  return dil;
}

// Hu moments (log-scaled) of a binary grid.
function huMoments(grid, gw, gh) {
  let m00 = 0, m10 = 0, m01 = 0;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    if (grid[y * gw + x]) { m00++; m10 += x; m01 += y; }
  }
  if (m00 === 0) return [0, 0, 0, 0, 0, 0, 0];
  const xb = m10 / m00, yb = m01 / m00;
  const mu = (p, q) => {
    let s = 0;
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      if (grid[y * gw + x]) s += Math.pow(x - xb, p) * Math.pow(y - yb, q);
    }
    return s;
  };
  const eta = (p, q) => mu(p, q) / Math.pow(m00, 1 + (p + q) / 2);
  const e20 = eta(2, 0), e02 = eta(0, 2), e11 = eta(1, 1);
  const e30 = eta(3, 0), e12 = eta(1, 2), e21 = eta(2, 1), e03 = eta(0, 3);
  const h1 = e20 + e02;
  const h2 = (e20 - e02) * (e20 - e02) + 4 * e11 * e11;
  const h3 = Math.pow(e30 - 3 * e12, 2) + Math.pow(3 * e21 - e03, 2);
  const h4 = Math.pow(e30 + e12, 2) + Math.pow(e21 + e03, 2);
  const h5 = (e30 - 3 * e12) * (e30 + e12) * (Math.pow(e30 + e12, 2) - 3 * Math.pow(e21 + e03, 2)) +
             (3 * e21 - e03) * (e21 + e03) * (3 * Math.pow(e30 + e12, 2) - Math.pow(e21 + e03, 2));
  const h6 = (e20 - e02) * (Math.pow(e30 + e12, 2) - Math.pow(e21 + e03, 2)) +
             4 * e11 * (e30 + e12) * (e21 + e03);
  const h7 = (3 * e21 - e03) * (e30 + e12) * (Math.pow(e30 + e12, 2) - 3 * Math.pow(e21 + e03, 2)) -
             (e30 - 3 * e12) * (e21 + e03) * (3 * Math.pow(e30 + e12, 2) - Math.pow(e21 + e03, 2));
  return [h1, h2, h3, h4, h5, h6, h7].map(v => {
    const a = Math.abs(v);
    return a < 1e-12 ? 0 : -Math.sign(v) * Math.log10(a);
  });
}

// Zhang–Suen thinning of a binary grid (for skeleton statistics).
function thinZhangSuen(grid, gw, gh) {
  const img = Uint8Array.from(grid);
  const P = (x, y) => (x < 0 || y < 0 || x >= gw || y >= gh) ? 0 : img[y * gw + x];
  let changed = true;
  while (changed) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      const toRemove = [];
      for (let y = 1; y < gh - 1; y++) {
        for (let x = 1; x < gw - 1; x++) {
          if (!img[y * gw + x]) continue;
          const p2 = P(x, y - 1), p3 = P(x + 1, y - 1), p4 = P(x + 1, y), p5 = P(x + 1, y + 1);
          const p6 = P(x, y + 1), p7 = P(x - 1, y + 1), p8 = P(x - 1, y), p9 = P(x - 1, y - 1);
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          const seq = [p2, p3, p4, p5, p6, p7, p8, p9, p2];
          let A = 0;
          for (let i = 0; i < 8; i++) if (seq[i] === 0 && seq[i + 1] === 1) A++;
          if (A !== 1) continue;
          if (step === 0) { if (p2 * p4 * p6 !== 0 || p4 * p6 * p8 !== 0) continue; }
          else { if (p2 * p4 * p8 !== 0 || p2 * p6 * p8 !== 0) continue; }
          toRemove.push(y * gw + x);
        }
      }
      if (toRemove.length) { changed = true; for (const p of toRemove) img[p] = 0; }
    }
  }
  return img;
}

// Non-image statistics of a signature grid (safe to store: they describe the
// signature, they cannot be rendered back into a picture of it).
function signatureStats(grid, gw, gh) {
  let ink = 0, minX = gw, minY = gh, maxX = -1, maxY = -1;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    if (grid[y * gw + x]) { ink++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
  }
  const bw = Math.max(1, maxX - minX + 1), bh = Math.max(1, maxY - minY + 1);
  const comps = connectedComponents({ w: gw, h: gh, bin: grid }).filter(c => c.area >= 3).length;
  const skel = thinZhangSuen(grid, gw, gh);
  let endpoints = 0, branches = 0;
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    if (!skel[y * gw + x]) continue;
    let n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const nx = x + dx, ny = y + dy;
      if (nx >= 0 && ny >= 0 && nx < gw && ny < gh && skel[ny * gw + nx]) n++;
    }
    if (n === 1) endpoints++; else if (n > 2) branches++;
  }
  return {
    aspect: +(bw / bh).toFixed(3),
    density: +(ink / (gw * gh)).toFixed(4),
    components: comps,
    endpoints,
    branches,
    hu: huMoments(grid, gw, gh).map(v => +v.toFixed(3))
  };
}

// Feature vector for a normalized signature grid (input to the protected hash).
// Ink blocks carry positive weight, empty blocks near-zero, so similarity reflects
// shared ink patterns rather than shared empty background.
function signatureFeatures(grid, gw, gh) {
  const feat = [];
  // Fine blocks (2x2 -> 48x24)
  const bw = gw >> 1, bh = gh >> 1;
  const fine = [];
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let s = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) s += grid[(2 * y + dy) * gw + (2 * x + dx)];
      fine.push(s / 4);
    }
  }
  // Smooth fine blocks with their neighbors (shift tolerance), then emit.
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let s = fine[y * bw + x] * 2, n = 2;
      if (x > 0) { s += fine[y * bw + x - 1]; n++; }
      if (x < bw - 1) { s += fine[y * bw + x + 1]; n++; }
      if (y > 0) { s += fine[(y - 1) * bw + x]; n++; }
      if (y < bh - 1) { s += fine[(y + 1) * bw + x]; n++; }
      feat.push((s / n) * 3 - 0.35);
    }
  }
  // Coarse blocks (4x4 -> 24x12): very shift-tolerant layout signature.
  const cw = gw >> 2, ch = gh >> 2;
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      let s = 0;
      for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) s += grid[(4 * y + dy) * gw + (4 * x + dx)];
      feat.push((s / 16) * 4 - 0.4);
    }
  }
  const rows = new Array(16).fill(0), cols = new Array(16).fill(0);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    if (grid[y * gw + x]) { rows[Math.min(15, (y * 16 / gh) | 0)]++; cols[Math.min(15, (x * 16 / gw) | 0)]++; }
  }
  const maxR = Math.max(...rows, 1), maxC = Math.max(...cols, 1);
  for (let r = 0; r < 2; r++) {
    rows.forEach(v => feat.push((v / maxR) * 4 - 2));
    cols.forEach(v => feat.push((v / maxC) * 4 - 2));
  }
  const hu = huMoments(grid, gw, gh);
  for (let r = 0; r < 4; r++) hu.forEach(v => feat.push(v * 0.5));
  return feat;
}

// Deterministic PRNG (mulberry32) for per-student SimHash hyperplanes.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 256-bit SimHash of a feature vector under a per-student seed. Stored as hex.
// Inverting 256 sign bits back to the original feature vector / image is infeasible.
function simhashHex(feat, seed) {
  const rnd = mulberry32(seed);
  const bits = new Uint8Array(32); // 256 bits
  for (let b = 0; b < 256; b++) {
    let dot = 0;
    for (let i = 0; i < feat.length; i++) dot += feat[i] * (rnd() * 2 - 1);
    if (dot >= 0) bits[b >> 3] |= (1 << (b & 7));
  }
  return Array.from(bits, v => v.toString(16).padStart(2, '0')).join('');
}

function hammingHex(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i += 2) {
    let x = parseInt(a.substr(i, 2), 16) ^ parseInt(b.substr(i, 2), 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}

// Photo fingerprint for replay/duplicate detection: 32x32 ink-density mask of the
// whole photo (1024 bits as hex). Near-identical photos hash almost identically;
// different photos differ in many bits. It is a fingerprint, not a stored image.
function photoHashHex(bimg) {
  const N = 32;
  const bits = new Uint8Array(N * N / 8);
  for (let gy = 0; gy < N; gy++) {
    for (let gx = 0; gx < N; gx++) {
      const x0 = Math.floor(gx * bimg.w / N), x1 = Math.max(x0 + 1, Math.floor((gx + 1) * bimg.w / N));
      const y0 = Math.floor(gy * bimg.h / N), y1 = Math.max(y0 + 1, Math.floor((gy + 1) * bimg.h / N));
      let ink = 0, tot = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { ink += bimg.bin[y * bimg.w + x]; tot++; }
      if (ink / tot > 0.08) bits[(gy * N + gx) >> 3] |= (1 << ((gy * N + gx) & 7));
    }
  }
  return Array.from(bits, v => v.toString(16).padStart(2, '0')).join('');
}

// --- Challenge-shape classification -------------------------------------------
// Moore–Neighbor boundary tracing: ordered outer contour of a binary mask.
function traceContour(mask, w, h) {
  const at = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? 0 : mask[y * w + x];
  let start = null;
  outer: for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (mask[y * w + x]) { start = [x, y]; break outer; }
  }
  if (!start) return [];
  // 8-neighborhood clockwise offsets starting from west
  const dirs = [[-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1]];
  const contour = [start];
  let cx = start[0], cy = start[1], backtrack = 0; // came from west
  const maxSteps = w * h * 2;
  for (let step = 0; step < maxSteps; step++) {
    let found = false;
    for (let k = 1; k <= 8; k++) {
      const d = (backtrack + k) % 8;
      const nx = cx + dirs[d][0], ny = cy + dirs[d][1];
      if (at(nx, ny)) {
        backtrack = (d + 4) % 8;
        cx = nx; cy = ny;
        found = true;
        break;
      }
    }
    if (!found) break;
    if (cx === start[0] && cy === start[1]) break;
    contour.push([cx, cy]);
  }
  return contour;
}

// Douglas–Peucker polygon approximation (closed contour).
function approxPolygon(points, epsilon) {
  if (points.length < 3) return points;
  const perpDist = (p, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    return Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx) / len;
  };
  const simplify = pts => {
    if (pts.length <= 2) return pts;
    const a = pts[0], b = pts[pts.length - 1];
    let maxD = 0, idx = -1;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = perpDist(pts[i], a, b);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD <= epsilon) return [a, b];
    const left = simplify(pts.slice(0, idx + 1));
    const right = simplify(pts.slice(idx));
    return left.slice(0, -1).concat(right);
  };
  // Split closed contour at the point farthest from the first point.
  const p0 = points[0];
  let far = 0, farD = -1;
  points.forEach((p, i) => { const d = Math.hypot(p[0] - p0[0], p[1] - p0[1]); if (d > farD) { farD = d; far = i; } });
  const chain1 = points.slice(0, far + 1);
  const chain2 = points.slice(far).concat([p0]);
  const s1 = simplify(chain1), s2 = simplify(chain2);
  return s1.slice(0, -1).concat(s2.slice(0, -1));
}

function convexHull(points) {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

function polygonArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s / 2);
}

// Classify a drawn outline shape: 'triangle' | 'square' | 'circle' | 'star' | 'unknown'
// Features: polygon-approximation corner count, circularity, solidity.
function classifyShape(compMask, w, h) {
  const contour = traceContour(compMask, w, h);
  if (contour.length < 30) return 'unknown';
  let perim = 0;
  for (let i = 0; i < contour.length; i++) {
    const a = contour[i], b = contour[(i + 1) % contour.length];
    perim += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const area = polygonArea(contour);
  const hullArea = Math.max(1, polygonArea(convexHull(contour)));
  const solidity = area / hullArea;
  const circularity = 4 * Math.PI * area / (perim * perim);
  const approx = approxPolygon(contour, perim * 0.02);
  const corners = approx.length;
  if (solidity < 0.72) return 'star';
  if (corners === 3) return 'triangle';
  if (corners === 4) return 'square';
  if (circularity > 0.72) return 'circle';
  if (corners >= 5 && corners <= 6 && circularity > 0.55) return 'circle';
  return 'unknown';
}

// Build a component mask (only that component's pixels) in image coordinates.
function componentMask(bimg, comp) {
  const mask = new Uint8Array(bimg.w * bimg.h);
  for (const p of comp.pixels) mask[p] = 1;
  return mask;
}

// Full photo analysis: returns signature clusters (normalized grids + features),
// the detected challenge shape (if any), and the photo dHash.
function analyzePhoto(img) {
  const small = downscaleGray(img, 900);
  const blurred = gaussianBlur3x3(small);
  const bimg = binarize(blurred);
  const comps = connectedComponents(bimg);
  const clusters = clusterComponents(comps, bimg.w, bimg.h);
  const GW = 96, GH = 48;
  const signatures = clusters.map(cl => {
    const crop = cropCluster(bimg, cl, 6);
    const grid = normalizeSignature(crop, GW, GH);
    return { cluster: cl, grid, features: signatureFeatures(grid, GW, GH), stats: signatureStats(grid, GW, GH) };
  });
  // Challenge shape: look for a compact component in the top-right region first,
  // then anywhere, whose silhouette classifies as a known shape and which is not
  // part of the largest signature cluster.
  let shape = 'unknown';
  const shapeCandidates = comps
    .filter(c => c.area >= 60)
    .sort((a, b) => {
      const score = c => {
        const cx = (c.minX + c.maxX) / 2 / bimg.w, cy = (c.minY + c.maxY) / 2 / bimg.h;
        return (cx > 0.6 && cy < 0.45 ? 0 : 1) * 1e9 - c.area;
      };
      return score(a) - score(b);
    });
  for (const c of shapeCandidates) {
    const cw = c.maxX - c.minX + 1, ch = c.maxY - c.minY + 1;
    if (cw < 18 || ch < 18) continue;
    // crop mask to bbox for speed
    const mask = new Uint8Array(cw * ch);
    for (const p of c.pixels) {
      const x = p % bimg.w, y = (p / bimg.w) | 0;
      mask[(y - c.minY) * cw + (x - c.minX)] = 1;
    }
    const s = classifyShape(mask, cw, ch);
    if (s !== 'unknown') { shape = s; break; }
  }
  return { signatures, shape, photoHash: photoHashHex(bimg), width: bimg.w, height: bimg.h };
}

// Similarity between two stored/probe stat blocks (0..1).
function statsSimilarity(a, b) {
  if (!a || !b) return 0.5;
  const dAspect = Math.abs(Math.log(a.aspect / b.aspect));
  const dDensity = Math.abs(a.density - b.density) * 6;
  const dComp = Math.abs(a.components - b.components) * 0.25;
  const dEnd = Math.abs(a.endpoints - b.endpoints) * 0.06;
  const dBranch = Math.abs(a.branches - b.branches) * 0.1;
  let dHu = 0;
  for (let i = 0; i < 7; i++) dHu += Math.abs(a.hu[i] - b.hu[i]) * 0.15;
  const dist = dAspect + dDensity + dComp + dEnd + dBranch + dHu;
  return 1 / (1 + dist);
}

// Match score between a probe signature and a stored template. Returns 0..1.
// Combines the protected-hash similarity with the non-image statistics.
// Templates may hold several enrollment samples; the best sample wins.
function matchScore(probe, template) {
  const samples = template.samples || [{ hash: template.hash, stats: template.stats }];
  let best = 0;
  for (const s of samples) {
    const probeHash = simhashHex(probe.features, template.seed);
    const hamSim = 1 - hammingHex(probeHash, s.hash) / 256;
    const statSim = statsSimilarity(probe.stats, s.stats);
    best = Math.max(best, 0.72 * hamSim + 0.28 * statSim);
  }
  return best;
}

const CV = {
  rgbaToGray, downscaleGray, gaussianBlur3x3, otsuThreshold, binarize,
  connectedComponents, clusterComponents, cropCluster, normalizeSignature,
  huMoments, thinZhangSuen, signatureStats, signatureFeatures, simhashHex,
  hammingHex, photoHashHex, traceContour, approxPolygon, classifyShape,
  analyzePhoto, statsSimilarity, matchScore
};
if (typeof module !== 'undefined' && module.exports) module.exports = CV;

// ============================= APP (browser only) =============================
if (typeof document !== 'undefined') {
  const LS_KEY = 'shayegan_attendance_v1';
  const ACCEPT = 0.68, REVIEW = 0.60, REPLAY_MAX_DIST = 25;
  const SHAPES = ['triangle', 'square', 'circle', 'star'];
  const SHAPE_ICON = { triangle: '▲', square: '■', circle: '●', star: '★' };

  const $ = id => document.getElementById(id);
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const randSeed = () => (Math.random() * 0xffffffff) >>> 0;

  async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
  }
  const randomSalt = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');

  function defaultData() {
    return {
      prof: null,
      people: [
        { id: uid(), name: "Fatemeh Ashtarian", nameFa: "فاطمه اشتریان", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Ilya Afzali", nameFa: "ایلیا افضلی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Mahdi Eqlimi", nameFa: "محمدمهدی اقلیمی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Parham Amiri", nameFa: "پرهام امیری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mahdis Amiri", nameFa: "مهدیس امیری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Kian Amini", nameFa: "کیان امینی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Ali Olya", nameFa: "علی اولیا", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Mahdi Baqeri", nameFa: "محمدمهدی باقری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Hossein Balazadeh Qazijahani", nameFa: "حسین بالازاده قاضیجهانی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Bahareh Bakhtiari", nameFa: "بهاره بختیاری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Amir Mohammad Barari", nameFa: "امیرمحمد براری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Pedram Barakat Mal Amir", nameFa: "پدرام برکت مال امیر", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Reyhaneh Barhakht", nameFa: "ریحانه برهخت", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Shayan Bashartloo", nameFa: "شایان بشارتلو", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Alireza Bahramvand", nameFa: "علیرضا بهرام وند", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Meraj Pourhosseini", nameFa: "معراج پورحسینی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Reza Pirhadi", nameFa: "محمدرضا پیرهادی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Sina Piroozmandan", nameFa: "سینا پیروزمندان", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Taqi Zadeh Beyrami", nameFa: "محمد تقی زاده بیرامی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Teta Sabeti", nameFa: "تتا ثابتی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Narges Jafari", nameFa: "نرگس جعفری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Amin Jangi", nameFa: "محمدامین جنگی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Ghazal Haji Ahmadi Barforoush", nameFa: "غزل حاجی احمدی بارفروش", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Shayan Khademi", nameFa: "شایان خادمی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Parsa Khodayari", nameFa: "پارسا خدایاری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Paria Khalili", nameFa: "پریا خلیلی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Arman Khorshidi", nameFa: "ارمان خورشیدی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Ahmad Reza Dehqan", nameFa: "احمدرضا دهقان", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Amir Ali Dehqani", nameFa: "امیرعلی دهقانی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Maryam Zolqadr", nameFa: "مریم ذوالقدر", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Bardiya Raeisian", nameFa: "بردیا رئیسیان", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Fatemeh Raeisi Hasani", nameFa: "فاطمه رئیسی حسنی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Zahra Rajabi", nameFa: "زهرا رجبی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Hossein Rostami", nameFa: "محمدحسین رستمی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Ali Rezaei", nameFa: "علی رضائی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Ali Rouhi", nameFa: "علی روحی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mostafa Zarei", nameFa: "مصطفی زارعی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Zangeneh", nameFa: "محمد زنگنه", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Parsa Saeednia", nameFa: "پارسا سعیدنیا", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Farid Soltani", nameFa: "فرید سلطانی", role: "guest", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Souri", nameFa: "محمد سوری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mozhan Seyed Ali Lavasani", nameFa: "موژان سیدعلی لواسانی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mehdi Seifi Pour", nameFa: "مهدی سیفی پور", role: "professor", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Fatemeh Shaeri", nameFa: "فاطمه شاعری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Seyed Mohammad Javad Sharifi", nameFa: "سیدمحمدجواد شریفی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Helia Sadeqi", nameFa: "هلیا صادقی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Bardiya Safari", nameFa: "بردیا صفری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Amir Hossein Safari", nameFa: "امیرحسین صفری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Shahla Zia", nameFa: "شهلا ضیاء", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Teta Talebi", nameFa: "تتا طالبی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Arash Taheri Fard", nameFa: "ارش طاهری فرد", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Amir Hossein Aref", nameFa: "امیرحسین عارف", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Sadra Abbasi", nameFa: "محمدصدرا عباسی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Paniz Alam ol-Hoda", nameFa: "پانیذ علم الهدی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Reyhaneh Ali Mohammadi", nameFa: "ریحانه علی محمدی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Bahareh Einollahi", nameFa: "بهاره عین اللهی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Kian Fotovat", nameFa: "کیان فتوت", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Alireza Farahi Qahi", nameFa: "علیرضا فرهی قهی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Arian Feiz Abadi", nameFa: "آرین فیض آبادی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Hossein Kordbacheh Mafi", nameFa: "محمدحسین کردبچه‌ای مافی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Zanko Karimi", nameFa: "زانکو کریمی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Parsa Kafshdouzi Boukani", nameFa: "پارسا کفش دوزی بوکانی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohaddeseh Mojahed", nameFa: "محدثه مجاهد", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Parisa Mohammadi", nameFa: "پریسا محمدی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Ali Mohammadi", nameFa: "علی محمدی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Seyed Hamid Mahmoudi", nameFa: "سیدحمید محمودی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Najmeh Madadi", nameFa: "نجمه مددی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Moshiri Belasour", nameFa: "محمد مشیری بلاسور", role: "guest", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Shayan Maleki", nameFa: "شایان ملکی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Sadeq Mahdavi Pour", nameFa: "محمدصادق مهدوی پور", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Ali Mahdian", nameFa: "علی مهدیان", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Seyed Mani Mirshabani", nameFa: "سیدمانی میرشعبانی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Seyed Alireza Mirshafiei", nameFa: "سیدعلیرضا میرشفیعی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Hooman Mirnouri", nameFa: "هومن میرنوری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Atousa Naeij Nouri", nameFa: "اتوسا نائیج نوری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Asal Naderi", nameFa: "عسل نادری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Zahra Najmi", nameFa: "زهرا نجمی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Samina Nemati", nameFa: "ثمینا نعمتی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Kasra Nahavandi", nameFa: "کسری نهاوندی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Amir Hossein Nourani", nameFa: "امیرحسین نورانی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Melina Norouztajari", nameFa: "ملینا نوروزطجری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Aydin Niazmand", nameFa: "ایدین نیازمند", role: "guest", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Niazi", nameFa: "محمد نیازی", role: "student", demo: false, pinHash: null, pinSalt: null, template: null },
        { id: uid(), name: "Mohammad Vaziri", nameFa: "محمد وزیری", role: "student", demo: false, pinHash: null, pinSalt: null, template: null }
      ],
      sessions: [],
      records: [],
      currentSessionId: null,
      requireShape: true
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
  function save() { localStorage.setItem(LS_KEY, JSON.stringify(DB)); }
  let DB = load();
  let profUnlocked = false;

  const currentSession = () => DB.sessions.find(s => s.id === DB.currentSessionId) || null;
  const personById = id => DB.people.find(p => p.id === id);
  const recordsFor = sid => DB.records.filter(r => r.sessionId === sid);

  function newSession() {
    const now = new Date();
    const label = now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) +
      ' ' + now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const s = { id: uid(), label, shape: SHAPES[(Math.random() * SHAPES.length) | 0], createdAt: now.toISOString(), closed: false };
    DB.sessions.push(s);
    DB.currentSessionId = s.id;
    save();
    return s;
  }

  // ---- Photo capture -------------------------------------------------------
  let captureMode = 'upload';
  let stream = null;

  async function startCamera() {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      const v = $('camVideo');
      v.srcObject = stream;
      v.style.display = 'block';
      $('snapBtn').style.display = 'inline-block';
      $('camBtn').style.display = 'none';
      captureMode = 'camera';
    } catch (e) {
      showResult('err', 'Camera is not available here. Use “Choose photo” instead.');
    }
  }
  function stopCamera() {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    const v = $('camVideo');
    if (v) v.style.display = 'none';
    const sb = $('snapBtn'); if (sb) sb.style.display = 'none';
    const cb = $('camBtn'); if (cb) cb.style.display = 'inline-block';
  }

  function imageToGray(imgEl) {
    const c = document.createElement('canvas');
    const maxW = 1200;
    const scale = Math.min(1, maxW / imgEl.naturalWidth);
    c.width = Math.round(imgEl.naturalWidth * scale);
    c.height = Math.round(imgEl.naturalHeight * scale);
    const ctx = c.getContext('2d');
    ctx.drawImage(imgEl, 0, 0, c.width, c.height);
    const data = ctx.getImageData(0, 0, c.width, c.height);
    return CV.rgbaToGray(data.data, c.width, c.height);
  }

  function loadPhotoFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { const g = imageToGray(img); URL.revokeObjectURL(url); resolve(g); };
      img.onerror = reject;
      img.src = url;
    });
  }

  function snapshotPhoto() {
    const v = $('camVideo');
    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    const data = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    return CV.rgbaToGray(data.data, c.width, c.height);
  }

  // Draw the normalized signature grid as a preview (live view only, never stored).
  function drawPreview(grid) {
    const c = $('previewCanvas');
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.fillStyle = '#111';
    const sx = c.width / 96, sy = c.height / 48;
    for (let y = 0; y < 48; y++) for (let x = 0; x < 96; x++) {
      if (grid[y * 96 + x]) ctx.fillRect(x * sx, y * sy, Math.ceil(sx), Math.ceil(sy));
    }
    c.style.display = 'block';
  }

  function showResult(kind, html) {
    const el = $('resultBox');
    el.className = 'result ' + kind;
    el.innerHTML = html;
    el.style.display = 'block';
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // ---- Enrollment ----------------------------------------------------------
  let enrollState = null; // { personId, samples: [] }

  function beginEnroll() {
    const pid = $('enrollPerson').value;
    const pin = $('enrollPin').value.trim();
    if (!pid) { showResult('err', 'Choose your name first.'); return; }
    if (!/^\d{4}$/.test(pin)) { showResult('err', 'Set a 4-digit PIN (you will use it in “Verify me” mode).'); return; }
    enrollState = { personId: pid, pin, samples: [] };
    $('enrollStep').textContent = 'Sample 1 of 2 — photograph your signature on paper, then press “Use this photo”.';
    showResult('info', 'Enrollment started. Take the first signature photo.');
  }

  async function enrollPhoto(gray) {
    const person = personById(enrollState.personId);
    const res = CV.analyzePhoto(gray);
    if (!res.signatures.length) { showResult('err', 'No signature detected. Use dark ink on plain paper, fill the frame, avoid shadows.'); return; }
    const sig = res.signatures[0];
    drawPreview(sig.grid);
    const seed = person.template ? person.template.seed : randSeed();
    enrollState.samples.push({ hash: CV.simhashHex(sig.features, seed), stats: sig.stats, seed });
    if (enrollState.samples.length < 2) {
      $('enrollStep').textContent = 'Sample 2 of 2 — sign again on a fresh area of the paper and photograph it.';
      showResult('ok', 'Sample 1 captured. Now the second one — sign naturally, do not trace the first.');
      return;
    }
    const salt = randomSalt();
    person.pinSalt = salt;
    person.pinHash = await sha256Hex(salt + ':' + enrollState.pin);
    person.template = { seed: enrollState.samples[0].seed, samples: enrollState.samples.map(s => ({ hash: s.hash, stats: s.stats })) };
    save();
    enrollState = null;
    $('enrollStep').textContent = '';
    showResult('ok', `Enrollment complete for <b>${personLabel(person)}</b>. Only a protected hash of your signature was stored — the photos were discarded.`);
    renderAll();
  }

  // ---- Check-in ------------------------------------------------------------
  function replayCheck(session, photoHash) {
    return recordsFor(session.id).some(r => CV.hammingHex(r.photoHash, photoHash) <= REPLAY_MAX_DIST);
  }

  function recordAttendance(session, person, score, photoHash) {
    const already = recordsFor(session.id).some(r => r.personId === person.id);
    if (already) return 'already';
    DB.records.push({
      sessionId: session.id, personId: person.id, time: new Date().toISOString(),
      score: +score.toFixed(3), mode: captureMode, photoHash,
      status: score >= ACCEPT ? 'recorded' : 'review'
    });
    save();
    return 'recorded';
  }

  function shapeGate(session, res) {
    if (res.shape === session.shape) return { ok: true, flag: false };
    if (DB.requireShape) return { ok: false, flag: false };
    return { ok: true, flag: true };
  }

  async function checkInAuto(gray) {
    const session = currentSession();
    if (!session || session.closed) { showResult('err', 'No open session. Ask the professor to start one.'); return; }
    const res = CV.analyzePhoto(gray);
    if (!res.signatures.length) { showResult('err', 'No signature detected in the photo.'); return; }
    const gate = shapeGate(session, res);
    if (!gate.ok) {
      showResult('err', `Challenge shape missing or wrong. This session requires a <b>${session.shape}</b> ${SHAPE_ICON[session.shape]} drawn on the paper (top-right corner). Detected: ${res.shape}.`);
      return;
    }
    if (replayCheck(session, res.photoHash)) { showResult('err', 'This exact photo was already used in this session. Take a fresh photo.'); return; }
    const enrolled = DB.people.filter(p => p.template);
    if (!enrolled.length) { showResult('err', 'Nobody is enrolled yet. Enroll your signature first.'); return; }
    const lines = [];
    let any = false;
    for (const sig of res.signatures.slice(0, 3)) {
      let best = null, bestScore = 0;
      for (const p of enrolled) {
        const sc = CV.matchScore(sig, p.template);
        if (sc > bestScore) { bestScore = sc; best = p; }
      }
      drawPreview(sig.grid);
      if (best && bestScore >= REVIEW) {
        const outcome = recordAttendance(session, best, bestScore, res.photoHash);
        any = true;
        if (outcome === 'already') lines.push(`<b>${personLabel(best)}</b> — already recorded in this session.`);
        else lines.push(`Attendance recorded — <b>${personLabel(best)}</b> (match ${(bestScore * 100).toFixed(0)}%${bestScore < ACCEPT ? ', flagged for professor review' : ''}).`);
      } else {
        lines.push(`One signature did not match any enrolled signature (best ${(bestScore * 100).toFixed(0)}%).`);
      }
    }
    if (gate.flag) lines.push('Note: challenge shape was not verified — record flagged for the professor.');
    showResult(any ? 'ok' : 'err', lines.join('<br>'));
    renderAll();
  }

  async function checkInVerify(gray) {
    const session = currentSession();
    if (!session || session.closed) { showResult('err', 'No open session. Ask the professor to start one.'); return; }
    const pid = $('verifyPerson').value;
    const pin = $('verifyPin').value.trim();
    const person = personById(pid);
    if (!person || !person.template) { showResult('err', 'Choose an enrolled name first.'); return; }
    const pinOk = person.pinHash && (await sha256Hex(person.pinSalt + ':' + pin)) === person.pinHash;
    if (!pinOk) { showResult('err', 'Wrong PIN.'); return; }
    const res = CV.analyzePhoto(gray);
    if (!res.signatures.length) { showResult('err', 'No signature detected in the photo.'); return; }
    const gate = shapeGate(session, res);
    if (!gate.ok) {
      showResult('err', `Challenge shape missing or wrong. This session requires a <b>${session.shape}</b> ${SHAPE_ICON[session.shape]}. Detected: ${res.shape}.`);
      return;
    }
    if (replayCheck(session, res.photoHash)) { showResult('err', 'This exact photo was already used in this session. Take a fresh photo.'); return; }
    let bestScore = 0, bestSig = null;
    for (const sig of res.signatures) {
      const sc = CV.matchScore(sig, person.template);
      if (sc > bestScore) { bestScore = sc; bestSig = sig; }
    }
    if (bestSig) drawPreview(bestSig.grid);
    if (bestScore >= REVIEW) {
      const outcome = recordAttendance(session, person, bestScore, res.photoHash);
      if (outcome === 'already') showResult('info', `<b>${personLabel(person)}</b> — already recorded in this session.`);
      else showResult('ok', `Attendance recorded — <b>${personLabel(person)}</b> (match ${(bestScore * 100).toFixed(0)}%${bestScore < ACCEPT ? ', flagged for professor review' : ''}).`);
    } else {
      showResult('err', `Signature does not match the enrolled one for <b>${personLabel(person)}</b> (match ${(bestScore * 100).toFixed(0)}%). Sign the same way you enrolled.`);
    }
    renderAll();
  }

  async function handlePhoto(gray) {
    const mode = document.querySelector('input[name="attMode"]:checked').value;
    if (mode === 'enroll') {
      if (!enrollState) { showResult('err', 'Press “Start enrollment” first.'); return; }
      await enrollPhoto(gray);
    } else if (mode === 'verify') {
      await checkInVerify(gray);
    } else {
      await checkInAuto(gray);
    }
  }

  // ---- Professor panel -----------------------------------------------------
  async function profLogin() {
    const pw = $('profPw').value;
    if (!DB.prof) {
      if (pw.length < 6) { showResult('err', 'Choose a professor password of at least 6 characters.'); return; }
      const salt = randomSalt();
      DB.prof = { salt, hash: await sha256Hex(salt + ':' + pw) };
      save();
      profUnlocked = true;
      showResult('ok', 'Professor password set. Panel unlocked.');
    } else {
      const ok = (await sha256Hex(DB.prof.salt + ':' + pw)) === DB.prof.hash;
      if (!ok) { showResult('err', 'Wrong professor password.'); return; }
      profUnlocked = true;
      showResult('ok', 'Professor panel unlocked.');
    }
    renderAll();
  }

  function addPerson() {
    const name = $('newName').value.trim();
    const nameFa = $('newNameFa').value.trim();
    const role = $('newRole').value;
    if (!name) return;
    if (DB.people.some(p => p.name.toLowerCase() === name.toLowerCase())) { showResult('err', 'That name is already on the roster.'); return; }
    DB.people.push({ id: uid(), name, nameFa, role, demo: false, pinHash: null, pinSalt: null, template: null });
    $('newName').value = ''; $('newNameFa').value = '';
    save(); renderAll();
  }

  function exportCSV(session) {
    const rows = [['name', 'name_fa', 'role', 'time', 'score', 'capture', 'status']];
    for (const r of recordsFor(session.id)) {
      const p = personById(r.personId);
      rows.push([p ? p.name : '?', p ? (p.nameFa || '') : '', p ? p.role : '?', r.time, r.score, r.mode, r.status]);
    }
    const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    download(new Blob([csv], { type: 'text/csv' }), `attendance-${session.id}.csv`);
  }

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ---- Rendering -----------------------------------------------------------
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  // Bilingual label: English name + Persian name.
  const personLabel = p => escapeHtml(p.name) + (p.nameFa ? ` (<span dir="rtl" lang="fa">${escapeHtml(p.nameFa)}</span>)` : '');
  const personLabelText = p => p.name + (p.nameFa ? ` (${p.nameFa})` : '');

  function renderSessionBar() {
    const s = currentSession();
    const el = $('sessionBar');
    if (!s) { el.innerHTML = 'No session yet — the professor starts one in the panel below.'; return; }
    const present = recordsFor(s.id).length;
    el.innerHTML = `Session <b>${escapeHtml(s.label)}</b> ${s.closed ? '(closed)' : ''} · Challenge shape: <b>${s.shape}</b> ${SHAPE_ICON[s.shape]} — draw it in the top-right corner of your paper · Present: <b>${present}</b> / ${DB.people.length}`;
  }

  function renderPersonSelects() {
    const opts = DB.people.map(p => `<option value="${p.id}">${escapeHtml(personLabelText(p))} (${p.role})${p.template ? '' : ' — not enrolled'}</option>`).join('');
    $('enrollPerson').innerHTML = opts;
    $('verifyPerson').innerHTML = opts;
  }

  function renderRoster() {
    const tb = $('rosterBody');
    tb.innerHTML = DB.people.map(p => `<tr>
      <td>${personLabel(p)}${p.demo ? ' <span class="tag">demo</span>' : ''}</td>
      <td>${p.role}</td>
      <td>${p.template ? 'enrolled' : '—'}</td>
      <td>
        <button class="mini" data-act="reset" data-id="${p.id}">Reset enrollment</button>
        <button class="mini danger" data-act="remove" data-id="${p.id}">Remove</button>
      </td></tr>`).join('');
  }

  function renderAttendance() {
    const sel = $('sessionSelect');
    sel.innerHTML = DB.sessions.map(s => `<option value="${s.id}" ${s.id === DB.currentSessionId ? 'selected' : ''}>${escapeHtml(s.label)} — ${s.shape}${s.closed ? ' (closed)' : ''}</option>`).join('');
    const sid = sel.value || DB.currentSessionId;
    const recs = recordsFor(sid);
    const presentIds = new Set(recs.map(r => r.personId));
    $('attBody').innerHTML = DB.people.map(p => {
      const r = recs.find(x => x.personId === p.id);
      return `<tr>
        <td>${personLabel(p)}</td><td>${p.role}</td>
        <td>${r ? 'present' : 'absent'}</td>
        <td>${r ? new Date(r.time).toLocaleTimeString('en-GB') : '—'}</td>
        <td>${r ? (r.score * 100).toFixed(0) + '%' : '—'}</td>
        <td>${r ? r.mode : '—'}</td>
        <td>${r ? r.status : '—'}</td></tr>`;
    }).join('');
    $('attSummary').textContent = `${presentIds.size} present / ${DB.people.length} on roster`;
  }

  function renderAll() {
    renderSessionBar();
    renderPersonSelects();
    $('profLocked').style.display = profUnlocked ? 'none' : 'block';
    $('profPanel').style.display = profUnlocked ? 'block' : 'none';
    if (profUnlocked) { renderRoster(); renderAttendance(); $('requireShape').checked = !!DB.requireShape; }
  }

  // ---- Wiring --------------------------------------------------------------
  document.addEventListener('DOMContentLoaded', () => {
    renderAll();
    $('camBtn').addEventListener('click', startCamera);
    $('snapBtn').addEventListener('click', async () => { const g = snapshotPhoto(); stopCamera(); await handlePhoto(g); });
    $('fileInput').addEventListener('change', async e => {
      const f = e.target.files[0];
      if (!f) return;
      captureMode = 'upload';
      const g = await loadPhotoFile(f);
      e.target.value = '';
      await handlePhoto(g);
    });
    $('enrollStart').addEventListener('click', beginEnroll);
    $('profLoginBtn').addEventListener('click', profLogin);
    $('addPersonBtn').addEventListener('click', addPerson);
    $('newSessionBtn').addEventListener('click', () => { newSession(); renderAll(); showResult('ok', 'New session started with a fresh challenge shape.'); });
    $('closeSessionBtn').addEventListener('click', () => {
      const s = currentSession(); if (s) { s.closed = true; save(); renderAll(); }
    });
    $('requireShape').addEventListener('change', e => { DB.requireShape = e.target.checked; save(); });
    $('sessionSelect').addEventListener('change', renderAttendance);
    $('exportCsvBtn').addEventListener('click', () => {
      const s = DB.sessions.find(x => x.id === $('sessionSelect').value) || currentSession();
      if (s) exportCSV(s);
    });
    $('exportJsonBtn').addEventListener('click', () => download(new Blob([JSON.stringify(DB, null, 2)], { type: 'application/json' }), 'shayegan-attendance-data.json'));
    $('importJsonInput').addEventListener('change', async e => {
      const f = e.target.files[0]; if (!f) return;
      try {
        const parsed = JSON.parse(await f.text());
        if (!parsed.people || !parsed.sessions) throw new Error('bad file');
        DB = parsed; save(); renderAll();
        showResult('ok', 'Data imported.');
      } catch (err) { showResult('err', 'Import failed: not a valid attendance data file.'); }
      e.target.value = '';
    });
    $('wipeBtn').addEventListener('click', () => {
      if (confirm('Delete ALL attendance data on this device (roster, templates, records)?')) {
        DB = defaultData(); save(); profUnlocked = false; renderAll();
        showResult('info', 'All local attendance data deleted.');
      }
    });
    $('rosterBody').addEventListener('click', e => {
      const btn = e.target.closest('button'); if (!btn) return;
      const p = personById(btn.dataset.id); if (!p) return;
      if (btn.dataset.act === 'remove') {
        if (confirm(`Remove ${p.name} from the roster?`)) { DB.people = DB.people.filter(x => x.id !== p.id); save(); renderAll(); }
      } else if (btn.dataset.act === 'reset') {
        p.template = null; p.pinHash = null; p.pinSalt = null; save(); renderAll();
        showResult('info', `Enrollment reset for ${escapeHtml(p.name)}. They can enroll again.`);
      }
    });
    document.querySelectorAll('input[name="attMode"]').forEach(r => r.addEventListener('change', () => {
      const mode = document.querySelector('input[name="attMode"]:checked').value;
      $('enrollBox').style.display = mode === 'enroll' ? 'block' : 'none';
      $('verifyBox').style.display = mode === 'verify' ? 'block' : 'none';
    }));
  });
}

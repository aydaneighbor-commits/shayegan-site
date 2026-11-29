// SHAYEGAN ENGAGEMENT — classroom state analysis with on-device computer vision.
// Input: a set of photos or a video from one class session.
// Output: per-student (per seat-track) state trend over time — attentive, happy,
// tired, distracted/away, uncertain — estimated from classic CV cues only:
// skin-segmentation face detection, eye openness, mouth curvature, head tilt.
// Privacy: everything runs in this browser. Photos/video are processed in memory
// and discarded; no image, no face template and no identity is stored. Students
// are tracked anonymously by seat position across frames — this is NOT face
// recognition. Stored output is only state labels with timestamps.

'use strict';

// ============================= CORE CV (pure, testable) =============================
// Frames are { w, h, data: Uint8ClampedArray } in RGBA order (canvas ImageData-like).

function downscaleRGBA(frame, maxW) {
  // Accept both {w,h,data} and canvas ImageData {width,height,data}.
  const fw = frame.w ?? frame.width, fh = frame.h ?? frame.height;
  const src = { w: fw, h: fh, data: frame.data };
  if (src.w <= maxW) return src;
  const scale = maxW / src.w;
  const w2 = Math.round(src.w * scale), h2 = Math.round(src.h * scale);
  const out = new Uint8ClampedArray(w2 * h2 * 4);
  for (let y = 0; y < h2; y++) {
    const sy = Math.min(src.h - 1, (y / scale) | 0);
    for (let x = 0; x < w2; x++) {
      const sx = Math.min(src.w - 1, (x / scale) | 0);
      const si = (sy * src.w + sx) * 4, di = (y * w2 + x) * 4;
      out[di] = src.data[si]; out[di + 1] = src.data[si + 1];
      out[di + 2] = src.data[si + 2]; out[di + 3] = 255;
    }
  }
  return { w: w2, h: h2, data: out };
}

function toGray(frame) {
  const { w, h, data } = frame;
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    gray[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) | 0;
  }
  return { w, h, gray };
}

// Skin segmentation in YCbCr (Chai & Ngan ranges) with an RGB sanity rule.
function skinMask(frame) {
  const { w, h, data } = frame;
  const mask = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const r = data[p], g = data[p + 1], b = data[p + 2];
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    const skinYCbCr = cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173;
    const skinRGB = r > 60 && g > 40 && b > 20 && r > g && r > b && (r - b) > 15 && y > 40;
    mask[i] = (skinYCbCr && skinRGB) ? 1 : 0;
  }
  return { w, h, bin: mask };
}

function dilate(bin, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!bin[y * w + x]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx >= 0 && ny >= 0 && nx < w && ny < h) out[ny * w + nx] = 1;
    }
  }
  return out;
}
function erode(bin, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let all = 1;
    for (let dy = -1; dy <= 1 && all; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h || !bin[ny * w + nx]) { all = 0; break; }
    }
    out[y * w + x] = all;
  }
  return out;
}

function connectedComponents(bin, w, h) {
  const label = new Int32Array(w * h).fill(-1);
  const comps = [];
  const stack = [];
  for (let start = 0; start < w * h; start++) {
    if (bin[start] !== 1 || label[start] !== -1) continue;
    const id = comps.length;
    const pixels = [];
    let minX = w, minY = h, maxX = 0, maxY = 0, sx = 0, sy = 0;
    stack.length = 0; stack.push(start); label[start] = id;
    while (stack.length) {
      const p = stack.pop();
      pixels.push(p);
      const x = p % w, y = (p / w) | 0;
      sx += x; sy += y;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const np = ny * w + nx;
        if (bin[np] === 1 && label[np] === -1) { label[np] = id; stack.push(np); }
      }
    }
    comps.push({ pixels, minX, minY, maxX, maxY, area: pixels.length, cx: sx / pixels.length, cy: sy / pixels.length });
  }
  return comps;
}

// Face candidates from the skin mask: plausible size/aspect/extent, NMS by area.
function detectFaces(frame) {
  const img = downscaleRGBA(frame, 900);
  const sm = skinMask(img);
  let bin = erode(dilate(sm.bin, sm.w, sm.h), sm.w, sm.h); // closing: fill eye/mouth holes
  const comps = connectedComponents(bin, sm.w, sm.h);
  const imgArea = sm.w * sm.h;
  const cands = comps.filter(c => {
    const bw = c.maxX - c.minX + 1, bh = c.maxY - c.minY + 1;
    const aspect = bw / bh;
    const extent = c.area / (bw * bh);
    return c.area > imgArea * 0.002 && c.area < imgArea * 0.3 &&
           aspect >= 0.55 && aspect <= 1.5 && extent > 0.45 && bw >= 24 && bh >= 24;
  }).sort((a, b) => b.area - a.area);
  const faces = [];
  for (const c of cands) {
    const overlap = faces.some(f => {
      const ix = Math.max(0, Math.min(c.maxX, f.maxX) - Math.max(c.minX, f.minX));
      const iy = Math.max(0, Math.min(c.maxY, f.maxY) - Math.max(c.minY, f.minY));
      return (ix * iy) > 0.4 * Math.min(c.area, f.area);
    });
    if (!overlap) faces.push(c);
  }
  const gray = toGray(img);
  return faces.map(f => analyzeFace(gray, f));
}

function otsuInRegion(gray, w, x0, y0, x1, y1) {
  const hist = new Array(256).fill(0);
  let total = 0, sum = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const v = gray[y * w + x]; hist[v]++; total++; sum += v;
  }
  let sumB = 0, wB = 0, maxVar = -1, t = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) { maxVar = between; t = i; }
  }
  return t;
}

// Dark blobs inside a face-relative band. Returns components in image coords.
function darkBlobs(gray, w, h, x0, y0, x1, y1) {
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(w - 1, x1); y1 = Math.min(h - 1, y1);
  if (x1 <= x0 || y1 <= y0) return [];
  const t = otsuInRegion(gray, w, x0, y0, x1, y1);
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  const bin = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    bin[y * bw + x] = gray[(y0 + y) * w + (x0 + x)] <= t ? 1 : 0;
  }
  return connectedComponents(bin, bw, bh).map(c => ({
    ...c, minX: c.minX + x0, maxX: c.maxX + x0, minY: c.minY + y0, maxY: c.maxY + y0,
    cx: c.cx + x0, cy: c.cy + y0, bandW: bw, bandX0: x0, bandY0: y0
  }));
}

// Per-face features: eye openness, mouth curvature, head tilt, frontality.
function analyzeFace(grayImg, face) {
  const { w, h, gray } = grayImg;
  const fw = face.maxX - face.minX + 1, fh = face.maxY - face.minY + 1;
  const faceArea = fw * fh;

  // Eyes: dark blobs in the eye band.
  const eyeBlobs = darkBlobs(gray, w, h,
    face.minX + Math.round(fw * 0.1), face.minY + Math.round(fh * 0.24),
    face.minX + Math.round(fw * 0.9), face.minY + Math.round(fh * 0.52))
    .filter(c => c.area > faceArea * 0.002 && c.area < faceArea * 0.09)
    .sort((a, b) => b.area - a.area);
  // Keep up to 2 eye blobs that are horizontally separated.
  const eyes = [];
  for (const b of eyeBlobs) {
    if (eyes.length >= 2) break;
    if (eyes.every(e => Math.abs(e.cx - b.cx) > fw * 0.18)) eyes.push(b);
  }
  eyes.sort((a, b) => a.cx - b.cx);
  let openness = 0, tiltDeg = 0;
  if (eyes.length) {
    const hRatio = eyes.reduce((s, e) => s + (e.maxY - e.minY + 1) / fh, 0) / eyes.length;
    openness = Math.max(0, Math.min(1, (hRatio - 0.018) / 0.055));
  }
  if (eyes.length === 2) {
    tiltDeg = Math.atan2(eyes[1].cy - eyes[0].cy, eyes[1].cx - eyes[0].cx) * 180 / Math.PI;
  }

  // Mouth: largest dark blob in the mouth band; curvature from its shape.
  const mouthBlobs = darkBlobs(gray, w, h,
    face.minX + Math.round(fw * 0.18), face.minY + Math.round(fh * 0.6),
    face.minX + Math.round(fw * 0.82), face.minY + Math.round(fh * 0.9))
    .filter(c => c.area > faceArea * 0.002 && c.area < faceArea * 0.12)
    .sort((a, b) => b.area - a.area);
  let smile = 0, mouthFound = false;
  if (mouthBlobs.length) {
    mouthFound = true;
    const m = mouthBlobs[0];
    const mw = m.maxX - m.minX + 1;
    // Curvature from the blob's own pixels: topmost pixel per column.
    const colTop = new Map();
    for (const p of m.pixels) {
      const x = m.bandX0 + (p % m.bandW), y = m.bandY0 + Math.floor(p / m.bandW);
      if (!colTop.has(x) || y < colTop.get(x)) colTop.set(x, y);
    }
    const cols = [...colTop.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
    if (cols.length >= 5) {
      const k = Math.max(1, Math.floor(cols.length * 0.22));
      const leftY = cols.slice(0, k).reduce((a, b) => a + b, 0) / k;
      const rightY = cols.slice(-k).reduce((a, b) => a + b, 0) / k;
      const mid = cols.slice(Math.floor(cols.length / 2) - k, Math.floor(cols.length / 2) + k);
      const midY = mid.reduce((a, b) => a + b, 0) / mid.length;
      // Smile: corners higher (smaller y) than center.
      smile = Math.max(-1, Math.min(1, ((midY - (leftY + rightY) / 2) / fh) * 9));
      // Wide mouth supports smile.
      if (mw / fw > 0.42 && smile > 0) smile = Math.min(1, smile * 1.25);
    }
  }

  const frontal = eyes.length === 2 ? 1 : (eyes.length === 1 ? 0.45 : 0.1);
  return {
    minX: face.minX, minY: face.minY, maxX: face.maxX, maxY: face.maxY,
    cx: face.cx, cy: face.cy, w: fw, h: fh,
    eyeCount: eyes.length, openness: +openness.toFixed(3),
    smile: +smile.toFixed(3), mouthFound,
    tiltDeg: +tiltDeg.toFixed(1), frontal
  };
}

// State from features. States: attentive | happy | tired | distracted | uncertain
function classifyState(f) {
  if (f.frontal < 0.4) return { state: 'distracted', confidence: 0.55 };
  if (f.openness < 0.32) return { state: 'tired', confidence: 0.5 + (0.32 - f.openness) };
  if (f.smile > 0.24) return { state: 'happy', confidence: 0.45 + f.smile * 0.4 };
  if (Math.abs(f.tiltDeg) > 20) return { state: 'distracted', confidence: 0.5 };
  if (f.openness > 0.55) return { state: 'attentive', confidence: 0.45 + f.openness * 0.35 };
  return { state: 'uncertain', confidence: 0.4 };
}

// Anonymous seat tracker: matches faces across frames by position (no identity).
function createTracker() {
  let nextId = 1;
  const tracks = [];
  return {
    update(faces, t) {
      const used = new Set();
      // Greedy nearest-centroid matching.
      const pairs = [];
      tracks.forEach((tr, ti) => {
        faces.forEach((f, fi) => {
          const d = Math.hypot(tr.cx - f.cx, tr.cy - f.cy);
          const gate = Math.max(tr.w, f.w) * 0.9;
          if (d < gate) pairs.push({ ti, fi, d });
        });
      });
      pairs.sort((a, b) => a.d - b.d);
      const matchedTracks = new Set();
      for (const p of pairs) {
        if (matchedTracks.has(p.ti) || used.has(p.fi)) continue;
        matchedTracks.add(p.ti); used.add(p.fi);
        const tr = tracks[p.ti], f = faces[p.fi];
        tr.cx = f.cx; tr.cy = f.cy; tr.w = f.w; tr.h = f.h; tr.missed = 0;
        const { state, confidence } = classifyState(f);
        tr.history.push({ t, present: true, state, confidence: +confidence.toFixed(2), openness: f.openness, smile: f.smile });
      }
      tracks.forEach((tr, ti) => {
        if (!matchedTracks.has(ti)) {
          tr.missed++;
          tr.history.push({ t, present: false, state: 'distracted', confidence: 0.5, openness: 0, smile: 0 });
        }
      });
      faces.forEach((f, fi) => {
        if (used.has(fi)) return;
        const { state, confidence } = classifyState(f);
        tracks.push({
          id: nextId++, cx: f.cx, cy: f.cy, w: f.w, h: f.h, missed: 0,
          history: [{ t, present: true, state, confidence: +confidence.toFixed(2), openness: f.openness, smile: f.smile }]
        });
      });
      return tracks;
    },
    getTracks() { return tracks; }
  };
}

// Per-track summary: share of frames per state + attention score.
function summarizeTrack(track) {
  const counts = { attentive: 0, happy: 0, tired: 0, distracted: 0, uncertain: 0 };
  for (const hst of track.history) counts[hst.state] = (counts[hst.state] || 0) + 1;
  const total = Math.max(1, track.history.length);
  const shares = {};
  for (const k of Object.keys(counts)) shares[k] = +(counts[k] / total).toFixed(3);
  const attention = +((counts.attentive + counts.happy) / total).toFixed(3);
  const dominant = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  return { id: track.id, frames: total, shares, attention, dominant };
}

const ENG = { downscaleRGBA, toGray, skinMask, detectFaces, analyzeFace, classifyState, createTracker, summarizeTrack };
if (typeof module !== 'undefined' && module.exports) module.exports = ENG;

// ============================= APP (browser only) =============================
if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  const STATE_COLORS = { attentive: '#00e5ff', happy: '#ffd319', tired: '#ff2e88', distracted: '#8b3dff', uncertain: '#9a93ad' };
  const STATE_LABEL = { attentive: 'Attentive', happy: 'Happy / engaged', tired: 'Tired / sleepy', distracted: 'Distracted / away', uncertain: 'Uncertain' };
  // Roster names (for optional seat labeling only — labeling is manual, never automatic).
  const ROSTER = ["Fatemeh Ashtarian","Ilya Afzali","Mohammad Mahdi Eqlimi","Parham Amiri","Mahdis Amiri","Kian Amini","Ali Olya","Mohammad Mahdi Baqeri","Hossein Balazadeh Qazijahani","Bahareh Bakhtiari","Amir Mohammad Barari","Pedram Barakat Mal Amir","Reyhaneh Barhakht","Shayan Bashartloo","Alireza Bahramvand","Meraj Pourhosseini","Mohammad Reza Pirhadi","Sina Piroozmandan","Mohammad Taqi Zadeh Beyrami","Teta Sabeti","Narges Jafari","Mohammad Amin Jangi","Ghazal Haji Ahmadi Barforoush","Shayan Khademi","Parsa Khodayari","Paria Khalili","Arman Khorshidi","Ahmad Reza Dehqan","Amir Ali Dehqani","Maryam Zolqadr","Bardiya Raeisian","Fatemeh Raeisi Hasani","Zahra Rajabi","Mohammad Hossein Rostami","Ali Rezaei","Ali Rouhi","Mostafa Zarei","Mohammad Zangeneh","Parsa Saeednia","Farid Soltani","Mohammad Souri","Mozhan Seyed Ali Lavasani","Mehdi Seifi Pour","Fatemeh Shaeri","Seyed Mohammad Javad Sharifi","Helia Sadeqi","Bardiya Safari","Amir Hossein Safari","Shahla Zia","Teta Talebi","Arash Taheri Fard","Amir Hossein Aref","Mohammad Sadra Abbasi","Paniz Alam ol-Hoda","Reyhaneh Ali Mohammadi","Bahareh Einollahi","Kian Fotovat","Alireza Farahi Qahi","Arian Feiz Abadi","Mohammad Hossein Kordbacheh Mafi","Zanko Karimi","Parsa Kafshdouzi Boukani","Mohaddeseh Mojahed","Parisa Mohammadi","Ali Mohammadi","Seyed Hamid Mahmoudi","Najmeh Madadi","Mohammad Moshiri Belasour","Shayan Maleki","Mohammad Sadeq Mahdavi Pour","Ali Mahdian","Seyed Mani Mirshabani","Seyed Alireza Mirshafiei","Hooman Mirnouri","Atousa Naeij Nouri","Asal Naderi","Zahra Najmi","Samina Nemati","Kasra Nahavandi","Amir Hossein Nourani","Melina Norouztajari","Aydin Niazmand","Mohammad Niazi","Mohammad Vaziri"];

  let lastResult = null; // { tracks, summaries, frameCount, sourceLabel }

  function setStatus(msg) { $('engStatus').textContent = msg; }

  function imageFileToFrame(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        resolve(ctx.getImageData(0, 0, c.width, c.height));
      };
      img.onerror = reject;
      img.src = url;
    });
  }

  async function videoToFrames(file, intervalSec, maxFrames) {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true; video.src = url;
    await new Promise((res, rej) => { video.onloadedmetadata = res; video.onerror = rej; });
    const duration = video.duration || 0;
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    const ctx = c.getContext('2d');
    const frames = [];
    for (let t = 0; t < duration && frames.length < maxFrames; t += intervalSec) {
      video.currentTime = t;
      await new Promise(res => { video.onseeked = res; });
      ctx.drawImage(video, 0, 0);
      frames.push({ t: Math.round(t), img: ctx.getImageData(0, 0, c.width, c.height) });
      setStatus(`Sampling video… frame ${frames.length} at ${Math.round(t)}s`);
    }
    URL.revokeObjectURL(url);
    return frames;
  }

  // Synthetic demo classroom (drawn faces, no real people) so the pipeline can be
  // tried end-to-end without any photos.
  function demoFrames() {
    const W = 900, H = 500;
    const seats = [
      { x: 160, seq: [['open', 'neutral'], ['open', 'neutral'], ['open', 'smile'], ['open', 'neutral'], ['closed', 'neutral'], ['closed', 'neutral']] },
      { x: 450, seq: [['open', 'smile'], ['open', 'neutral'], ['open', 'neutral'], null, ['open', 'neutral'], ['open', 'smile']] },
      { x: 740, seq: [['open', 'neutral'], ['closed', 'neutral'], ['closed', 'neutral'], ['open', 'neutral'], ['open', 'smile'], ['open', 'neutral']] }
    ];
    const frames = [];
    for (let fi = 0; fi < 6; fi++) {
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const x = c.getContext('2d');
      x.fillStyle = '#cfd8e3'; x.fillRect(0, 0, W, H);
      x.fillStyle = '#b7c3d4'; x.fillRect(0, H * 0.78, W, H * 0.22);
      for (const seat of seats) {
        const st = seat.seq[fi];
        if (!st) continue;
        const cx = seat.x + (fi % 2 ? 6 : -4), cy = 250, fw = 140, fh = 180;
        x.fillStyle = '#e8b48f';
        x.beginPath(); x.ellipse(cx, cy, fw / 2, fh / 2, 0, 0, Math.PI * 2); x.fill();
        x.strokeStyle = '#3c281e'; x.lineWidth = 16;
        x.beginPath(); x.ellipse(cx, cy - fh * 0.18, fw * 0.52, fh * 0.34, 0, Math.PI * 1.05, Math.PI * 1.95); x.stroke();
        const eyeY = cy - fh * 0.08, eyeDX = fw * 0.19;
        x.lineWidth = 3; x.strokeStyle = '#3c281e';
        x.beginPath(); x.moveTo(cx - eyeDX - fw * 0.09, eyeY - fh * 0.1); x.lineTo(cx - eyeDX + fw * 0.09, eyeY - fh * 0.1); x.stroke();
        x.beginPath(); x.moveTo(cx + eyeDX - fw * 0.09, eyeY - fh * 0.1); x.lineTo(cx + eyeDX + fw * 0.09, eyeY - fh * 0.1); x.stroke();
        if (st[0] === 'open') {
          x.fillStyle = '#2a1a12';
          x.beginPath(); x.ellipse(cx - eyeDX, eyeY, fw * 0.07, fh * 0.045, 0, 0, Math.PI * 2); x.fill();
          x.beginPath(); x.ellipse(cx + eyeDX, eyeY, fw * 0.07, fh * 0.045, 0, 0, Math.PI * 2); x.fill();
        } else {
          x.lineWidth = 3;
          x.beginPath(); x.moveTo(cx - eyeDX - fw * 0.07, eyeY); x.lineTo(cx - eyeDX + fw * 0.07, eyeY); x.stroke();
          x.beginPath(); x.moveTo(cx + eyeDX - fw * 0.07, eyeY); x.lineTo(cx + eyeDX + fw * 0.07, eyeY); x.stroke();
        }
        const my = cy + fh * 0.3;
        x.strokeStyle = '#7a3b2e'; x.lineWidth = 4;
        if (st[1] === 'smile') { x.beginPath(); x.ellipse(cx, my - fh * 0.09, fw * 0.21, fh * 0.13, 0, Math.PI * 0.12, Math.PI * 0.88); x.stroke(); }
        else { x.beginPath(); x.moveTo(cx - fw * 0.15, my); x.lineTo(cx + fw * 0.15, my); x.stroke(); }
      }
      frames.push({ t: fi * 5, img: x.getImageData(0, 0, W, H) });
    }
    return frames;
  }

  async function runAnalysis(frames, sourceLabel) {
    if (!frames.length) { setStatus('No frames to analyze.'); return; }
    const tracker = ENG.createTracker();
    const perFrameAttention = [];
    frames.forEach((fr, i) => {
      const faces = ENG.detectFaces(fr.img);
      tracker.update(faces, fr.t);
      const att = faces.length
        ? faces.filter(f => ['attentive', 'happy'].includes(ENG.classifyState(f).state)).length / faces.length
        : 0;
      perFrameAttention.push({ t: fr.t, attention: +att.toFixed(3), faces: faces.length });
      setStatus(`Analyzing frame ${i + 1} / ${frames.length}…`);
    });
    const tracks = tracker.getTracks().filter(tr => tr.history.some(h => h.present));
    const summaries = tracks.map(tr => ENG.summarizeTrack(tr));
    lastResult = { tracks, summaries, perFrameAttention, frameCount: frames.length, sourceLabel };
    setStatus(`Done — ${frames.length} frames, ${tracks.length} student track(s) found. Frames were discarded; only state labels are kept.`);
    renderResults();
  }

  function timelineStrip(track) {
    return track.history.map(h =>
      `<span class="seg" title="t=${h.t}s · ${STATE_LABEL[h.state]}${h.present ? '' : ' (not seen)'}" style="background:${STATE_COLORS[h.state]}"></span>`
    ).join('');
  }

  function attentionChart(points) {
    if (points.length < 2) return '';
    const W = 720, H = 140, pad = 26;
    const maxT = Math.max(...points.map(p => p.t), 1);
    const pts = points.map(p => `${(pad + (p.t / maxT) * (W - 2 * pad)).toFixed(1)},${(H - pad - p.attention * (H - 2 * pad)).toFixed(1)}`).join(' ');
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Class attention over time">
      <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="#8b3dff"/>
      <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${H - pad}" stroke="#8b3dff"/>
      <polyline points="${pts}" fill="none" stroke="#00e5ff" stroke-width="2.5"/>
      ${points.map(p => `<circle cx="${(pad + (p.t / maxT) * (W - 2 * pad)).toFixed(1)}" cy="${(H - pad - p.attention * (H - 2 * pad)).toFixed(1)}" r="3" fill="#ff4fd8"/>`).join('')}
      <text x="${pad}" y="14" fill="#b9a8e8" font-size="12">Class attention (attentive + happy share) over time</text>
    </svg>`;
  }

  function renderResults() {
    const box = $('resultsBox');
    if (!lastResult) { box.innerHTML = ''; return; }
    const { tracks, summaries, perFrameAttention } = lastResult;
    const overall = { attentive: 0, happy: 0, tired: 0, distracted: 0, uncertain: 0 };
    let totalH = 0;
    tracks.forEach(tr => tr.history.forEach(h => { overall[h.state]++; totalH++; }));
    const overallBar = Object.keys(overall).map(k => {
      const pct = totalH ? (overall[k] / totalH * 100) : 0;
      return `<span class="dist-seg" style="width:${pct}%;background:${STATE_COLORS[k]}" title="${STATE_LABEL[k]} ${pct.toFixed(0)}%"></span>`;
    }).join('');
    const legend = Object.keys(STATE_COLORS).map(k =>
      `<span class="legend-item"><span class="dot" style="background:${STATE_COLORS[k]}"></span>${STATE_LABEL[k]}</span>`).join('');

    box.innerHTML = `
      <h3>Session summary</h3>
      <div class="dist-bar">${overallBar}</div>
      <div class="legend">${legend}</div>
      ${attentionChart(perFrameAttention)}
      <h3>Per-student trend</h3>
      <p class="step-note">Students are tracked anonymously by seat position — this is not face recognition. Type a name to label a seat if you want (manual labeling only).</p>
      ${tracks.map((tr, i) => {
        const s = summaries[i];
        return `<div class="track-card">
          <div class="track-head">
            <b>Seat ${tr.id}</b>
            <input class="seat-label" data-track="${tr.id}" list="rosterList" placeholder="Label (optional)">
            <span class="att-score">Attention ${(s.attention * 100).toFixed(0)}% · mostly ${STATE_LABEL[s.dominant]}</span>
          </div>
          <div class="timeline">${timelineStrip(tr)}</div>
          <div class="shares">${Object.keys(s.shares).filter(k => s.shares[k] > 0).map(k => `${STATE_LABEL[k]} ${(s.shares[k] * 100).toFixed(0)}%`).join(' · ')}</div>
        </div>`;
      }).join('')}
      <div class="form-row">
        <button id="exportEngJson" class="btn ghost">Export JSON</button>
        <button id="exportEngCsv" class="btn ghost">Export CSV</button>
      </div>`;
    $('exportEngJson').addEventListener('click', exportJSON);
    $('exportEngCsv').addEventListener('click', exportCSV);
  }

  function seatLabels() {
    const map = {};
    document.querySelectorAll('.seat-label').forEach(inp => { if (inp.value.trim()) map[inp.dataset.track] = inp.value.trim(); });
    return map;
  }
  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function exportJSON() {
    if (!lastResult) return;
    const labels = seatLabels();
    const out = {
      source: lastResult.sourceLabel, frames: lastResult.frameCount,
      perFrameAttention: lastResult.perFrameAttention,
      students: lastResult.tracks.map((tr, i) => ({
        seat: tr.id, label: labels[tr.id] || null, summary: lastResult.summaries[i],
        timeline: tr.history
      }))
    };
    download(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }), 'engagement-report.json');
  }
  function exportCSV() {
    if (!lastResult) return;
    const labels = seatLabels();
    const rows = [['seat', 'label', 't_seconds', 'present', 'state', 'confidence', 'eye_openness', 'smile']];
    lastResult.tracks.forEach(tr => tr.history.forEach(h =>
      rows.push([tr.id, labels[tr.id] || '', h.t, h.present ? 1 : 0, h.state, h.confidence, h.openness, h.smile])));
    const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    download(new Blob([csv], { type: 'text/csv' }), 'engagement-report.csv');
  }

  document.addEventListener('DOMContentLoaded', () => {
    const dl = document.createElement('datalist');
    dl.id = 'rosterList';
    dl.innerHTML = ROSTER.map(n => `<option value="${n}">`).join('');
    document.body.appendChild(dl);

    $('photoInput').addEventListener('change', async e => {
      const files = [...e.target.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      if (!files.length) return;
      setStatus(`Loading ${files.length} photo(s)…`);
      const frames = [];
      for (let i = 0; i < files.length; i++) frames.push({ t: i, img: await imageFileToFrame(files[i]) });
      e.target.value = '';
      await runAnalysis(frames, `${files.length} photos`);
    });
    $('videoInput').addEventListener('change', async e => {
      const f = e.target.files[0]; if (!f) return;
      const interval = Math.max(1, parseInt($('frameInterval').value, 10) || 3);
      setStatus('Sampling video frames…');
      const frames = await videoToFrames(f, interval, 40);
      e.target.value = '';
      await runAnalysis(frames, `video ${f.name}`);
    });
    $('demoBtn').addEventListener('click', async () => {
      setStatus('Generating synthetic demo classroom…');
      await runAnalysis(demoFrames(), 'synthetic demo');
    });
  });
}

'use strict';
// how close (px, warped) a blob must come to the cloth edge to count as reaching in from outside;
// wide enough to bridge the strip along the cushions that calibration ignores
const EDGE = 5;
// Camera ball-motion detector.
//
// How it works:
//  1. The user taps the 4 corners of the cloth once (calibration). A homography warps
//     that quad to a flat W x H "top-down" image so balls are roughly the same size
//     everywhere on the table.
//  2. The cloth color is learned at calibration. Every pixel that is NOT cloth is a
//     "thing on the table" (mask).
//  3. Connected blobs in the mask are classified:
//       - ball-sized blob (or a tight cluster of balls, like a rack)  -> balls
//       - big blob that enters from the table edge, or a long thin blob -> person / arm / cue (ignored)
//  4. Motion = the ball mask changing, measured only away from people/arms/cues.
//  5. "Still" = no motion for ~1 s AND no person blocking the cloth.

class BallDetector {
  constructor(video) {
    this.video = video;
    this.W = 400; this.H = 200; this.N = this.W * this.H;
    const N = this.N;
    this.cap = document.createElement('canvas');
    this.cctx = this.cap.getContext('2d', { willReadFrequently: true });
    this.cr = new Float32Array(N); this.cg = new Float32Array(N); this.lum = new Float32Array(N);
    this.R = new Uint8Array(N); this.G = new Uint8Array(N); this.B = new Uint8Array(N);
    this.mask = new Uint8Array(N);
    this.label = new Int32Array(N);
    this.stack = new Int32Array(N);
    this.excl = new Uint8Array(N);
    this.stillness = new Float32Array(N);  // 0..1: how steadily a pixel has been not-cloth (time-based)
    this.ref = new Uint8Array(N).fill(2);   // 0/1 mask value, 2 = unknown
    this.xorPrev = new Uint8Array(N);
    this.xorNow = new Uint8Array(N);
    this.stillMask = null;
    this.cellOf = new Uint16Array(N);
    this.CW = 20; this.CX = this.W / this.CW; this.CY = this.H / this.CW;
    for (let y = 0; y < this.H; y++) for (let x = 0; x < this.W; x++)
      this.cellOf[y * this.W + x] = ((y / this.CW) | 0) * this.CX + ((x / this.CW) | 0);

    this.map = null;
    this.H8 = null;
    this.Hinv = null;
    this.matchMin = 0.7;      // how close a ball's colors must be to a taught ball
    this.waveEnabled = false; // hand-wave extension gesture: off until tuned on real table video
    this.calib = null;
    this.feltTol = 0.06;      // tuning: chroma distance to call a pixel "not cloth"
    this.motionK = 5;         // tuning: 1 (least sensitive) .. 10 (most)
    this.tableFt = 9;
    this.expArea = null;      // learned ball area (px) in warped space
    this.noise = 0;
    this.interval = 80;       // ~12 fps processing
    this.stillMs = 1000;
    this.onEvent = null;
    this.onFrame = null;
    this.running = false;
    this.reset();
  }

  reset() {
    this.phase = 'moving';    // moving | still
    this.lastMotionAt = performance.now();
    this.motionFrames = 0;
    this.lastHitAt = -1e9;
    this.lost = null;
    this.lostSince = 0;
    this.lastRebase = 0;
    this.stillness.fill(0);
    this.avgMask = null;
    this.hasPrevRaw = false;
    this.needsRealign = false;
    this.lastProcAt = 0;
    this.fps = 0;
    this.waveState = null;
    this.waveCooldown = 0;
    this.waveInfo = null;
    this.freshRef = false;
    this.visible = false;
    this.visibleSince = 0;
    this.wasHidden = false;
    this.ref.fill(2);
    this.xorPrev.fill(0);
    this.stillMask = null;
    this.comps = [];
    this.balls = [];
    this.occluders = [];
    this.prevOccRects = [];
    this.count = 0;
    this.motionPix = 0;
  }

  // ---------- geometry ----------
  get nominalDiam() {
    const L = { 7: 78, 8: 88, 9: 100 }[this.tableFt] || 100; // playing-surface length, inches
    return this.W * 2.25 / L;
  }
  get diam() { return this.expArea ? Math.sqrt(this.expArea * 4 / Math.PI) : this.nominalDiam; }
  get ballArea() { return this.expArea || Math.PI / 4 * this.nominalDiam ** 2 * 1.3; }

  static solveHomography(src, dst) {
    // maps dst (u,v) -> src (x,y)
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const { x, y } = src[i], { x: u, y: v } = dst[i];
      A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
      A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
    }
    const n = 8;
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
      const d = A[c][c] || 1e-12;
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = A[r][c] / d;
        if (!f) continue;
        for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
        b[r] -= f * b[c];
      }
    }
    return b.map((v, i) => v / A[i][i]);
  }

  static project(h, u, v) {
    const w = h[6] * u + h[7] * v + 1;
    return { x: (h[0] * u + h[1] * v + h[2]) / w, y: (h[3] * u + h[4] * v + h[5]) / w };
  }

  // Real width/height ratio of a rectangle seen in perspective, from its 4 corners in camera
  // pixels (top-left, top-right, bottom-right, bottom-left as seen) — the "whiteboard"
  // method: recover the focal length from the corners, then measure the two sides in 3-D.
  // Returns (top edge length) / (left edge length). Seen from the end of a pool table the
  // far rail looks long and the long sides look short; this tells which really is which.
  static realAspect(c, vw, vh) {
    const P = p => [p.x - vw / 2, p.y - vh / 2, 1];
    const m1 = P(c[0]), m2 = P(c[1]), m4 = P(c[2]), m3 = P(c[3]);
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const m14 = cross(m1, m4);
    const k2 = dot(m14, m3) / dot(cross(m2, m4), m3);
    const k3 = dot(m14, m2) / dot(cross(m3, m4), m2);
    const n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 * m2[2] - m1[2]];
    const n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 * m3[2] - m1[2]];
    let f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
    const guess = (0.8 * Math.max(vw, vh)) ** 2;          // typical phone main camera
    if (!(f2 > guess * 0.15 && f2 < guess * 8)) f2 = guess;  // nearly straight-on: fall back
    const w = Math.sqrt((n2[0] ** 2 + n2[1] ** 2) / f2 + n2[2] ** 2);
    const h = Math.sqrt((n3[0] ** 2 + n3[1] ** 2) / f2 + n3[2] ** 2);
    return w / h;
  }

  // Find the table cloth in a camera picture by itself: the biggest evenly colored area
  // that doesn't run off the edges of the picture (walls and floors do), bounded by the
  // rails. Returns its 4 corners (0..1 of the picture: top-left, top-right, bottom-right,
  // bottom-left as seen) or null. `passable(r,g,b)` lets a test ignore drawn overlays.
  static findTable(src, passable) {
    const sw = src.videoWidth || src.naturalWidth || src.width, sh = src.videoHeight || src.naturalHeight || src.height;
    if (!sw || !sh) return null;
    // enough detail that a table across the room (and the balls on it) still shows up
    const W = 400, H = Math.max(60, Math.round(400 * sh / sw)), N = W * H;
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const cx = cv.getContext('2d', { willReadFrequently: true });
    cx.drawImage(src, 0, 0, W, H);
    const d = cx.getImageData(0, 0, W, H).data;
    // 3x3 blur so camera grain doesn't break the cloth into pieces
    const R = new Float32Array(N), G = new Float32Array(N), B = new Float32Array(N), pass = new Uint8Array(N);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const s = (yy * W + xx) * 4; r += d[s]; g += d[s + 1]; b += d[s + 2]; n++;
      }
      const i = y * W + x; R[i] = r / n; G[i] = g / n; B[i] = b / n;
      if (passable) { const s = i * 4; pass[i] = passable(d[s], d[s + 1], d[s + 2]) ? 1 : 0; }
    }
    if (passable) {   // grow ignored marks by 2 px: the blur smears their edges
      for (let k = 0; k < 2; k++) {
        const p2 = pass.slice();
        for (let i = 0; i < N; i++) if (pass[i]) { const x = i % W; if (x > 0) p2[i - 1] = 1; if (x < W - 1) p2[i + 1] = 1; if (i >= W) p2[i - W] = 1; if (i < N - W) p2[i + W] = 1; }
        pass.set(p2);
      }
    }
    const label = new Int32Array(N), stack = new Int32Array(N);
    let id = 0;
    const border = 2, cands = [];
    for (let gy = 1; gy < 40; gy++) for (let gx = 1; gx < 30; gx++) {
      const seed = Math.round(H * gy / 40) * W + Math.round(W * gx / 30);
      if (label[seed] || pass[seed]) continue;
      id++;
      const sr = R[seed], sg = G[seed], sb = B[seed];
      let sp = 0, area = 0, edge = 0, lum = 0, bx0 = W, by0 = H, bx1 = 0, by1 = 0; stack[sp++] = seed; label[seed] = id;
      while (sp) {
        const p = stack[--sp], x = p % W, y = (p / W) | 0;
        area++; lum += R[p] + G[p] + B[p];
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
        if (x < border || y < border || x >= W - border || y >= H - border) edge++;
        const nb = [x > 0 ? p - 1 : -1, x < W - 1 ? p + 1 : -1, y > 0 ? p - W : -1, y < H - 1 ? p + W : -1];
        for (const q of nb) {
          if (q < 0 || label[q]) continue;
          // step to a neighbor only if it's close to this pixel AND not far from the seed color
          const ok = pass[q] || ((pass[p] || Math.abs(R[q] - R[p]) + Math.abs(G[q] - G[p]) + Math.abs(B[q] - B[p]) < 16)
            && Math.abs(R[q] - sr) + Math.abs(G[q] - sg) + Math.abs(B[q] - sb) < 75);
          if (ok) { label[q] = id; stack[sp++] = q; }
        }
      }
      lum /= area * 3;
      // Cloth is light (dark wood, shadows and the table's base are not), stays off the
      // picture's edges (walls, floor, ceiling don't), and big enough to matter.
      if (area < N * 0.003 || edge > 6 || lum < 70) continue;
      cands.push({ id, area, lum, rect: [bx0, by0, bx1, by1] });
    }
    if (!cands.length) return null;
    // Balls on it: count small "holes" inside the area (a table has them; a TV, a wall
    // picture or a couch cushion mostly don't).
    const holesIn = c => {
      const [x0r, y0r, x1r, y1r] = c.rect, seen = new Uint8Array(N);
      let holes = 0;
      for (let y = y0r; y <= y1r; y++) {
        let a = -1, b = -1;
        for (let x = x0r; x <= x1r; x++) if (label[y * W + x] === c.id) { if (a < 0) a = x; b = x; }
        if (a < 0) continue;
        for (let x = a + 1; x < b; x++) {
          const i = y * W + x;
          if (label[i] === c.id || seen[i]) continue;
          // flood this hole within the area's rows
          let sp = 0, size = 0, open = false; stack[sp++] = i; seen[i] = 1;
          while (sp) {
            const p = stack[--sp], px = p % W, py = (p / W) | 0; size++;
            if (px <= x0r || px >= x1r || py <= y0r || py >= y1r) open = true;
            for (const q of [p - 1, p + 1, p - W, p + W]) {
              if (q < 0 || q >= N || seen[q] || label[q] === c.id) continue;
              const qx = q % W, qy = (q / W) | 0;
              if (qx < x0r || qx > x1r || qy < y0r || qy > y1r) { open = true; continue; }
              seen[q] = 1; stack[sp++] = q;
            }
          }
          if (!open && size >= 2 && size <= c.area * 0.05) holes++;
        }
      }
      return holes;
    };
    let best = null;
    for (const c of cands) {
      c.holes = holesIn(c);
      const cy = (c.rect[1] + c.rect[3]) / 2 / H;
      c.score = c.area * Math.min(1, (c.lum - 60) / 60)
        * (c.holes >= 2 ? 1 + 0.25 * Math.min(c.holes, 8) : 0.35)   // balls on it
        * (cy < 0.3 ? 0.3 : 1);                                       // ceiling lights, wall art: top of the picture
      if (!best || c.score > best.score) best = c;
    }
    BallDetector.lastFind = cands.map(c => ({ rect: c.rect, area: c.area, lum: Math.round(c.lum), holes: c.holes, score: Math.round(c.score) })).sort((a, b) => b.score - a.score).slice(0, 5);
    // fill each row between its outermost cloth pixels (balls and drawn marks leave holes)
    let tl = null, tr = null, br = null, bl = null;
    for (let y = 0; y < H; y++) {
      let x0 = -1, x1 = -1;
      for (let x = 0; x < W; x++) if (label[y * W + x] === best.id) { if (x0 < 0) x0 = x; x1 = x; }
      if (x0 < 0) continue;
      for (const x of [x0, x1]) {
        if (!tl || x + y < tl.x + tl.y) tl = { x, y };
        if (!br || x + y > br.x + br.y) br = { x, y };
        if (!tr || x - y > tr.x - tr.y) tr = { x, y };
        if (!bl || x - y < bl.x - bl.y) bl = { x, y };
      }
    }
    // pull each corner in a little: the cushion tops are cloth too, the playing surface is inside them
    const c = [tl, tr, br, bl], mx = c.reduce((s, p) => s + p.x, 0) / 4, my = c.reduce((s, p) => s + p.y, 0) / 4;
    return c.map(p => ({ x: (p.x + (mx - p.x) * 0.02 + 0.5) / W, y: (p.y + (my - p.y) * 0.02 + 0.5) / H }));
  }

  // corners: 4 points normalized (0..1) in video space, ordered to match warped TL, TR, BR, BL
  setCalibration(calib) {
    this.calib = calib;
    this.map = null;
    this.expArea = null;
    this.reset();
  }

  // Homographies work in full camera pixels (vw x vh). Only the box around the table
  // is copied out each frame, at full camera detail (capped at 1000 px), so a table
  // that fills only part of a wide camera picture still gets every pixel the camera has.
  ensureCapture() {
    const vw = this.video.videoWidth || this.video.width, vh = this.video.videoHeight || this.video.height;
    if (!vw || !vh || !this.calib) return false;
    if (this.map && this.vw === vw && this.vh === vh) return true;
    this.vw = vw; this.vh = vh;
    const src = this.calib.corners.map(p => ({ x: p.x * vw, y: p.y * vh }));
    const dst = [{ x: 0, y: 0 }, { x: this.W, y: 0 }, { x: this.W, y: this.H }, { x: 0, y: this.H }];
    this.H8 = BallDetector.solveHomography(src, dst);
    this.Hinv = BallDetector.solveHomography(dst, src);   // camera picture -> table
    const m = 0.02 * Math.max(vw, vh);
    const x0 = Math.max(0, Math.floor(Math.min(...src.map(p => p.x)) - m));
    const y0 = Math.max(0, Math.floor(Math.min(...src.map(p => p.y)) - m));
    const x1 = Math.min(vw, Math.ceil(Math.max(...src.map(p => p.x)) + m));
    const y1 = Math.min(vh, Math.ceil(Math.max(...src.map(p => p.y)) + m));
    const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0);
    const k = Math.min(1, 1000 / Math.max(bw, bh));
    this.crop = { x: x0, y: y0, w: bw, h: bh, k };
    const cw = Math.max(1, Math.round(bw * k)), ch = Math.max(1, Math.round(bh * k));
    this.cap.width = cw; this.cap.height = ch;
    this.map = new Int32Array(this.N);
    for (let y = 0; y < this.H; y++) for (let x = 0; x < this.W; x++) {
      const p = BallDetector.project(this.H8, x + 0.5, y + 0.5);
      const sx = Math.min(cw - 1, Math.max(0, Math.round((p.x - x0) * k)));
      const sy = Math.min(ch - 1, Math.max(0, Math.round((p.y - y0) * k)));
      this.map[y * this.W + x] = sy * cw + sx;
    }
    return true;
  }

  grab() {
    if (!this.ensureCapture()) return false;
    const { cap, cctx } = this;
    const c = this.crop;
    cctx.drawImage(this.video, c.x, c.y, c.w, c.h, 0, 0, cap.width, cap.height);
    const data = cctx.getImageData(0, 0, cap.width, cap.height).data;
    const { map, cr, cg, lum, R, G, B, N } = this;
    for (let i = 0; i < N; i++) {
      const s = map[i] << 2;
      const r = data[s], g = data[s + 1], b = data[s + 2];
      R[i] = r; G[i] = g; B[i] = b;
      const sum = r + g + b + 1;
      cr[i] = r / sum; cg[i] = g / sum; lum[i] = sum / 3;
    }
    return true;
  }

  // Learn the cloth color from the current frame (table should be clear of people).
  learnFelt() {
    if (!this.grab()) return null;
    const { cr, cg, lum, N } = this;
    const step = 7;
    const a = [], b = [], l = [];
    for (let i = 0; i < N; i += step) { a.push(cr[i]); b.push(cg[i]); l.push(lum[i]); }
    const med = arr => arr.slice().sort((x, y) => x - y)[arr.length >> 1];
    const fcr = med(a), fcg = med(b), flum = med(l);
    const cells = new Array(this.CX * this.CY).fill(0), cnt = new Array(this.CX * this.CY).fill(0);
    const tol = this.feltTol * 1.3;
    for (let i = 0; i < N; i++) {
      if (Math.abs(cr[i] - fcr) + Math.abs(cg[i] - fcg) < tol) { const c = this.cellOf[i]; cells[c] += lum[i]; cnt[c]++; }
    }
    for (let c = 0; c < cells.length; c++) cells[c] = cnt[c] > 20 ? cells[c] / cnt[c] : flum;
    // How much does THIS cloth vary (lighting, texture, camera noise)? Thresholds come
    // from that instead of fixed numbers, so gray, blue, green or red cloth all work.
    const ratios = [], dists = [];
    for (let i = 0; i < N; i += 2) {
      const dist = Math.abs(cr[i] - fcr) + Math.abs(cg[i] - fcg);
      if (dist < tol) { ratios.push(lum[i] / cells[this.cellOf[i]]); dists.push(dist); }
    }
    ratios.sort((x, y) => x - y); dists.sort((x, y) => x - y);
    const q = (arr, p) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : null;
    const lo = q(ratios, 0.04), hi = q(ratios, 0.96), d96 = q(dists, 0.96);
    const felt = { cr: fcr, cg: fcg, lum: flum, cells, ignore: [],
      lumLo: lo ? Math.min(0.75, lo * 0.8) : 0.42,
      lumHi: hi ? Math.max(1.22, hi * 1.15) : 1.8,
      tol: d96 != null ? Math.min(0.08, Math.max(0.03, d96 * 1.8)) : 0.06 };
    this.calib.felt = felt;
    // anything non-cloth touching the edge right now (pocket mouths, rail corners)
    // is fixed scenery: ignore it from now on (grown by 1 px)
    this.computeMask();
    this.findComponents();
    const { W, H, label } = this;
    // only pocket mouths and thin strips along the cushions — not a ball sitting on the rail
    const pockets = [[0, 0], [W / 2, 0], [W - 1, 0], [0, H - 1], [W / 2, H - 1], [W - 1, H - 1]];
    const isScenery = c => {
      if (!c.edge || c.area >= N * 0.15) return false;
      const w = c.rect[2] - c.rect[0] + 1, h = c.rect[3] - c.rect[1] + 1;
      if (Math.max(w, h) > 40 && Math.min(w, h) <= EDGE + 2) return true;        // strip along a cushion
      if (pockets.some(([px, py]) => Math.hypot(c.cx - px, c.cy - py) < this.inch(6))) return true; // pocket mouth
      return c.area > this.ballArea * 3;   // rail / wood showing inside the marked corners (not a ball on the rail)
    };
    const edgeIds = new Set(this.comps.filter(isScenery).map(c => c.id));
    const ign = new Set();
    for (let i = 0; i < N; i++) if (edgeIds.has(label[i])) {
      const x = i % W, y = (i / W) | 0;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < W && yy < H) ign.add(yy * W + xx);
      }
    }
    felt.ignore = Array.from(ign);
    this.reset();
    this.refGray = this.smallGray();   // reference picture for spotting a nudged phone
    return felt;
  }

  // ---------- phone nudged (someone tapped the screen, bumped the stand) ----------
  // Ignore the camera for a moment, e.g. right after a tap: the shake isn't ball movement.
  quiet(ms) { this.suppressUntil = performance.now() + ms; }

  // Small grayscale copy of the whole camera picture, brightness-normalized.
  smallGray() {
    const vw = this.video.videoWidth || this.video.width, vh = this.video.videoHeight || this.video.height;
    if (!vw || !vh) return null;
    const gw = 160, gh = Math.max(20, Math.round(160 * vh / vw));
    if (!this.gcv) { this.gcv = document.createElement('canvas'); this.gctx = this.gcv.getContext('2d', { willReadFrequently: true }); }
    if (this.gcv.width !== gw || this.gcv.height !== gh) { this.gcv.width = gw; this.gcv.height = gh; }
    this.gctx.drawImage(this.video, 0, 0, gw, gh);
    const d = this.gctx.getImageData(0, 0, gw, gh).data, g = new Float32Array(gw * gh);
    let sum = 0;
    for (let i = 0; i < g.length; i++) { g[i] = d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]; sum += g[i]; }
    const mean = sum / g.length || 1;
    for (let i = 0; i < g.length; i++) g[i] /= mean;
    return { g, gw, gh };
  }

  // How far has the picture slid since the reference? Tries every shift up to 12 px
  // (of 160) each way and keeps the best match, refined to a fraction of a pixel.
  static measureShift(ref, cur) {
    const { gw, gh } = cur, R = 12;
    const sad = (dx, dy) => {
      let s = 0, n = 0;
      for (let y = R; y < gh - R; y += 2) for (let x = R; x < gw - R; x += 2) {
        s += Math.abs(cur.g[(y + dy) * gw + x + dx] - ref.g[y * gw + x]); n++;
      }
      return s / n;
    };
    let best = { dx: 0, dy: 0, s: Infinity };
    const s0 = sad(0, 0);
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      const s = dx || dy ? sad(dx, dy) : s0;
      if (s < best.s) best = { dx, dy, s };
    }
    const sub = (a, b, c) => { const den = a - 2 * b + c; return den > 0 ? (a - c) / (2 * den) : 0; };
    let fx = best.dx, fy = best.dy;
    if (Math.abs(best.dx) < R && Math.abs(best.dy) < R) {
      fx += sub(sad(best.dx - 1, best.dy), best.s, sad(best.dx + 1, best.dy));
      fy += sub(sad(best.dx, best.dy - 1), best.s, sad(best.dx, best.dy + 1));
    }
    return { dx: fx, dy: fy, s: best.s, s0, atEdge: Math.abs(best.dx) === R || Math.abs(best.dy) === R };
  }

  // Compare the live picture with the reference and slide the outline to match.
  // If the view moved too far for that, find the table again from scratch.
  checkNudge() {
    const cur = this.smallGray();
    if (!cur) return;
    if (!this.refGray || this.refGray.gw !== cur.gw || this.refGray.gh !== cur.gh) { if (this.visible && !this.lost) this.refGray = cur; return; }
    const s = BallDetector.measureShift(this.refGray, cur);
    const moved = Math.hypot(s.dx, s.dy);
    if (!s.atEdge && moved < 0.6) {
      // view matches the reference where it is: if we were unsure, it's lined up again
      const okLevel = Math.max(0.03, 2.5 * (this.refNoise || 0.012));
      if (this.needsRealign) {
        if (s.s0 < okLevel) { this.needsRealign = false; this.lost = null; this.lostSince = 0; this.stillMask = null; this.wasHidden = false; }
      } else {
        this.refNoise = this.refNoise ? Math.min(this.refNoise, s.s0) : s.s0;
      }
      return;
    }
    if (!s.atEdge && moved >= 0.6 && s.s < s.s0 * 0.85) {
      const ddx = s.dx / cur.gw, ddy = s.dy / cur.gh;
      this.applyCorners(this.calib.corners.map(p => ({ x: p.x + ddx, y: p.y + ddy })), cur, 'nudged');
    } else if (this.lost === 'moved' || s.atEdge) {
      const found = BallDetector.findTable(this.video);
      // only trust it if it's about the same size as the table we had (not a slice of it)
      const area = q => Math.abs(q.reduce((a, p, i) => { const n = q[(i + 1) % q.length]; return a + p.x * n.y - n.x * p.y; }, 0)) / 2;
      if (found && area(found) > area(this.calib.corners) * 0.6 && area(found) < area(this.calib.corners) * 1.6) {
        const r = this.calib.rot || 0;
        this.applyCorners(found.slice(r).concat(found.slice(0, r)), cur, 'refound');
      }
    }
  }
  applyCorners(corners, cur, how) {
    this.calib.corners = corners;
    this.map = null;
    this.ref.fill(2); this.xorPrev.fill(0); this.avgMask = null; this.stillness.fill(0);
    this.lost = null; this.lostSince = 0;
    this.refGray = cur;
    // the old snapshot of the table was taken through the old outline: comparing against it
    // would look like balls moved. Start fresh — and never touch the shot clock here.
    this.stillMask = null; this.wasHidden = false; this.hasPrevRaw = false;
    this.needsRealign = false;
    this.emit('realigned', { how });
  }

  // ---------- per-frame ----------
  process(now) {
    if (!this.calib || !this.calib.felt) return;
    // right after a tap the phone is still shaking: look again once it settles
    if (now < (this.suppressUntil || 0)) {
      this.ref.fill(2); this.xorPrev.fill(0); this.avgMask = null; this.lostSince = 0; this.hasPrevRaw = false;
      this.nextNudgeCheck = this.suppressUntil;
      return;
    }
    // After the view jumped, watch nothing (the shot clock just keeps counting) until the
    // outline is confirmed back on the table: re-lined up, or the phone put back.
    if (this.needsRealign) {
      this.ref.fill(2); this.xorPrev.fill(0); this.avgMask = null; this.hasPrevRaw = false;
      if (now >= (this.nextNudgeCheck || 0)) { this.nextNudgeCheck = now + 1000; this.checkNudge(); }
      if (this.needsRealign) {
        this.visible = false; this.wasHidden = true;
        if (now - this.realignSince > 3000) this.lost = 'moved';
        if (this.onFrame) this.onFrame();
        return;
      }
    }
    // every few seconds while the table is calm (and right after a tap), make sure the
    // outline still sits on the table
    if (now >= (this.nextNudgeCheck || 0) && (this.phase === 'still' || this.lost === 'moved' || !this.visible)) {
      this.nextNudgeCheck = now + 2500;
      this.checkNudge();
    }
    if (!this.grab()) return;
    const dt = this.lastProcAt ? Math.min(1000, now - this.lastProcAt) : this.interval;
    this.lastProcAt = now;
    this.dt = dt;
    this.fps = this.fps ? this.fps * 0.9 + (1000 / dt) * 0.1 : 1000 / dt;
    // Phone turned (upright <-> sideways) since the table was marked? Then the marked
    // corners point at the wrong part of the picture.
    const aspect = this.vw / this.vh;
    if (this.calib.aspect && Math.abs(aspect - this.calib.aspect) / this.calib.aspect > 0.08) {
      this.setLost('turned');
      return;
    }
    this.computeMask();
    // The whole view jumped since the last frame (phone knocked or bumped)? That is the
    // camera moving, not the balls: never let it touch the shot clock. Let things settle,
    // then re-line up the outline.
    if (!this.prevRaw) this.prevRaw = new Uint8Array(this.N);
    let jump = 0;
    for (let i = 0; i < this.N; i++) if (this.mask[i] !== this.prevRaw[i]) jump++;
    const hadPrev = this.hasPrevRaw;
    this.prevRaw.set(this.mask); this.hasPrevRaw = true;
    if (hadPrev && jump > this.N * 0.08) {
      this.suppressUntil = now + 1500; this.nextNudgeCheck = now + 1500;
      this.ref.fill(2); this.xorPrev.fill(0); this.avgMask = null; this.motionFrames = 0; this.lostSince = 0;
      this.needsRealign = true; this.realignSince = now;
      return;
    }
    // Phone moved or bumped? Then most of the marked area is no longer cloth.
    let notCloth = 0;
    for (let i = 0; i < this.N; i++) notCloth += this.mask[i];
    if (notCloth / this.N > 0.6) {
      if (!this.lostSince) this.lostSince = now;
      if (now - this.lostSince > 1500) { this.setLost('moved'); return; }
    } else { this.lostSince = 0; this.lost = null; }
    this.cleanMask();
    this.findComponents();
    this.classify();
    if (this.waveEnabled) this.updateWave(now);
    this.afterMask(now);
  }

  computeMask() {
    const { N, cr, cg, lum, mask, cellOf } = this;
    const felt = this.calib.felt, cells = felt.cells;
    const tol = (felt.tol || 0.06) * (this.feltTol / 0.06);
    const lumLo = felt.lumLo || 0.42, lumHi = felt.lumHi || 1.8;
    // exposure gain from cloth-colored pixels
    let gn = 0, gd = 0;
    for (let i = 0; i < N; i += 3) {
      if (Math.abs(cr[i] - felt.cr) + Math.abs(cg[i] - felt.cg) < tol) { gn += lum[i]; gd += cells[cellOf[i]]; }
    }
    const gain = gd > 0 ? gn / gd : 1;

    for (let i = 0; i < N; i++) {
      const fl = cells[cellOf[i]] * gain;
      const L = lum[i];
      let m = L < lumLo * fl || L > lumHi * fl;
      if (!m && L > 22) m = Math.abs(cr[i] - felt.cr) + Math.abs(cg[i] - felt.cg) > tol;
      mask[i] = m ? 1 : 0;
    }
    if (felt.ignore) for (const i of felt.ignore) mask[i] = 0;
  }

  // Clean the "not cloth" picture before looking for balls:
  //  1. smooth over a few frames with hysteresis, so a pixel only flips once it has clearly
  //     changed (flickering grain and ball edges stop jumping around; a rolling ball still
  //     flips its pixels within a few frames);
  //  2. remove specks smaller than a ball's core (erode, then grow back).
  // Everything after this (balls, people, motion) works on the cleaned picture.
  cleanMask() {
    const { W, H, N } = this;
    if (!this.avgMask) { this.avgMask = new Float32Array(N); this.stableMask = new Uint8Array(N); this.avgMask.set(this.mask); this.stableMask.set(this.mask); }
    const avg = this.avgMask, stable = this.stableMask, raw = this.mask;
    for (let i = 0; i < N; i++) {
      const a = avg[i] += (raw[i] - avg[i]) * 0.45;
      if (a > 0.7) stable[i] = 1; else if (a < 0.3) stable[i] = 0;
    }
    if (!this.tmpMask) this.tmpMask = new Uint8Array(N);
    const er = this.tmpMask;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      er[i] = stable[i] && (x === 0 || stable[i - 1]) && (x === W - 1 || stable[i + 1])
        && (y === 0 || stable[i - W]) && (y === H - 1 || stable[i + W]) ? 1 : 0;
    }
    const out = this.mask;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      out[i] = er[i] || (x > 0 && er[i - 1]) || (x < W - 1 && er[i + 1]) || (y > 0 && er[i - W]) || (y < H - 1 && er[i + W]) ? 1 : 0;
    }
  }

  afterMask(now) {
    const { W, H, N } = this;
    const mask = this.mask;   // already cleaned
    // exclusion zones: around people/arms/cues now and in the previous frame
    const excl = this.excl;
    excl.fill(0);
    const pad = Math.ceil(this.diam * 1.6);
    // also around things treated as part of the room: their flickering edges aren't ball movement
    const rects = this.occluders.map(o => o.rect).concat(this.comps.filter(c => c.kind === 'scenery').map(c => c.rect));
    for (const r of rects.concat(this.prevOccRects)) {
      const x0 = Math.max(0, r[0] - pad), x1 = Math.min(W - 1, r[2] + pad);
      const y0 = Math.max(0, r[1] - pad), y1 = Math.min(H - 1, r[3] + pad);
      for (let y = y0; y <= y1; y++) excl.fill(1, y * W + x0, y * W + x1 + 1);
    }
    this.prevOccRects = rects;

    // motion: compare mask to reference (unknown pixels are adopted)
    const { ref, xorNow, xorPrev } = this;
    let count = 0;
    for (let i = 0; i < N; i++) {
      if (excl[i]) { ref[i] = 2; xorNow[i] = 0; continue; }
      if (ref[i] === 2) { ref[i] = mask[i]; xorNow[i] = 0; continue; }
      const x = ref[i] !== mask[i] ? 1 : 0;
      xorNow[i] = x;
      // a changed pixel counts only if it was also changed last frame (kills flicker),
      // except right after the reference was reset
      if (x) count++;   // flicker is already smoothed out of the mask (cleanMask)
    }
    this.freshRef = false;
    this.xorPrev.set(xorNow);
    const base = this.diam * (12 - this.motionK) / 3;
    const T = Math.max(4, base);
    // The whole view jumped (phone knocked or bumped): that is the camera moving, not the
    // balls. Never let it touch the shot clock; let things settle, then re-line up.
    if (count > N * 0.08) {
      this.suppressUntil = now + 1500; this.nextNudgeCheck = now + 1500;
      this.ref.fill(2); this.xorPrev.fill(0); this.avgMask = null; this.motionFrames = 0;
      this.motionPix = count; this.motionT = T;
      return;
    }
    const motion = count > T;
    this.motionPix = count; this.motionT = T;

    // visibility
    const occArea = this.occluders.reduce((s, o) => s + o.area, 0);
    this.occFrac = occArea / N;
    const visibleNow = this.occFrac < 0.03;
    if (visibleNow && !this.visible) this.visibleSince = now;
    if (!visibleNow) this.wasHidden = true;
    this.visible = visibleNow;

    if (motion) {
      // two hits within 0.7 s, or one big one = real movement (one small blip alone may be a glitch)
      this.motionFrames = now - this.lastHitAt < 700 ? this.motionFrames + 1 : 1;
      if (count > T * 2.5) this.motionFrames = Math.max(this.motionFrames, 2);
      this.lastHitAt = now;
      for (let i = 0; i < N; i++) ref[i] = excl[i] ? 2 : mask[i];
      this.xorPrev.fill(0);
      this.freshRef = true;
    } else {
      if (now - this.lastHitAt >= 700) this.motionFrames = 0;
      // after 2 s of calm, re-base so tiny leftovers (a ball settling 1 px) don't add up
      if (this.phase === 'still' && now - this.lastRebase > 2000) {
        this.lastRebase = now;
        for (let i = 0; i < N; i++) ref[i] = excl[i] ? 2 : mask[i];
        this.xorPrev.fill(0);
      }
    }

    if (this.motionFrames >= 2) {
      this.lastMotionAt = now;
      if (this.phase !== 'moving') { this.phase = 'moving'; this.emit('motion'); }
    }

    // layout changed while someone was blocking the view (e.g. ball in hand placed)
    if (this.phase === 'still' && this.visible && this.wasHidden && now - this.visibleSince > 300 && this.stillMask) {
      this.wasHidden = false;
      let diff = 0;
      for (let i = 0; i < N; i++) if (mask[i] !== this.stillMask[i]) diff++;
      if (diff > T * 3) {
        this.phase = 'moving'; this.lastMotionAt = now;
        this.ref.fill(2);
        this.emit('motion');
      }
    }

    if (this.phase === 'moving' && this.visible && now - this.lastMotionAt >= this.stillMs && now - this.visibleSince >= 300) {
      this.phase = 'still';
      this.wasHidden = false;
      this.stillMask = mask.slice();
      this.stillCount = this.count;
      this.countChangedAt = 0;
      this.emit('still', this.snapshot());
    } else if (this.phase === 'still' && this.visible) {
      // a ball vanished (or appeared) without enough movement to trip motion:
      // once the new count holds for 1 s, report the table again
      if (this.count !== this.stillCount) {
        if (!this.countChangedAt) this.countChangedAt = now;
        else if (now - this.countChangedAt > 1000) {
          this.stillCount = this.count; this.countChangedAt = 0;
          this.stillMask = mask.slice();
          this.emit('still', this.snapshot());
        }
      } else this.countChangedAt = 0;
    }
    if (this.onFrame) this.onFrame();
  }

  // ---------- hand-wave gesture (shot-clock extension) ----------
  // inches on the table -> warped pixels
  inch(n) { return n * this.W / ({ 7: 78, 8: 88, 9: 100 }[this.tableFt] || 100); }

  // Where is the reaching tip of an arm/hand blob? It enters from one table edge;
  // the tip is its part farthest from that edge.
  armTip(c) {
    const { W, H, label } = this;
    const [x0, y0, x1, y1] = c.rect;
    const sides = [0, 0, 0, 0]; // left, right, top, bottom
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      if (label[y * W + x] !== c.id) continue;
      if (x <= EDGE) sides[0]++; if (x >= W - 1 - EDGE) sides[1]++;
      if (y <= EDGE) sides[2]++; if (y >= H - 1 - EDGE) sides[3]++;
    }
    const side = sides.indexOf(Math.max(...sides));
    if (sides[side] === 0) return null;
    const depthOf = (x, y) => [x, W - 1 - x, y, H - 1 - y][side];
    let maxD = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++)
      if (label[y * W + x] === c.id) maxD = Math.max(maxD, depthOf(x, y));
    // tip = pixels within 3" of the deepest point; measure its position and width across the reach
    const band = this.inch(3);
    let n = 0, sum = 0, lo = 1e9, hi = -1e9;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      if (label[y * W + x] !== c.id || depthOf(x, y) < maxD - band) continue;
      const along = side < 2 ? y : x;   // position along the edge the arm comes from
      n++; sum += along; lo = Math.min(lo, along); hi = Math.max(hi, along);
    }
    return { side, depth: maxD, along: sum / n, width: hi - lo + 1 };
  }

  updateWave(now) {
    let tip = null;
    const arms = this.occluders.filter(o => o.edge).sort((a, b) => b.area - a.area);
    if (arms.length) tip = this.armTip(arms[0]);
    const w = this.waveState;
    // the hand must reach at least 6" over the cloth
    if (!tip || tip.depth < this.inch(6) || now < this.waveCooldown) {
      if (w && now - w.lastAt > 500) this.waveState = null;
      return;
    }
    if (!w || w.side !== tip.side || now - w.lastAt > 500) {
      this.waveState = { side: tip.side, anchor: tip.along, ext: tip.along, dir: 0, swings: [], wide: 0, frames: 0, lastAt: now };
      return;
    }
    w.lastAt = now;
    w.frames++;
    if (tip.width >= this.inch(2.5)) w.wide++;          // a hand, not a thin cue tip
    const amp = this.inch(12);                           // each swing at least ~1 foot
    const a = tip.along;
    if (w.dir === 0) {
      if (Math.abs(a - w.anchor) >= amp) { w.dir = Math.sign(a - w.anchor); w.ext = a; w.swings.push(now); }
    } else if (w.dir > 0) {
      if (a > w.ext) w.ext = a;
      else if (a < w.ext - amp) { w.dir = -1; w.ext = a; w.swings.push(now); }
    } else {
      if (a < w.ext) w.ext = a;
      else if (a > w.ext + amp) { w.dir = 1; w.ext = a; w.swings.push(now); }
    }
    w.swings = w.swings.filter(t => now - t < 2500);
    this.waveInfo = { swings: w.swings.length, wide: w.frames ? w.wide / w.frames : 0 };
    // 3 swings (over, back, over again) in 2.5 s, mostly hand-shaped
    if (w.swings.length >= 3 && w.wide >= w.frames * 0.5) {
      this.waveState = null;
      this.waveCooldown = now + 4000;
      this.emit('wave');
    }
  }

  // Can't see the table where it was marked: report nothing (no clock starts or cancels)
  // until the view is right again.
  setLost(kind) {
    this.lost = kind;
    this.visible = false; this.wasHidden = true;
    this.balls = []; this.occluders = []; this.comps = []; this.count = 0;
    this.ref.fill(2);
    if (this.onFrame) this.onFrame();
  }

  findComponents() {
    const { W, H, N, mask, label, stack } = this;
    label.fill(0);
    const comps = [];
    let id = 0;
    for (let i = 0; i < N; i++) {
      if (!mask[i] || label[i]) continue;
      id++;
      let sp = 0; stack[sp++] = i; label[i] = id;
      let area = 0, sx = 0, sy = 0, x0 = W, y0 = H, x1 = 0, y1 = 0;
      while (sp) {
        const p = stack[--sp];
        const x = p % W, y = (p / W) | 0;
        area++; sx += x; sy += y;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = id; stack[sp++] = p - 1; }
        if (x < W - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = id; stack[sp++] = p + 1; }
        if (y > 0 && mask[p - W] && !label[p - W]) { label[p - W] = id; stack[sp++] = p - W; }
        if (y < H - 1 && mask[p + W] && !label[p + W]) { label[p + W] = id; stack[sp++] = p + W; }
      }
      comps.push({ id, area, cx: sx / area, cy: sy / area, rect: [x0, y0, x1, y1],
        edge: x0 <= EDGE || y0 <= EDGE || x1 >= W - 1 - EDGE || y1 >= H - 1 - EDGE });
    }
    this.comps = comps;
  }

  classify() {
    const nominal = Math.PI / 4 * this.nominalDiam ** 2 * 1.3;
    const A = this.ballArea;
    const d = this.diam;
    const balls = [], occ = [], singles = [];
    for (const c of this.comps) {
      if (c.area < A * 0.28) continue;                     // speck / noise
      const w = c.rect[2] - c.rect[0] + 1, h = c.rect[3] - c.rect[1] + 1;
      const long = Math.max(w, h), fill = c.area / (w * h);
      const isOcc = (c.edge && c.area > A * 2.2)            // person / arm reaching in from the side
        || (long > d * 5 && fill < 0.35)                     // cue stick, bridge
        || c.area > A * 30;                                  // something huge
      if (isOcc && c.edge && this.isStaticBlob(c)) { c.kind = 'scenery'; continue; }   // rail, pocket, chalk: part of the room
      if (isOcc) { c.kind = 'occ'; occ.push(c); continue; }
      c.kind = 'ball';
      c.n = Math.max(1, Math.round(c.area / A - 0.2));   // lean low: a fat single ball is still one
      balls.push(c);
      if (c.area > nominal * 0.4 && c.area < nominal * 2.4 && fill > 0.5) singles.push(c.area);
    }
    // learn the real ball size from isolated balls
    if (singles.length >= 3) {
      singles.sort((a, b) => a - b);
      const med = singles[singles.length >> 1];
      this.expArea = this.expArea ? this.expArea * 0.9 + med * 0.1 : med;
    }
    this.balls = balls;
    this.occluders = occ;
    this.count = balls.reduce((s, b) => s + b.n, 0);
    this.updateStaticAge();
  }

  // A blob reaching in from the edge that hasn't changed for ~10 s is part of the room
  // (a rail or pocket inside the marked corners, a chalk cube), not a person.
  // It stops being ignored the moment those pixels turn back into cloth.
  // Measured in seconds (not frames, so a slow phone isn't slower to learn) and averaged,
  // so edge pixels that flicker on and off don't restart the count. About 6-7 s of
  // sitting still is enough.
  isStaticBlob(c) {
    const { W, label, stillness } = this;
    let n = 0, s = 0;
    for (let y = c.rect[1]; y <= c.rect[3]; y++) for (let x = c.rect[0]; x <= c.rect[2]; x++) {
      const i = y * W + x;
      if (label[i] !== c.id) continue;
      n++; s += stillness[i];
    }
    return n > 0 && s / n > 0.8;
  }
  updateStaticAge() {
    const { N, mask, stillness } = this;
    const a = Math.min(1, (this.dt || this.interval) / 4000);   // ~4 s time constant
    for (let i = 0; i < N; i++) stillness[i] += ((mask[i] ? 1 : 0) - stillness[i]) * a;
  }

  // ---------- taught balls ----------
  // Color signature of one ball blob: share of pixels in 15 bins
  // (white, gray, black, then 12 hue slices for colored pixels).
  signature(c) {
    const { W, label, R, G, B } = this;
    const bins = new Array(15).fill(0);
    let n = 0;
    for (let y = c.rect[1]; y <= c.rect[3]; y++) for (let x = c.rect[0]; x <= c.rect[2]; x++) {
      const i = y * W + x;
      if (label[i] !== c.id) continue;
      n++;
      const r = R[i], g = G[i], b = B[i];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const v = mx / 255, s = mx ? (mx - mn) / mx : 0;
      if (v < 0.2) { bins[2]++; continue; }
      if (s < 0.25) { bins[v > 0.55 ? 0 : 1]++; continue; }
      let hue;
      if (mx === r) hue = 60 * (((g - b) / (mx - mn)) % 6);
      else if (mx === g) hue = 60 * ((b - r) / (mx - mn) + 2);
      else hue = 60 * ((r - g) / (mx - mn) + 4);
      if (hue < 0) hue += 360;
      bins[3 + Math.min(11, Math.floor(hue / 30))]++;
    }
    return n ? bins.map(v => +(v / n).toFixed(3)) : null;
  }

  static similarity(a, b) { let s = 0; for (let k = 0; k < a.length; k++) s += Math.min(a[k], b[k]); return s; }

  // Ball under a tap on the camera picture (nx, ny = 0..1 of the video frame).
  // Returns its color signature, or null if no single ball is there.
  sampleAt(nx, ny) {
    if (!this.grab()) return null;
    this.computeMask(); this.findComponents(); this.classify();
    const p = BallDetector.project(this.Hinv, nx * this.vw, ny * this.vh);
    let best = null, bd = this.diam * 2;
    for (const c of this.balls) {
      const d = Math.hypot(c.cx - p.x, c.cy - p.y);
      if (d < bd) { bd = d; best = c; }
    }
    if (!best || best.n !== 1) return null;
    return this.signature(best);
  }

  // Color class of a single ball: 'cue' | 'nine' | 'eight' | 'ten' | 'one' | null
  classifyBall(c) {
    const taught = this.calib && this.calib.balls;
    const keys = taught ? Object.keys(taught).filter(k => taught[k] && taught[k].length) : [];
    if (keys.length) {
      const sig = this.signature(c);
      if (!sig) return null;
      let bestK = null, bestS = 0;
      for (const k of keys) for (const t of taught[k]) {
        const s = BallDetector.similarity(sig, t);
        if (s > bestS) { bestS = s; bestK = k; }
      }
      if (bestS >= this.matchMin) return bestK;
      // a ball that was never taught can still use the built-in guess
      const guess = this.classifyBuiltIn(c);
      return guess && !keys.includes(guess) ? guess : null;
    }
    return this.classifyBuiltIn(c);
  }

  // Built-in guess for a standard ball set
  classifyBuiltIn(c) {
    const { W, label, R, G, B } = this;
    let n = 0, white = 0, yellow = 0, blue = 0, black = 0;
    for (let y = c.rect[1]; y <= c.rect[3]; y++) for (let x = c.rect[0]; x <= c.rect[2]; x++) {
      const i = y * W + x;
      if (label[i] !== c.id) continue;
      n++;
      const r = R[i], g = G[i], b = B[i];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const v = mx / 255, s = mx ? (mx - mn) / mx : 0;
      let hue = 0;
      if (mx !== mn) {
        if (mx === r) hue = 60 * (((g - b) / (mx - mn)) % 6);
        else if (mx === g) hue = 60 * ((b - r) / (mx - mn) + 2);
        else hue = 60 * ((r - g) / (mx - mn) + 4);
        if (hue < 0) hue += 360;
      }
      if (v > 0.6 && s < 0.25) white++;
      else if (v < 0.22) black++;
      else if (s > 0.35 && hue >= 35 && hue <= 70) yellow++;
      else if (s > 0.35 && hue >= 200 && hue <= 250) blue++;
    }
    if (!n) return null;
    const fw = white / n, fy = yellow / n, fb = blue / n, fk = black / n;
    if (fw > 0.55 && fy < 0.08 && fb < 0.08) return 'cue';
    if (fy > 0.15 && fw > 0.18) return 'nine';
    if (fb > 0.15 && fw > 0.18) return 'ten';
    if (fy > 0.4) return 'one';
    if (fk > 0.3 && fy < 0.1 && fb < 0.1) return 'eight';
    return null;
  }

  snapshot() {
    const balls = this.balls.map(b => ({ x: b.cx, y: b.cy, n: b.n, cls: b.n === 1 ? this.classifyBall(b) : null }));
    const total = balls.reduce((s, b) => s + b.n, 0);
    // fraction of balls packed tightly around the median position (a rack)
    let clustered = 0;
    if (total) {
      const xs = [], ys = [];
      balls.forEach(b => { for (let k = 0; k < b.n; k++) { xs.push(b.x); ys.push(b.y); } });
      xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
      const mx = xs[xs.length >> 1], my = ys[ys.length >> 1];
      const rad = this.diam * 4;
      let inR = 0;
      balls.forEach(b => { if (Math.hypot(b.x - mx, b.y - my) < rad) inR += b.n; });
      clustered = inR / total;
    }
    const diam = this.diam;
    return { count: total, balls, clustered, diam,
      has: cls => balls.some(b => b.cls === cls),
      find: cls => balls.find(b => b.cls === cls),
      // is something that could still be the money ball sitting near (x,y)?
      ballNear: (x, y, cls) => balls.some(b => Math.hypot(b.x - x, b.y - y) < diam * 1.5 && (b.n > 1 || !b.cls || b.cls === cls)) };
  }

  emit(type, snap) { if (this.onEvent) this.onEvent(type, snap); }

  // ---------- loop ----------
  start() {
    if (this.running) return;
    this.running = true;
    this.reset();
    let last = 0;
    const loop = () => {
      if (!this.running) return;
      const now = performance.now();
      if (now - last >= this.interval && this.video.readyState >= 2) {
        last = now;
        try { this.process(now); } catch (e) { console.error(e); }
      }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }
  stop() { this.running = false; cancelAnimationFrame(this.raf); }

  // ---------- drawing ----------
  drawDebug(canvas) {
    const { W, H, N, mask, label, excl, xorNow } = this;
    if (canvas.width !== W) { canvas.width = W; canvas.height = H; }
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(W, H), d = img.data;
    const kind = new Map(this.comps.map(c => [c.id, c.kind]));
    for (let i = 0; i < N; i++) {
      let r = 10, g = 60, b = 40;
      if (mask[i]) {
        const k = kind.get(label[i]);
        if (k === 'ball') { r = g = b = 240; } else if (k === 'occ') { r = 220; g = 50; b = 50; } else if (k === 'scenery') { r = 60; g = 70; b = 110; } else { r = g = b = 90; }
      }
      if (excl[i]) { r = r * 0.6 + 60; b = b * 0.6 + 80; }
      if (xorNow[i]) { r = 255; g = 220; b = 0; }
      const s = i * 4; d[s] = r; d[s + 1] = g; d[s + 2] = b; d[s + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }

  // outline + ball markers on top of the live video
  drawOverlay(canvas) {
    const rect = canvas.getBoundingClientRect();
    const cw = Math.round(rect.width * devicePixelRatio), ch = Math.round(rect.height * devicePixelRatio);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, cw, ch);
    if (!this.calib || !this.H8) return;
    const sx = cw / this.vw, sy = ch / this.vh;
    const P = (u, v) => { const p = BallDetector.project(this.H8, u, v); return [p.x * sx, p.y * sy]; };
    ctx.lineWidth = 2 * devicePixelRatio;
    ctx.strokeStyle = this.lost ? '#ff3b3b' : this.visible ? '#2fd07a' : '#ff7a45';
    ctx.beginPath();
    [[0, 0], [this.W, 0], [this.W, this.H], [0, this.H]].forEach(([u, v], k) => {
      const [x, y] = P(u, v); k ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.closePath(); ctx.stroke();
    for (const b of (this.showMarks ? this.balls : [])) {
      const [x, y] = P(b.cx, b.cy);
      ctx.strokeStyle = this.phase === 'still' ? '#2fd07a' : '#ffd23f';
      ctx.beginPath(); ctx.arc(x, y, 6 * devicePixelRatio * Math.sqrt(b.n), 0, 7); ctx.stroke();
    }
    ctx.fillStyle = 'rgba(255,60,60,0.35)';
    for (const o of this.occluders) {
      const [x0, y0] = P(o.rect[0], o.rect[1]), [x1, y1] = P(o.rect[2], o.rect[3]);
      ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    }
  }
}

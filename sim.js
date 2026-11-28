'use strict';
// Test-only table simulator. Loaded only with ?sim in the URL.
// Replaces the camera with a canvas showing a fake table in perspective.
window.SIM = (() => {
  const cv = document.createElement('canvas');
  cv.width = 640; cv.height = 360;
  const ctx = cv.getContext('2d');
  const R = 1.125; // ball radius, table units (table is 100 x 50)
  let balls = [];   // {num, u, v, tu, tv, t0, dur, fromU, fromV, gone}
  let cloth = ['#16704a', '#1c8a58'];
  let shift = [0, 0];
  let pal = null;   // optional custom ball colors {num: color}, 0 = cue
  let actor = null;   // { mode: 'wave' | 'stroke' | 'railstroke' | 'walk', t0 }
  const seg = (u1, v1, u2, v2, widthUnits, color) => {
    const [x1, y1, s1] = proj(u1, v1), [x2, y2, s2] = proj(u2, v2);
    ctx.strokeStyle = color; ctx.lineCap = 'round'; ctx.lineWidth = widthUnits * (s1 + s2) / 2;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  };
  const blob = (u, v, rUnits, color) => { const [x, y, s] = proj(u, v); ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, rUnits * s, 0, 7); ctx.fill(); };
  const SKIN = '#c8957a', SLEEVE = '#2b2b33', CUE = '#d9c08a';
  function drawActor(now) {
    if (!actor) return;
    const t = (now - actor.t0) / 1000;
    if (actor.mode === 'wave') {             // hand ~20" over the cloth, swinging +-14"
      const hu = 50 + 14 * Math.sin(2 * Math.PI * t / 0.9), hv = 30;
      seg(50, 62, hu, hv + 3, 4, SLEEVE);
      blob(hu, hv, 3, SKIN);
    } else if (actor.mode === 'stroke') {    // practice strokes: cue tip moves +-4" along the cue
      const k = 4 * Math.sin(2 * Math.PI * t / 0.8);
      const du = 0.6, dv = -0.8;              // cue direction (unit)
      seg(40, 62, 52, 36, 4, SLEEVE); blob(52, 36, 3, SKIN);          // bridge arm + hand (still)
      seg(30 + du * k, 62 + dv * k, 58 + du * k, 24 + dv * k, 0.9, CUE);
    } else if (actor.mode === 'railstroke') { // shooting along the near rail: strokes run side to side
      const k = 5 * Math.sin(2 * Math.PI * t / 0.8);
      seg(40, 60, 40, 44, 4, SLEEVE); blob(40, 44, 3, SKIN);
      seg(10 + k, 44, 62 + k, 44, 0.9, CUE);
    } else if (actor.mode === 'walk') {      // someone walking along the rail, leaning in a bit
      const u = 5 + 30 * t;
      seg(u, 62, u, 44, 10, SLEEVE);
    }
  }
  let person = 0;   // 0..1 how far a person blob reaches onto the table
  let personTarget = 0;

  const proj = (u, v) => {
    const t = v / 50, y = 60 + 270 * t, xl = 120 - 80 * t, xr = 520 + 80 * t;
    return [xl + (xr - xl) * u / 100, y, (xr - xl) / 100];
  };
  const cornersNorm = () => [[0, 0], [100, 0], [100, 50], [0, 50]].map(([u, v]) => { const [x, y] = proj(u, v); return { x: x / 640, y: y / 360 }; });

  const noise = document.createElement('canvas'); noise.width = 700; noise.height = 400;
  { const n = noise.getContext('2d'); const img = n.createImageData(700, 400);
    for (let i = 0; i < img.data.length; i += 4) { const v = Math.random() * 255; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 14; }
    n.putImageData(img, 0, 0); }

  function moveTo(b, u, v, dur) { b.fromU = b.u; b.fromV = b.v; b.tu = u; b.tv = v; b.t0 = performance.now(); b.dur = dur; }

  function rack(game) {
    balls = [];
    const rows = generateRack(game);
    rows.forEach((row, i) => row.forEach((num, j) => {
      balls.push({ num, u: 75 + i * R * 1.75, v: 25 + (j - (row.length - 1) / 2) * R * 2.02 });
    }));
    balls.push({ num: 0, u: 25, v: 25 });
  }
  function breakShot() {
    const cue = balls.find(b => b.num === 0);
    moveTo(cue, 70, 25, 300);
    setTimeout(() => balls.forEach(b => moveTo(b, 5 + Math.random() * 90, 4 + Math.random() * 42, 1200 + Math.random() * 800)), 300);
  }
  function shoot() {
    const cue = balls.find(b => b.num === 0 && !b.gone);
    moveTo(cue, 5 + Math.random() * 90, 4 + Math.random() * 42, 1200);
  }
  function pocket(num, solo) {
    const b = balls.find(x => x.num === num && !x.gone);
    if (!b) return;
    if (!solo) shoot();
    moveTo(b, b.u < 50 ? 0 : 100, b.v < 25 ? 0 : 50, 900);
    setTimeout(() => { b.gone = true; }, 900);
  }
  function respot(num) {
    const b = balls.find(x => x.num === num);
    if (b) { b.gone = false; b.u = 75; b.v = 25; b.tu = undefined; }
  }

  function draw() {
    const now = performance.now();
    person += (personTarget - person) * 0.15;
    ctx.setTransform(1, 0, 0, 1, shift[0], shift[1]);   // camera nudged = whole picture slides
    ctx.fillStyle = '#3a2a1c'; ctx.fillRect(-60, -60, 760, 480);
    // rails
    const c = [[0, 0], [100, 0], [100, 50], [0, 50]].map(([u, v]) => proj(u, v));
    ctx.fillStyle = '#5a3a20'; ctx.beginPath();
    ctx.moveTo(c[0][0] - 20, c[0][1] - 14); ctx.lineTo(c[1][0] + 20, c[1][1] - 14); ctx.lineTo(c[2][0] + 26, c[2][1] + 20); ctx.lineTo(c[3][0] - 26, c[3][1] + 20); ctx.fill();
    const g = ctx.createLinearGradient(0, 60, 0, 330); g.addColorStop(0, cloth[0]); g.addColorStop(1, cloth[1]);
    ctx.fillStyle = g; ctx.beginPath(); c.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.fill();
    // balls
    for (const b of balls) {
      if (b.gone) continue;
      if (b.tu !== undefined) {
        const k = Math.min(1, (now - b.t0) / b.dur), e = 1 - (1 - k) ** 3;
        b.u = b.fromU + (b.tu - b.fromU) * e; b.v = b.fromV + (b.tv - b.fromV) * e;
        if (k >= 1) b.tu = undefined;
      }
      const [x, y, s] = proj(b.u, b.v), r = R * s;
      if (b.num === 0) { ctx.fillStyle = (pal && pal[0]) || '#f6f4ee'; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill(); continue; }
      const col = (pal && pal[b.num]) || ballColor(b.num);
      if (b.num > 8) {
        ctx.fillStyle = '#f4f1e8'; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
        ctx.save(); ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.clip(); ctx.fillStyle = col; ctx.fillRect(x - r, y - r * 0.5, 2 * r, r); ctx.restore();
      } else { ctx.fillStyle = col; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill(); }
    }
    // person reaching in from the near side
    if (person > 0.02) {
      ctx.fillStyle = '#2b2b33';
      ctx.beginPath(); ctx.ellipse(330, 380, 110, 60 + 150 * person, 0, 0, 7); ctx.fill();
    }
    drawActor(now);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(noise, -Math.random() * 60, -Math.random() * 40);
    if (!manual) requestAnimationFrame(draw);
  }
  let manual = false;
  draw();

  return {
    stream: () => cv.captureStream(30),
    cornersNorm, rack, breakShot, shoot, pocket, respot,
    person: on => { personTarget = on ? 1 : 0; },
    balls: () => balls,
    canvas: cv,
    palette: p => { pal = p; },
    cloth: (a, b) => { cloth = [a, b || a]; },
    nudge: (dx, dy) => { shift = [shift[0] + dx, shift[1] + dy]; },
    // corners marked a bit outside the cloth on one side (rail shows inside the outline)
    sloppyCorners: (du = -4) => [[du, 0], [100, 0], [100, 50], [du, 50]].map(([u, v]) => { const [x, y] = proj(u, v); return { x: x / 640, y: y / 360 }; }),
    act: mode => { actor = mode ? { mode, t0: performance.now() } : null; },
    // where a ball is in the camera picture, 0..1
    where: num => { const b = balls.find(x => x.num === num && !x.gone); if (!b) return null; const [x, y] = proj(b.u, b.v); return { x: x / 640, y: y / 360 }; },
    manual: () => { manual = true; },
    draw: () => draw(),
  };
})();

// ---- scripted test helpers (sim only) ----
window.TEST = (() => {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let ev = [], T0 = performance.now();
  const ts = () => ((performance.now() - T0) / 1000).toFixed(1);
  function setup(game, early10) {
    if (!M) newMatch();
    $('#setup').classList.add('hidden'); $('#match').classList.remove('hidden');
    M.setup.game = game; M.setup.early10 = early10; toIdle(false);
    SIM.manual(); SIM.rack(game);
    detector = new BallDetector(SIM.canvas);
    detector.onEvent = (t, s) => {
      const snap = s && s.balls ? s : null;
      const row = [ts(), t, snap ? 'n=' + snap.count : (s && s.how) || '', snap ? 'cl=' + snap.clustered.toFixed(2) : '',
        snap ? snap.balls.map(b => b.cls).filter(Boolean).join('/') : '', C.state];
      onDetector(t, s); row.push('->' + C.state); ev.push(row);
    };
    detector.onFrame = () => {};
    camOn = true;
    SIM.draw();
    detector.setCalibration({ corners: SIM.cornersNorm() });
    detector.learnFelt();
    ev = []; T0 = performance.now();
  }
  async function run(ms) {
    const end = performance.now() + ms;
    while (performance.now() < end) { SIM.draw(); detector.process(performance.now()); tick(); await sleep(70); }
  }
  function mark(label) {
    ev.push([ts(), '## ' + label, 'n=' + detector.count, detector.phase, 'vis=' + detector.visible,
      C.state + ' ' + $('#clockNum').textContent]);
  }
  const dump = () => ev.map(r => r.join(' ')).join('\n');
  return { setup, run, mark, dump, sleep };
})();

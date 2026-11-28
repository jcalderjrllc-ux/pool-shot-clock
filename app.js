'use strict';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const LS = {
  get(k, d) { try { const v = localStorage.getItem('psc.' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { localStorage.setItem('psc.' + k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem('psc.' + k); },
};
// time for the first shot after the break (set in setup, default 60)
const breakSeconds = () => (M && M.setup.breakSec) || 60;
// extension length (set in setup; a match started before this setting existed uses the shot clock length)
const extSeconds = () => (M && M.setup.extSec) || C.dur;
const EXT_GRACE_MS = 3000;   // an extension tapped this soon after the buzzer still counts

// ================= state =================
let setup = LS.get('setup', { p1: '', p2: '', game: 9, race: 5, clockSec: 45, breakSec: 60, extSec: 30, tableFt: 9, early10: 1 });
let M = LS.get('match', null);   // { setup, wins, history, rackNo, rack, over }
const C = { state: 'idle', dur: 45, endAt: 0, lastWhole: null, firstShot: true };
let camOn = false, stream = null, detector = null, debugOn = false;
let track = null; // per-rack camera tracking
function newTrack() { return { rackSeen: false, moneySeen: 0, moneyPos: null, lastCount: 0 }; }
track = newTrack();

// ================= setup screen =================
function bindSeg(id, key) {
  const seg = $(id);
  const paint = () => seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', String(setup[key]) === b.dataset.v));
  seg.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    setup[key] = Number(b.dataset.v); paint(); refreshSetup();
  });
  paint();
}
function refreshSetup() { $('#early10Field').classList.toggle('hidden', setup.game !== 10); }

function initSetup() {
  $('#p1').value = setup.p1; $('#p2').value = setup.p2;
  $('#race').value = setup.race; $('#clockSec').value = setup.clockSec;
  $('#breakSec').value = setup.breakSec || 60;
  $('#extSec').value = setup.extSec || setup.clockSec || 30;
  bindSeg('#gameSeg', 'game'); bindSeg('#tableSeg', 'tableFt'); bindSeg('#early10Seg', 'early10');
  refreshSetup();
  $$('.stepper button').forEach(b => b.addEventListener('click', () => {
    const inp = $('#' + b.dataset.for);
    const v = Math.max(Number(inp.min), Math.min(Number(inp.max), (Number(inp.value) || 0) + Number(b.dataset.step)));
    inp.value = v;
  }));
  $$('.chips button').forEach(b => b.addEventListener('click', () => { $('#clockSec').value = b.dataset.sec; }));
  $('#resumeBtn').classList.toggle('hidden', !(M && !M.over));
  $('#resumeBtn').onclick = () => { Sound.unlock(); showMatch(); };
  $('#startMatch').onclick = () => {
    Sound.unlock();
    setup.p1 = $('#p1').value.trim() || 'Player 1';
    setup.p2 = $('#p2').value.trim() || 'Player 2';
    setup.race = Math.max(1, Number($('#race').value) || 1);
    setup.clockSec = Math.max(5, Number($('#clockSec').value) || 45);
    setup.breakSec = Math.max(5, Number($('#breakSec').value) || 60);
    setup.extSec = Math.max(5, Number($('#extSec').value) || setup.clockSec);
    LS.set('setup', setup);
    newMatch();
  };
}

function newMatch() {
  M = { setup: { ...setup }, wins: [0, 0], history: [], rackNo: 1, rack: generateRack(setup.game), over: false };
  saveMatch();
  showMatch();
  showRackBig();
}
function saveMatch() { LS.set('match', M); }

// Big "rack it like this" picture: pops up for each new rack, closes on a tap
// or by itself when the clock starts after the break.
function showRackBig() {
  $('#rackBigTitle').textContent = `Rack ${M.rackNo} — rack it like this`;
  $('#rackBigSub').textContent = `${M.setup.game}-ball · ${M.setup.p1} ${M.wins[0]} – ${M.wins[1]} ${M.setup.p2}`;
  drawRack($('#rackBigSvg'), M.rack);
  $('#rackBig').classList.remove('hidden');
}
function hideRackBig() { $('#rackBig').classList.add('hidden'); }

// ================= match screen =================
function showMatch() {
  $('#setup').classList.add('hidden');
  $('#match').classList.remove('hidden');
  C.dur = M.setup.clockSec;
  if (detector) detector.tableFt = M.setup.tableFt;
  toIdle(false);
  renderMatch();
  keepAwake();
  if (M.over) showWinner();
}

function renderMatch() {
  const s = M.setup;
  $$('.player').forEach(p => {
    const i = Number(p.dataset.i);
    p.querySelector('.pname').textContent = i ? s.p2 : s.p1;
    p.querySelector('.pwins').textContent = M.wins[i];
    p.classList.toggle('leader', M.wins[i] > M.wins[1 - i]);
  });
  $('.race').textContent = `Race to ${s.race}`;
  $('.rackno').textContent = `${s.game}-ball · rack ${M.rackNo}`;
  $('#rackLabel').textContent = `Rack ${M.rackNo} — rack it like this`;
  drawRack($('#rackSvg'), M.rack);
  paintExt();
}

// ================= extensions =================
// One per player per rack. Adds the extension length (setup) to the time left.
function ext() { if (!M.ext) M.ext = { used: [false, false], anon: 0 }; return M.ext; }
function extLeft() { const e = ext(); return 2 - e.used.filter(Boolean).length - e.anon; }
function resetExt() { M.ext = { used: [false, false], anon: 0 }; saveMatch(); paintExt(); $('#extAsk').classList.add('hidden'); }

// Clock running, or the buzzer went off less than 3 s ago (slow tap on a called extension)
function canExtend() {
  return C.state === 'running' || (C.state === 'expired' && performance.now() - C.endAt <= EXT_GRACE_MS);
}

// Adds the clock length to the time left. After the buzzer the time is counted from
// the moment it ran out, so a slow tap costs the player only the seconds since then.
function addExtensionTime() {
  C.late = C.state === 'expired';
  C.state = 'running';
  C.endAt += extSeconds() * 1000;
  C.lastWhole = Math.max(0, Math.ceil((C.endAt - performance.now()) / 1000));
  C.extended = true;
  Sound.extension();
  paintClock();
}

// tapped a name button
function useExtension(i) {
  Sound.unlock();
  const e = ext(), name = i ? M.setup.p2 : M.setup.p1;
  if (e.used[i]) { Sound.denied(); toast(`${name} already used their extension this rack`); return; }
  if (!canExtend()) { toast(C.state === 'expired' ? 'Too late — more than 3 s after the buzzer' : 'Extensions only while the clock is running'); return; }
  if (extLeft() <= 0) { Sound.denied(); toast('No extensions left this rack'); return; }
  e.used[i] = true; saveMatch();
  addExtensionTime(); paintExt();
  toast(`Extension: ${name} +${extSeconds()} s`);
}

// hand waved over the table: give the time now, then ask whose it was
let extAskT = 0;
function cameraExtension() {
  if (!canExtend()) return;
  if (extLeft() <= 0) { Sound.denied(); toast('No extensions left this rack'); return; }
  const e = ext();
  e.anon++; saveMatch();
  addExtensionTime(); paintExt();
  const ask = $('#extAsk');
  ask.querySelectorAll('button[data-i]').forEach(b => {
    const i = Number(b.dataset.i);
    b.textContent = i ? M.setup.p2 : M.setup.p1;
    b.disabled = e.used[i];
  });
  ask.classList.remove('hidden');
  clearTimeout(extAskT);
  extAskT = setTimeout(() => ask.classList.add('hidden'), 20000);
}
function claimCameraExtension(i) {
  const e = ext();
  if (e.anon > 0 && !e.used[i]) { e.anon--; e.used[i] = true; saveMatch(); }
  $('#extAsk').classList.add('hidden');
  paintExt();
}

function paintExt() {
  if (!M) return;
  const e = ext();
  $$('#extRow button').forEach(b => {
    const i = Number(b.dataset.i), name = i ? M.setup.p2 : M.setup.p1;
    b.textContent = e.used[i] ? `${name}: ext used` : `Extension: ${name}`;
    b.disabled = e.used[i] || extLeft() <= 0;
  });
}

function tapWinner(i) {
  if (M.over) return;
  M.wins[i]++;
  M.history.push(i);
  if (C.state !== 'idle') toIdle(false);
  if (M.wins[i] >= M.setup.race) {
    M.over = true; saveMatch(); renderMatch(); Sound.win(); showWinner(); return;
  }
  M.rackNo++;
  M.rack = generateRack(M.setup.game);
  M.ext = null;
  saveMatch(); renderMatch();
  showRackBig();
}

function undo() {
  if (!M.history.length) { toast('Nothing to undo'); return; }
  const i = M.history.pop();
  M.wins[i]--;
  if (M.over) M.over = false; else M.rackNo = Math.max(1, M.rackNo - 1);
  saveMatch(); renderMatch();
  $('#winner').classList.add('hidden');
  toast('Last rack undone');
}

function showWinner() {
  const i = M.wins[0] >= M.setup.race ? 0 : 1;
  $('#winnerText').textContent = `${i ? M.setup.p2 : M.setup.p1} wins the match!`;
  $('#winnerScore').textContent = `${M.wins[i]} – ${M.wins[1 - i]}`;
  $('#winner').classList.remove('hidden');
  toIdle(false);
}

// ================= shot clock =================
function startClock(seconds) {
  hideRackBig();
  C.state = 'running';
  C.endAt = performance.now() + seconds * 1000;
  C.lastWhole = seconds;
  C.firstShot = false;
  C.extended = false;
  C.late = false;
  Sound.start();
  paintClock();
}
function nextDuration() { return C.firstShot ? breakSeconds() : C.dur; }
function toWaiting() { C.state = 'waiting'; paintClock(); }
function toIdle(announce) {
  C.state = 'idle';
  C.firstShot = true;
  track = newTrack();
  if (announce) { Sound.rackOver(); toast('Rack over — tap the winner'); if (M) resetExt(); }
  paintClock();
}

function tick() {
  if (C.state !== 'running') return;
  const rem = (C.endAt - performance.now()) / 1000;
  const whole = Math.max(0, Math.ceil(rem));
  if (whole !== C.lastWhole) {
    C.lastWhole = whole;
    if (whole === 10) Sound.warn();
    else if (whole >= 1 && whole <= 5) Sound.count();
    if (rem <= 0) { C.state = 'expired'; Sound.expired(); }
    paintClock();
  }
}

function paintClock() {
  const box = $('#clockBox'), num = $('#clockNum'), st = $('#clockStatus');
  box.className = 'clock ' + C.state;
  let n, msg;
  switch (C.state) {
    case 'running':
      n = C.lastWhole;
      if (n <= 5) box.classList.add('warn5'); else if (n <= 10) box.classList.add('warn10');
      msg = C.extended ? (C.late ? 'Extension (called before the buzzer)' : 'Extension') : camOn ? 'Shot clock running' : 'Running — tap for next shot';
      break;
    case 'expired': n = 0; msg = 'TIME'; break;
    case 'waiting':
      n = nextDuration();
      msg = camOn ? (detector && detector.lost ? "Camera can't find the table" : detector && !detector.visible ? 'Something is in the way (red box). Anything that sits still there is ignored after a few seconds.' : 'Waiting for balls to stop')
        : 'Tap to start';
      break;
    default:
      n = breakSeconds();
      msg = camOn ? (detector && detector.lost ? "Camera can't find the table" : detector && !detector.visible ? 'Something is in the way (red box). Anything that sits still there is ignored after a few seconds.' : 'Waiting for the break') : `Tap after the break (${breakSeconds()} s)`;
  }
  num.textContent = n;
  st.textContent = msg;
  $('#btnStart').textContent = C.state === 'running' ? 'Restart' : 'Start';
}

function manualStart() {
  Sound.unlock();
  if (M.over) return;
  startClock(nextDuration());
}

// ================= camera =================
async function toggleCamera() {
  Sound.unlock();
  if (camOn) { stopCamera(); return; }
  try {
    stream = await getStream();
  } catch (e) {
    toast('Camera not available: ' + (e.message || e.name));
    return;
  }
  const v = $('#video');
  v.srcObject = stream;
  await v.play().catch(() => {});
  camOn = true;
  if (!detector) {
    detector = new BallDetector(v);
    detector.onEvent = onDetector;
    detector.onFrame = onDetectorFrame;
    const tune = LS.get('tune', { felt: 6, motion: 5 });
    detector.feltTol = tune.felt / 100; detector.motionK = tune.motion;
    $('#tuneFelt').value = tune.felt; $('#tuneMotion').value = tune.motion;
  }
  detector.tableFt = M.setup.tableFt;
  $('#camPanel').classList.remove('hidden');
  $('#btnCalib').classList.remove('hidden');
  $('#btnDebug').classList.remove('hidden');
  $('#btnCam').textContent = 'Camera: on';
  const calib = LS.get('calib', null);
  // table setups saved before the detail upgrade (v2) don't fit the new image size
  if (calib && calib.felt && calib.v === CALIB_VERSION) { await applyZoom(calib.zoom); detector.setCalibration(calib); detector.start(); }
  else openCalibration();
  if (C.state === 'running' || C.state === 'expired') { /* keep running */ } else if (C.state !== 'idle') toWaiting();
  paintClock();
}

function getStream() {
  if (window.SIM) return Promise.resolve(window.SIM.stream());
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
}

function stopCamera() {
  camOn = false;
  if (detector) detector.stop();
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null;
  $('#camPanel').classList.add('hidden');
  $('#btnCalib').classList.add('hidden');
  $('#btnDebug').classList.add('hidden');
  $('#btnCam').textContent = 'Camera: off';
  paintClock();
}

function moneyBall() {
  const g = M.setup.game;
  if (g === 8) return 'eight';
  if (g === 9) return 'nine';
  if (g === 10 && M.setup.early10) return 'ten';
  return null;
}

function onDetector(type, snap) {
  if (M.over) return;
  if (type === 'wave') { cameraExtension(); return; }
  if (type === 'realigned') {
    LS.set('calib', detector.calib);
    toast(snap.how === 'refound' ? 'Camera moved — found the table again' : 'Camera nudged — outline lined back up');
    return;
  }
  if (type === 'motion') {
    if (C.state === 'running' || C.state === 'expired') toWaiting();   // shot taken: cancel
    return;
  }
  // ---- still ----
  if (C.state === 'idle') {
    // waiting for the break: look for a rack, then for the balls spreading out
    if (track.rackSeen && snap.count >= 3 && snap.clustered < 0.5) {
      track.lastCount = snap.count;
      startClock(breakSeconds());
    } else if (snap.count >= 5 && snap.clustered >= 0.7) {
      track.rackSeen = true;
    }
    return;
  }
  // end of rack?
  const money = moneyBall();
  let over = snap.count <= 1;            // only the cue ball left (every object ball down)
  if (money) {
    const m = snap.find(money);
    if (m) { track.moneySeen++; track.moneyPos = m; }
    // gone = not recognized anywhere AND nothing left where it last sat
    else if (track.moneySeen >= 2 && track.moneyPos && !snap.ballNear(track.moneyPos.x, track.moneyPos.y, money)) over = true;
  }
  track.lastCount = snap.count;
  if (over) { toIdle(true); return; }
  if (C.state === 'waiting') startClock(nextDuration());
}

let lastInfo = 0, wasLost = false;
const CALIB_VERSION = 4;   // v4: table found automatically; old outlines are redone once
const LOST_MSG = {
  turned: 'The phone was turned since the table was marked. Turn it back, or tap Calibrate table.',
  moved: "Can't find the table where it was marked. Point the phone at the table, or tap Calibrate table.",
};
function onDetectorFrame() {
  const now = performance.now();
  detector.drawOverlay($('#camOverlay'));
  if (debugOn) detector.drawDebug($('#debugCanvas'));
  if (now - lastInfo < 250) return;
  lastInfo = now;
  const d = detector;
  if (d.lost) {
    if (!wasLost) { Sound.denied(); toast(LOST_MSG[d.lost]); }
    wasLost = true;
    $('#camInfo').innerHTML = `<span><b class="bad">${LOST_MSG[d.lost]}</b></span>`;
    paintClock();
    return;
  }
  if (wasLost) { wasLost = false; paintClock(); }
  const money = moneyBall();
  const moneyTxt = money ? ` · ${money} ball: <b class="${d.balls.length && d.phase === 'still' && d.snapshot().has(money) ? 'ok' : ''}">${track.moneySeen >= 2 ? 'tracked' : 'looking'}</b>` : '';
  $('#camInfo').innerHTML =
    `<span>Balls: <b>${d.count}</b></span>` +
    `<span>Balls: <b class="${d.phase === 'still' ? 'ok' : 'bad'}">${d.phase === 'still' ? 'still' : 'moving'}</b></span>` +
    `<span>View: <b class="${d.visible ? 'ok' : 'bad'}">${d.visible ? 'clear' : 'blocked'}</b></span>` +
    (debugOn ? `<span>motion ${d.motionPix}/${Math.round(d.motionT)} · ball ${d.diam.toFixed(1)}px · ${Math.round(d.fps)} fps · blocked ${((d.occFrac || 0) * 100).toFixed(1)}% (needs under 3)</span>` : '') +
    moneyTxt;
  if (C.state === 'waiting' || C.state === 'idle') paintClock();
}

// ================= calibration =================
const cal = { pts: [], rot: 0, drag: -1, raf: 0, mode: 'corners', steps: [], step: 0, marks: [] };
const BALL_NAME = { cue: 'cue ball', eight: '8 ball', nine: '9 ball', ten: '10 ball' };

// mode 'corners' = table setup (corners only); 'teach' = optional ball teaching from the Menu
function openCalibration(mode = 'corners') {
  if (!stream) return;
  const saved = LS.get('calib', null);
  cal.pts = saved && saved.v === CALIB_VERSION ? saved.raw || [] : [];
  cal.rot = saved ? saved.rot || 0 : 0;
  cal.rotManual = false;
  cal.found = null;
  const v = $('#calibVideo');
  v.srcObject = stream;
  v.play().catch(() => {});
  $('#calib').classList.remove('hidden');
  setCalMode(mode);
  setupZoom();
  if (detector) detector.stop();
  // first time (no saved corners): find the table by itself as soon as the camera has a picture
  if (mode === 'corners' && cal.pts.length !== 4) {
    const tryFind = (n = 0) => { if (v.videoWidth) autoSetup(); else if (n < 40) setTimeout(() => tryFind(n + 1), 100); };
    setTimeout(tryFind, 300);
  }
  const loop = () => { drawCalib(); cal.raf = requestAnimationFrame(loop); };
  cal.raf = requestAnimationFrame(loop);
}
function closeCalibration() {
  cancelCountdown();
  cancelAnimationFrame(cal.raf);
  $('#calib').classList.add('hidden');
  if (detector && detector.calib && detector.calib.felt && camOn) detector.start();
}

function videoContentRect() {
  const v = $('#calibVideo'), c = $('#calibCanvas');
  const cr = c.getBoundingClientRect(), vr = v.getBoundingClientRect();
  const vw = v.videoWidth || 16, vh = v.videoHeight || 9;
  const s = Math.min(vr.width / vw, vr.height / vh);
  const w = vw * s, h = vh * s;
  return { x: vr.left - cr.left + (vr.width - w) / 2, y: vr.top - cr.top + (vr.height - h) / 2, w, h };
}

function orderedCorners() {
  if (cal.pts.length !== 4) return null;
  const cx = cal.pts.reduce((s, p) => s + p.x, 0) / 4, cy = cal.pts.reduce((s, p) => s + p.y, 0) / 4;
  const pts = cal.pts.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  // start from the top-left-most point
  let k = 0; pts.forEach((p, i) => { if (p.x + p.y < pts[k].x + pts[k].y) k = i; });
  const o = pts.slice(k).concat(pts.slice(0, k));
  return o.slice(cal.rot).concat(o.slice(0, cal.rot));
}

function drawCalib() {
  const c = $('#calibCanvas');
  const r = c.getBoundingClientRect();
  const dpr = devicePixelRatio;
  if (c.width !== Math.round(r.width * dpr) || c.height !== Math.round(r.height * dpr)) { c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr); }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, r.width, r.height);
  const vr = videoContentRect();
  const P = p => [vr.x + p.x * vr.w, vr.y + p.y * vr.h];
  const o = orderedCorners();
  if (cal.mode === 'teach') {
    if (o) {
      ctx.strokeStyle = '#2fd07a'; ctx.lineWidth = 2;
      ctx.beginPath(); o.forEach((p, i) => { const [x, y] = P(p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
      ctx.closePath(); ctx.stroke();
    }
    cal.marks.forEach(m => {
      const [x, y] = P(m);
      ctx.strokeStyle = m.ok ? '#2fd07a' : '#ff3b3b'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(x, y, 16, 0, 7); ctx.stroke();
    });
    return;
  }
  if (o) {
    ctx.fillStyle = 'rgba(47,208,122,0.18)'; ctx.strokeStyle = '#2fd07a'; ctx.lineWidth = 2;
    ctx.beginPath(); o.forEach((p, i) => { const [x, y] = P(p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.closePath(); ctx.fill(); ctx.stroke();
    // mark the "top" (long) edge of the warped view
    const [ax, ay] = P(o[0]), [bx, by] = P(o[1]);
    ctx.strokeStyle = '#ffd23f'; ctx.lineWidth = 4; ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
  }
  cal.pts.forEach((p, i) => {
    const [x, y] = P(p);
    ctx.fillStyle = '#ffd23f'; ctx.beginPath(); ctx.arc(x, y, 10, 0, 7); ctx.fill();
    ctx.fillStyle = '#000'; ctx.font = 'bold 12px sans-serif'; ctx.textAlign = 'center'; ctx.fillText(i + 1, x, y + 4);
  });
  $('#calibMsg').textContent = cal.countdown > 0
    ? `Found the table — saving by itself in ${cal.countdown}…  (touch the screen to adjust it instead)`
      + (cal.tooFar ? ' The table is small in the picture: closer and higher works best.' : '')
    : cal.zooming ? 'Zooming in on the table…'
    : cal.pts.length < 4
    ? (cal.found === false
      ? `Couldn't find the table — point the camera so the whole table is in view and tap Find table, or tap its 4 corners (${cal.pts.length}/4)`
      : `Tap the 4 corners of the playing cloth — where the cushions meet at each corner pocket (${cal.pts.length}/4)`)
    : cal.found
      ? 'Found the table. Check the outline sits on the cloth (drag a dot to fix it), then Save.'
      : 'Drag a dot to adjust it. Then Save.';
  // warped preview (cleared when there's no outline, so it never shows an old one)
  if (!o) { const pc = $('#warpPreview'); pc.getContext('2d').clearRect(0, 0, pc.width, pc.height); }
  if (o && detector) {
    const savedCal = detector.calib;
    detector.calib = { corners: o };
    detector.map = null;
    if (detector.grab()) {
      const pc = $('#warpPreview');
      if (pc.width !== detector.W) { pc.width = detector.W; pc.height = detector.H; }
      const pctx = pc.getContext('2d');
      const img = pctx.createImageData(detector.W, detector.H);
      for (let i = 0; i < detector.N; i++) { img.data[i * 4] = detector.R[i]; img.data[i * 4 + 1] = detector.G[i]; img.data[i * 4 + 2] = detector.B[i]; img.data[i * 4 + 3] = 255; }
      pctx.putImageData(img, 0, 0);
    }
    detector.calib = savedCal;
    detector.map = null;
  }
}

// Magnifier: a 4x close-up of the camera picture around the dot being placed,
// shown above the finger (below it near the top of the screen).
function showLoupe(e) {
  const L = $('#loupe'), v = $('#calibVideo');
  const dot = cal.pts[cal.drag];
  if (!dot || !v.videoWidth) return;
  const size = 160, zoom = 4;
  if (L.width !== size * devicePixelRatio) { L.width = L.height = size * devicePixelRatio; }
  const ctx = L.getContext('2d');
  const vr = videoContentRect();
  const pxPerVideo = vr.w / v.videoWidth;                 // screen px per camera px
  const srcSize = size / zoom / pxPerVideo;               // camera px shown in the loupe
  const vx = dot.x * v.videoWidth, vy = dot.y * v.videoHeight;
  ctx.save();
  ctx.scale(devicePixelRatio, devicePixelRatio);
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, size, size);
  ctx.drawImage(v, vx - srcSize / 2, vy - srcSize / 2, srcSize, srcSize, 0, 0, size, size);
  ctx.strokeStyle = '#ffd23f'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(size / 2, 0); ctx.lineTo(size / 2, size); ctx.moveTo(0, size / 2); ctx.lineTo(size, size / 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(size / 2, size / 2, 6, 0, 7); ctx.stroke();
  ctx.restore();
  const top = e.clientY - size - 60 > 10 ? e.clientY - size - 60 : e.clientY + 60;
  L.style.left = Math.min(window.innerWidth - size - 8, Math.max(8, e.clientX - size / 2)) + 'px';
  L.style.top = top + 'px';
  L.classList.remove('hidden');
}

// Camera zoom (phones that allow it): fill the picture with the table before marking corners.
function camTrack() { return stream && stream.getVideoTracks()[0]; }
function setupZoom() {
  const t = camTrack(), box = $('#zoomBox'), sl = $('#camZoom');
  const caps = t && t.getCapabilities ? t.getCapabilities() : {};
  if (!caps.zoom || caps.zoom.max <= caps.zoom.min) { box.classList.add('hidden'); return; }
  sl.min = caps.zoom.min; sl.max = Math.min(caps.zoom.max, 4); sl.step = caps.zoom.step || 0.1;
  sl.value = (t.getSettings().zoom) || caps.zoom.min;
  box.classList.remove('hidden');
}
function applyZoom(z) {
  const t = camTrack();
  if (!t || !z) return Promise.resolve();
  return t.applyConstraints({ advanced: [{ zoom: Number(z) }] }).catch(() => {});
}

// Find the cloth in the current camera picture and place the 4 corners on it.
function findTableNow() {
  const v = $('#calibVideo');
  const c = v.videoWidth ? BallDetector.findTable(v) : null;
  if (!c) { cal.found = false; cal.pts = []; return; }
  cal.found = true;
  cal.pts = c;
  autoRotate();
}

// Hands-free table setup: find the table, zoom the camera in on it (phones that allow
// zoom), find it again more precisely, then save by itself after a 3-second countdown.
// Touching the setup screen stops the countdown so a corner can be adjusted by hand.
const wait = ms => new Promise(r => setTimeout(r, ms));
const spanOf = pts => Math.max(Math.max(...pts.map(p => p.x)) - Math.min(...pts.map(p => p.x)),
  Math.max(...pts.map(p => p.y)) - Math.min(...pts.map(p => p.y)));
async function autoSetup() {
  cancelCountdown();
  findTableNow();
  if (cal.found) {
    const t = camTrack(), caps = t && t.getCapabilities ? t.getCapabilities() : {};
    if (caps.zoom && caps.zoom.max > caps.zoom.min) {
      const cur = (t.getSettings().zoom) || caps.zoom.min, zmax = Math.min(caps.zoom.max, 6);
      // zooming crops toward the middle of the picture: keep every corner in view
      const keep = Math.min(...cal.pts.map(p => 0.46 / Math.max(Math.abs(p.x - 0.5), Math.abs(p.y - 0.5), 0.01)));
      const want = Math.min(zmax, cur * Math.min(0.8 / spanOf(cal.pts), keep));
      if (want > cur * 1.15) {
        cal.zooming = true; cal.pts = [];
        await applyZoom(want);
        $('#camZoom').value = want;
        await wait(900);
        cal.zooming = false;
        findTableNow();
      }
    }
  }
  if (!cal.found) return;
  cal.tooFar = spanOf(cal.pts) < 0.3;
  startCountdown();
}
function startCountdown() {
  cancelCountdown();
  cal.countdown = 3;
  cal.countdownT = setInterval(() => {
    cal.countdown--;
    if (cal.countdown <= 0) { cancelCountdown(); if (cal.pts.length === 4 && cal.mode === 'corners') $('#calDone').click(); }
  }, 1000);
}
function cancelCountdown() { clearInterval(cal.countdownT); cal.countdown = 0; }

// Which way does the table run? Seen from an end, the far rail looks long and the long
// rails look short; work out the real shape from the perspective so the long side is
// always the long side. Only acts when the answer is clear; Rotate still overrides.
function autoRotate() {
  if (cal.rotManual || cal.pts.length !== 4) return;
  const v = $('#calibVideo'), vw = v.videoWidth, vh = v.videoHeight;
  if (!vw) return;
  const keep = cal.rot; cal.rot = 0;
  const o = orderedCorners(); cal.rot = keep;
  const r = BallDetector.realAspect(o.map(p => ({ x: p.x * vw, y: p.y * vh })), vw, vh);
  if (r < 0.7) cal.rot = 1; else if (r > 1.4) cal.rot = 0;
}

function calPointer(e) {
  const c = $('#calibCanvas'), r = c.getBoundingClientRect(), vr = videoContentRect();
  const x = (e.clientX - r.left - vr.x) / vr.w, y = (e.clientY - r.top - vr.y) / vr.h;
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
}
function initCalibration() {
  const c = $('#calibCanvas');
  // A dot follows the finger's MOVEMENT (not its position), so the finger can sit beside
  // the dot instead of covering it. The magnifier shows the area under the dot.
  c.addEventListener('pointerdown', e => {
    if (cal.mode === 'teach') { teachTap(calPointer(e)); return; }
    const p = calPointer(e), vr = videoContentRect();
    cal.drag = cal.pts.findIndex(q => Math.hypot((q.x - p.x) * vr.w, (q.y - p.y) * vr.h) < 40);
    if (cal.drag < 0 && cal.pts.length < 4) { cal.pts.push(p); cal.drag = cal.pts.length - 1; if (cal.pts.length === 4) autoRotate(); }
    if (cal.drag >= 0) { cal.dragFrom = p; cal.dotFrom = { ...cal.pts[cal.drag] }; showLoupe(e); }
    c.setPointerCapture(e.pointerId);
  });
  c.addEventListener('pointermove', e => {
    if (cal.drag < 0) return;
    const p = calPointer(e);
    cal.pts[cal.drag] = {
      x: Math.min(1, Math.max(0, cal.dotFrom.x + (p.x - cal.dragFrom.x))),
      y: Math.min(1, Math.max(0, cal.dotFrom.y + (p.y - cal.dragFrom.y))),
    };
    showLoupe(e);
  });
  const endDrag = () => { cal.drag = -1; $('#loupe').classList.add('hidden'); };
  c.addEventListener('pointerup', endDrag);
  c.addEventListener('pointercancel', endDrag);
  $('#calReset').onclick = autoSetup;
  // any touch on the setup screen means "I'll adjust it": stop the automatic save
  $('#calib').addEventListener('pointerdown', cancelCountdown, { capture: true });
  // Zooming changes the whole picture, so the outline is redone: the table is found again
  // by itself half a second after the slider stops moving.
  let zoomT = 0;
  $('#camZoom').oninput = e => {
    applyZoom(e.target.value);
    cal.pts = []; cal.found = null; cal.zooming = true;
    clearTimeout(zoomT);
    zoomT = setTimeout(() => { cal.zooming = false; findTableNow(); }, 600);
  };
  $('#calSwap').onclick = () => { cal.rot = (cal.rot + 1) % 4; cal.rotManual = true; };
  $('#calCancel').onclick = closeCalibration;
  $('#calDone').onclick = () => {
    const o = orderedCorners();
    if (!o) { toast('Tap all 4 corners first'); return; }
    const old = LS.get('calib', null);
    const cv = $('#calibVideo');
    const t = camTrack(), zoom = t && t.getSettings ? t.getSettings().zoom : undefined;
    detector.setCalibration({ corners: o, raw: cal.pts, rot: cal.rot, aspect: cv.videoWidth / cv.videoHeight, zoom, v: CALIB_VERSION, balls: (old && old.balls) || {} });
    const felt = detector.learnFelt();
    if (!felt) { toast('No camera frame yet — try again'); return; }
    LS.set('calib', detector.calib);
    toast('Table saved');
    closeCalibration();
  };
  $('#teachNext').onclick = () => { cal.step++; showTeachStep(); };
  $('#teachSkip').onclick = () => { cal.step++; showTeachStep(); };
  $('#teachBack').onclick = () => { if (cal.step > 0) { cal.step--; showTeachStep(); } else closeCalibration(); };
  $('#teachClear').onclick = () => {
    detector.calib.balls[cal.steps[cal.step]] = [];
    LS.set('calib', detector.calib);
    showTeachStep();
  };
}

function setCalMode(mode) {
  cal.mode = mode;
  const teach = mode === 'teach';
  $('#cornerBtns').classList.toggle('hidden', teach);
  $('#cornerHint').classList.toggle('hidden', teach);
  $('#warpPreview').classList.toggle('hidden', teach);
  $('#teachBtns').classList.toggle('hidden', !teach);
  if (teach) {
    const m = moneyBall();
    cal.steps = m ? ['cue', m] : ['cue'];
    cal.step = 0;
    showTeachStep();
  }
}

// Steps 2-3: teach the app this ball set's cue ball and money ball
function showTeachStep(keepMarks) {
  if (!keepMarks) cal.marks = [];
  if (cal.step >= cal.steps.length) { toast('Table and balls saved'); closeCalibration(); return; }
  const key = cal.steps[cal.step], name = BALL_NAME[key];
  const n = (detector.calib.balls[key] || []).length;
  const last = cal.step === cal.steps.length - 1;
  $('#calibMsg').textContent = key === 'cue'
    ? `Optional: tap the cue ball on the screen. (${n} saved)`
    : `Optional: tap the ${name} on the screen. Roll it so its other side shows and tap it again — 2 or 3 taps is best. (${n} saved)`;
  $('#teachNext').textContent = last ? 'Done' : 'Next';
}

function teachTap(p) {
  const key = cal.steps[cal.step];
  const sig = detector.sampleAt(p.x, p.y);
  cal.marks.push({ x: p.x, y: p.y, ok: !!sig });
  if (!sig) { toast('No single ball there — tap right on the ball, away from other balls'); return; }
  const arr = detector.calib.balls[key] || [];
  arr.push(sig);
  detector.calib.balls[key] = arr.slice(-6);
  LS.set('calib', detector.calib);
  showTeachStep(true);
  toast(`Got it — ${BALL_NAME[key]} learned`);
}

// ================= misc =================
// ================= keep the screen on =================
// From the moment the app opens (setup, table setup, match), not just during a match.
// 1) Screen Wake Lock, where the phone allows it.
// 2) Backup: a tiny silent looping video, which also keeps phones awake that refuse 1).
// Phones drop both when the app is closed or switched away from, so ask again on
// every tap and every time the app comes back on screen.
let wakeLock = null, awakeVideo = null, awakeHow = 'none';
async function keepAwake() {
  if (wakeLock) return;
  if ('wakeLock' in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; if (awakeHow === 'lock') awakeHow = 'none'; });
      awakeHow = 'lock';
      if (awakeVideo) awakeVideo.pause();
      return;
    } catch (e) { /* refused (no tap yet, or not supported in this mode): use the backup */ }
  }
  startAwakeVideo();
}
function startAwakeVideo() {
  if (!awakeVideo) {
    const v = document.createElement('video');
    v.muted = true; v.loop = true; v.playsInline = true;
    v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.setAttribute('aria-hidden', 'true');
    v.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:-1';
    v.innerHTML = '<source src="keepawake.webm" type="video/webm"><source src="keepawake.mp4" type="video/mp4">';
    document.body.appendChild(v);
    awakeVideo = v;
  }
  if (awakeVideo.paused) awakeVideo.play().then(() => { if (!wakeLock) awakeHow = 'video'; }).catch(() => {});
}
// Any touch on the screen shakes a mounted phone a little: the camera ignores the
// next 1.5 s, then re-checks that the outline still sits on the table.
document.addEventListener('pointerdown', () => { if (camOn && detector && detector.running) detector.quiet(1500); }, { passive: true, capture: true });
['pointerdown', 'touchend', 'click'].forEach(ev =>
  document.addEventListener(ev, () => { if (!wakeLock) keepAwake(); }, { passive: true, capture: true }));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });
keepAwake();

function paintAwakeInfo() {
  $('#awakeInfo').textContent = awakeHow === 'none'
    ? 'This phone may still let the screen go dark. Set your phone\'s Auto-Lock / Screen timeout to Never while playing.'
    : 'Screen stays on while this app is open.';
}

let toastT = 0;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.add('hidden'), 2600);
}

function init() {
  initSetup();
  initCalibration();
  $$('.player .btn.win').forEach(b => b.addEventListener('click', () => tapWinner(Number(b.closest('.player').dataset.i))));
  $('#clockBox').onclick = manualStart;
  $('#btnStart').onclick = manualStart;
  $('#btnStop').onclick = () => { toWaiting(); };
  $('#btnRackOver').onclick = () => toIdle(true);
  $('#btnCam').onclick = toggleCamera;
  $('#btnCalib').onclick = openCalibration;
  $('#btnDebug').onclick = () => {
    debugOn = !debugOn;
    if (detector) detector.showMarks = debugOn;
    $('#debugCanvas').classList.toggle('hidden', !debugOn);
    $('#debugTune').classList.toggle('hidden', !debugOn);
  };
  const saveTune = () => {
    const t = { felt: Number($('#tuneFelt').value), motion: Number($('#tuneMotion').value) };
    LS.set('tune', t);
    if (detector) { detector.feltTol = t.felt / 100; detector.motionK = t.motion; }
  };
  $('#tuneFelt').oninput = saveTune; $('#tuneMotion').oninput = saveTune;
  $('#menuBtn').onclick = () => { paintAwakeInfo(); $('#menu').classList.remove('hidden'); };
  $('#mClose').onclick = () => $('#menu').classList.add('hidden');
  $('#menu').onclick = e => { if (e.target.id === 'menu') $('#menu').classList.add('hidden'); };
  $('#mUndo').onclick = () => { $('#menu').classList.add('hidden'); undo(); };
  $('#mTeach').onclick = () => {
    $('#menu').classList.add('hidden');
    if (!camOn || !detector || !detector.calib || !detector.calib.felt) { toast('Turn the camera on and set up the table first'); return; }
    openCalibration('teach');
  };
  $('#mNewRack').onclick = () => { $('#menu').classList.add('hidden'); M.rack = generateRack(M.setup.game); M.ext = null; saveMatch(); renderMatch(); showRackBig(); };
  $('#rackBig').onclick = hideRackBig;
  $('#rackSvg').onclick = showRackBig;
  $$('#extRow button').forEach(b => b.addEventListener('click', () => useExtension(Number(b.dataset.i))));
  $$('#extAsk button[data-i]').forEach(b => b.addEventListener('click', () => claimCameraExtension(Number(b.dataset.i))));
  $('#extAskSkip').onclick = () => $('#extAsk').classList.add('hidden');
  $('#mEnd').onclick = () => { $('#menu').classList.add('hidden'); endToSetup(); };
  $('#wRematch').onclick = () => { $('#winner').classList.add('hidden'); setup = { ...M.setup }; newMatch(); };
  $('#wUndo').onclick = undo;
  $('#wNew').onclick = () => { $('#winner').classList.add('hidden'); endToSetup(); };
  setInterval(tick, 40);
  if ('serviceWorker' in navigator && location.protocol !== 'file:' && !window.SIM) navigator.serviceWorker.register('sw.js').catch(() => {});
}

function endToSetup() {
  if (camOn) stopCamera();
  C.state = 'idle';
  $('#match').classList.add('hidden');
  $('#setup').classList.remove('hidden');
  $('#resumeBtn').classList.toggle('hidden', !(M && !M.over));
}

init();

'use strict';
// Beeps via Web Audio (works offline, no sound files).
const Sound = (() => {
  let ctx = null;

  function unlock() {
    try {
      // iOS 17+: play through the silent switch.
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
    } catch (e) { /* ignore */ }
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume();
    // play a silent blip so iOS fully unlocks
    try { tone(440, 0.04, 0, 0.0001); } catch (e) { /* never block a tap on audio */ }
  }

  function tone(freq, dur, when = 0, vol = 0.6, type = 'square') {
    if (!ctx) return;
    dur = Math.max(dur, 0.04);
    const t = ctx.currentTime + when;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.005);
    g.gain.setValueAtTime(vol, t + dur - 0.02);
    g.gain.linearRampToValueAtTime(0, t + dur);
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  return {
    unlock,
    start() { tone(660, 0.09, 0); tone(990, 0.12, 0.11); },     // clock started
    warn() { tone(880, 0.18, 0); },                              // 10 s left
    count() { tone(1175, 0.12, 0); },                            // 5..1
    expired() {                                                  // time expired
      tone(1400, 0.35, 0, 0.7, 'sawtooth');
      tone(700, 0.35, 0.38, 0.7, 'sawtooth');
      tone(1400, 0.35, 0.76, 0.7, 'sawtooth');
      tone(700, 0.6, 1.14, 0.7, 'sawtooth');
    },
    rackOver() { tone(523, 0.15, 0, 0.5, 'triangle'); tone(659, 0.15, 0.16, 0.5, 'triangle'); tone(784, 0.3, 0.32, 0.5, 'triangle'); },
    extension() { tone(523, 0.25, 0, 0.6, 'triangle'); tone(784, 0.4, 0.27, 0.6, 'triangle'); },
    denied() { tone(180, 0.5, 0, 0.6, 'sawtooth'); },
    win() { [523, 659, 784, 1047].forEach((f, i) => tone(f, i === 3 ? 0.6 : 0.18, i * 0.18, 0.5, 'triangle')); },
  };
})();

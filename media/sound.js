/* The site's sound (ZENGERS Digital Services, 2026-12-09): the music and the sound effects, all made in code with
   the Web Audio API (no audio files), and the controls. Built from resources/sound/ by build.py: change it there. */
// The site's music (2026-12-09). Jason's description: chill and groovy but cinematic background music, more electronic;
// one piece for the whole site that sits quietly; made in code (no audio files); it carries on across pages and picks
// up where it left off. Then (the same day): "more groovy and upbeat". On the site in media/sound.js (build.py);
// resources/sound/listen.html plays it alone, render.py writes it to an MP3. The first, slower version is kept in the vault's _to_delete if wanted.
//
// The piece: D minor (dorian, so the G chord is major and bright), 102 bpm, lightly swung sixteenths, a 64-bar loop
// (about 2:31) that plays in this order:
//   intro (4 bars)   pad opening up, hats and shaker, a sub bass; swells into
//   groove (16)      drums, the funk bass line, off-beat piano stabs; a low boom where it lands
//   lift (16)        a second chord run, the lead's motif on a ping-pong echo, open hats on the off-beats, bongos
//   drift (8)        the kick drops out, the pad opens wide, a glass bell; the deepest boom
//   return (20)      everything back, the lead's second motif; the drums stop halfway through the last bar and the
//                    loop swells back into the intro
// Every bar is worked out from its number alone (its small variations come from a seeded random), so the music can
// start at any point and sound the same as if it had played through: that's how it picks up across pages.
//
// ZWDMusic.create(ctx, dest) -> { play(atSeconds), stop(fadeSeconds), position(), part(), playing(), volume(v) }
// ZWDMusic.render(seconds, sampleRate, fromSeconds) -> Promise<AudioBuffer>   (the same music, rendered offline)
(function (root) {
"use strict";
var BPM = 102, SIX = 60 / BPM / 4, BAR = SIX * 16, SWING = 0.1, BARS = 64, LOOP = BARS * BAR;

function mtof(m) { return 440 * Math.pow(2, (m - 69) / 12); }
function rng(seed) { return function () { seed = seed + 0x6D2B79F5 | 0; var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// Chords: b is the bass note, v the voicing the pad and piano play (MIDI numbers).
var CH = {
  Dm9:   { b: 38, v: [53, 57, 60, 64] },
  Dm9C:  { b: 36, v: [53, 57, 60, 64] },
  Bbma9: { b: 34, v: [53, 57, 60, 62] },
  Bbma7: { b: 34, v: [53, 57, 62, 65] },
  Gm9:   { b: 31, v: [53, 57, 58, 62] },
  A13s:  { b: 33, v: [55, 59, 62, 64] },
  A7b9:  { b: 33, v: [55, 58, 61, 64] },
  C69:   { b: 36, v: [55, 57, 62, 64] },
  G13:   { b: 43, v: [53, 59, 62, 64] }
};
var PA = ["Dm9", "G13", "Dm9", "G13", "Bbma9", "C69", "A13s", "A7b9"];
var PB = ["Gm9", "A13s", "Bbma9", "C69", "Dm9", "Dm9C", "Bbma7", "A7b9"];
// [first bar, name, bars, chords]; "home" is the second half of the return, on the first chord run.
var FORM = [[0, "intro", 4, PA], [4, "groove", 16, PA], [20, "lift", 16, PB], [36, "drift", 8, PA],
            [44, "return", 12, PB], [56, "home", 8, PA]];
var START = {}; FORM.forEach(function (f) { START[f[1]] = f[0]; });
var CUT = { groove: 1500, lift: 1900, drift: 2600, "return": 1900, home: 1900 };
var PADV = { intro: 0.9, groove: 0.6, lift: 0.65, drift: 1, "return": 0.65, home: 0.65 };

function where(bar) {
  bar = ((bar % BARS) + BARS) % BARS;
  for (var k = FORM.length - 1; k >= 0; k--) if (bar >= FORM[k][0]) {
    var f = FORM[k], i = bar - f[0];
    return { name: f[1], i: i, len: f[2], chord: f[3][i % f[3].length] };
  }
}

// ------------------------------------------------------------------ the mixing desk, one per play
function makeIR(c) {
  var sr = c.sampleRate, n = Math.floor(sr * 3.4), b = c.createBuffer(2, n, sr);
  for (var ch = 0; ch < 2; ch++) {
    var d = b.getChannelData(ch), lp = 0;
    for (var i = 0; i < n; i++) { lp += ((Math.random() * 2 - 1) * Math.pow(1 - i / n, 3.2) - lp) * 0.28; d[i] = lp; }
  }
  return b;
}
function desk(c, dest) {
  var m = { ctx: c };
  if (!c.__zwdIR) {
    c.__zwdIR = makeIR(c);
    var nb = c.createBuffer(1, c.sampleRate * 2, c.sampleRate), d = nb.getChannelData(0);
    for (var i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    c.__zwdNoise = nb;
  }
  m.nb = c.__zwdNoise;
  function g(v, to) { var x = c.createGain(); x.gain.value = v; if (to) x.connect(to); return x; }
  m.sess = g(0, dest);                                    // this play's fader (fades in and out)
  var comp = c.createDynamicsCompressor();
  comp.threshold.value = -20; comp.knee.value = 12; comp.ratio.value = 3; comp.attack.value = 0.012; comp.release.value = 0.3;
  var warm = c.createBiquadFilter(); warm.type = "highshelf"; warm.frequency.value = 8000; warm.gain.value = -3;
  var lim = c.createDynamicsCompressor();                 // a safety limiter, so nothing ever clips
  lim.threshold.value = -4; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.12;
  warm.connect(comp); comp.connect(lim); lim.connect(m.sess);
  m.mix = g(0.75, warm);
  // reverb (a dark 3.4 s hall, 25 ms pre-delay) and a ping-pong echo of a dotted eighth, both returning to the mix
  m.rev = g(1); var pre = c.createDelay(0.1); pre.delayTime.value = 0.025; var conv = c.createConvolver();
  conv.buffer = c.__zwdIR; m.rev.connect(pre); pre.connect(conv); conv.connect(g(0.5, m.mix));
  m.dly = g(1); var dl = c.createDelay(2), dr = c.createDelay(2), fb = g(0.38), tone = c.createBiquadFilter();
  dl.delayTime.value = dr.delayTime.value = SIX * 3; tone.type = "lowpass"; tone.frequency.value = 2400;
  var pl = c.createStereoPanner(), pr = c.createStereoPanner(); pl.pan.value = -0.7; pr.pan.value = 0.7;
  m.dly.connect(dl); dl.connect(dr); dr.connect(tone); tone.connect(fb); fb.connect(dl);
  var ret = g(0.4, m.mix); dl.connect(pl); dr.connect(pr); pl.connect(ret); pr.connect(ret); ret.connect(m.rev);
  // the buses
  m.drums = g(0.6, m.mix);
  m.duck = g(1, m.mix);                                   // the pad dips under each kick: the groove's breathing
  m.pad = g(0.6, m.duck); g(0.35, m.rev); m.pad.connect(m.rev);
  var sat = c.createWaveShaper(), curve = new Float32Array(1024);
  for (i = 0; i < 1024; i++) { var x = i / 511.5 - 1; curve[i] = Math.tanh(x * 1.8) / Math.tanh(1.8); }
  sat.curve = curve; m.bass = g(0.085); m.bass.connect(sat); sat.connect(m.mix);
  m.keys = g(0.34, m.mix); m.keys.connect(g(0.35, m.rev)); m.keys.connect(g(0.12, m.dly));
  m.lead = g(0.2, m.mix); m.lead.connect(g(0.5, m.dly)); m.lead.connect(g(0.45, m.rev));
  m.fx = g(0.5, m.mix); m.fx.connect(g(0.6, m.rev));
  m.drums.connect(g(0.12, m.rev));
  return m;
}

// ------------------------------------------------------------------ instruments: each plays one sound at time t
function env(m, out, t, a, d, v) {
  var x = m.ctx.createGain(); x.gain.setValueAtTime(0.0001, t); x.gain.linearRampToValueAtTime(v, t + a);
  x.gain.exponentialRampToValueAtTime(0.0001, t + a + d); x.connect(out); return x;
}
function osc(m, type, f, t, stop, to, detune) {
  var o = m.ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(f, t);
  if (detune) o.detune.value = detune; o.connect(to); o.start(t); o.stop(stop); return o;
}
function panned(m, p, to) { var x = m.ctx.createStereoPanner(); x.pan.value = p; x.connect(to); return x; }
// a burst of noise through a filter
function hit(m, t, a, d, v, type, f, q, to, pan) {
  var c = m.ctx, s = c.createBufferSource(), fl = c.createBiquadFilter();
  s.buffer = m.nb; fl.type = type; fl.frequency.value = f; fl.Q.value = q;
  s.connect(fl); fl.connect(env(m, pan ? panned(m, pan, to) : to, t, a, d, v));
  s.start(t, Math.random() * 1.2); s.stop(t + a + d + 0.05);
}
function kick(m, t, v) {
  var c = m.ctx, gk = env(m, m.drums, t, 0.004, 0.5, v), o = osc(m, "sine", 128, t, t + 0.6, gk);
  o.frequency.exponentialRampToValueAtTime(50, t + 0.08); o.frequency.exponentialRampToValueAtTime(41, t + 0.45);
  osc(m, "sine", 96, t, t + 0.2, env(m, m.drums, t, 0.003, 0.12, v * 0.25)); // its second harmonic, so small speakers hear it
  hit(m, t, 0.001, 0.012, v * 0.2, "lowpass", 2600, 0.7, m.drums);
  m.duck.gain.setTargetAtTime(0.35, t, 0.005); m.duck.gain.setTargetAtTime(1, t + 0.06, 0.1);
}
function snare(m, t, v) {
  hit(m, t, 0.002, 0.17, v * 0.5, "bandpass", 1800, 0.9, m.drums, -0.08);
  hit(m, t, 0.001, 0.05, v * 0.2, "highpass", 5200, 0.7, m.drums, -0.08);
  var o = osc(m, "triangle", 205, t, t + 0.15, env(m, m.drums, t, 0.002, 0.08, v * 0.35));
  o.frequency.exponentialRampToValueAtTime(150, t + 0.08);
}
// a clap: three quick bursts and a tail, laid on the backbeat
function clap(m, t, v) {
  [0, 0.011, 0.023].forEach(function (d) { hit(m, t + d, 0.001, 0.012, v * 0.35, "bandpass", 1300, 1.6, m.drums, 0.1); });
  hit(m, t + 0.03, 0.001, 0.14, v * 0.3, "bandpass", 1200, 1.2, m.drums, 0.1);
}
// a bongo: a short sine that drops a little in pitch
function bongo(m, t, v, hi) {
  var f = hi ? 330 : 240, o = osc(m, "sine", f * 1.25, t, t + 0.2, env(m, panned(m, hi ? 0.45 : -0.4, m.drums), t, 0.002, 0.13, v * 0.4));
  o.frequency.exponentialRampToValueAtTime(f, t + 0.03);
}
function hat(m, t, v, open) { hit(m, t, 0.001, open ? 0.16 : 0.03, v * 0.2, "highpass", 7600, 0.5, m.drums, 0.28); }
function shaker(m, t, v) { hit(m, t, 0.014, 0.05, v * 0.11, "bandpass", 6200, 1.3, m.drums, -0.3); }
function bass(m, n, t, d, v) {
  var f = mtof(n), x = m.ctx.createGain(), lp = m.ctx.createBiquadFilter();
  lp.type = "lowpass"; lp.Q.value = 3; lp.frequency.setValueAtTime(1100, t); lp.frequency.exponentialRampToValueAtTime(300, t + 0.12);
  lp.connect(x); x.connect(m.bass);
  x.gain.setValueAtTime(0.0001, t); x.gain.linearRampToValueAtTime(v, t + 0.012);
  x.gain.exponentialRampToValueAtTime(v * 0.6, t + d); x.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.12);
  osc(m, "sine", f, t, t + d + 0.15, lp);
  var h = m.ctx.createGain(); h.gain.value = 0.22; h.connect(lp); osc(m, "triangle", f * 2, t, t + d + 0.15, h);
}
function pad(m, notes, t, dur, cut, v) {
  var c = m.ctx, f = c.createBiquadFilter(), x = c.createGain(), a = 1.3, r = 1.8, end = t + dur + r;
  f.type = "lowpass"; f.Q.value = 0.9; f.frequency.setValueAtTime(cut, t); f.frequency.linearRampToValueAtTime(cut * 1.3, t + dur);
  var lfo = c.createOscillator(), depth = c.createGain(); lfo.frequency.value = 0.09; depth.gain.value = cut * 0.22;
  lfo.connect(depth); depth.connect(f.frequency); lfo.start(t); lfo.stop(end);
  x.gain.setValueAtTime(0.0001, t); x.gain.linearRampToValueAtTime(v, t + a); x.gain.setValueAtTime(v, t + dur);
  x.gain.linearRampToValueAtTime(0.0001, end); f.connect(x); x.connect(m.pad);
  notes.forEach(function (n, i) {
    [-9, 9].forEach(function (dt, j) {
      var vg = c.createGain(); vg.gain.value = 0.05; vg.connect(panned(m, j ? 0.55 : -0.55, f));
      osc(m, "sawtooth", mtof(n), t, end + 0.05, vg, dt + i * 1.7);
    });
  });
  var sub = c.createGain(); sub.gain.value = 0.06; sub.connect(f); osc(m, "triangle", mtof(notes[0] - 12), t, end + 0.05, sub);
}
// an electric piano: one sine bending another (FM), with a short bright tine on top
function ep(m, n, t, d, v, pan) {
  var c = m.ctx, f = mtof(n), out = panned(m, pan, m.keys), x = c.createGain();
  x.gain.setValueAtTime(0.0001, t); x.gain.linearRampToValueAtTime(v, t + 0.005);
  x.gain.exponentialRampToValueAtTime(v * 0.35, t + 0.45); x.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.18);
  x.connect(out);
  var car = osc(m, "sine", f, t, t + d + 0.45, x), mod = c.createOscillator(), mi = c.createGain();
  mod.frequency.value = f; mi.gain.setValueAtTime(f * 1.3, t); mi.gain.exponentialRampToValueAtTime(f * 0.12, t + 0.5);
  mod.connect(mi); mi.connect(car.frequency); mod.start(t); mod.stop(t + d + 0.45);
  osc(m, "sine", f * 4, t, t + 0.15, env(m, out, t, 0.002, 0.09, v * 0.07));
}
function pluck(m, n, t, d, v) {
  var c = m.ctx, f = mtof(n), lp = c.createBiquadFilter(), x = env(m, m.lead, t, 0.004, d + 0.25, v);
  lp.type = "lowpass"; lp.Q.value = 2; lp.frequency.setValueAtTime(3200, t); lp.frequency.exponentialRampToValueAtTime(700, t + 0.3);
  lp.connect(x); osc(m, "triangle", f, t, t + d + 0.35, lp);
  var sq = c.createGain(); sq.gain.value = 0.18; sq.connect(lp); osc(m, "square", f, t, t + d + 0.35, sq, 6);
}
function bell(m, n, t, v) {
  var f = mtof(n), out = panned(m, 0.2, m.lead);
  osc(m, "sine", f, t, t + 3.2, env(m, out, t, 0.004, 3, v));
  osc(m, "sine", f * 2.76, t, t + 0.8, env(m, out, t, 0.002, 0.6, v * 0.18));
  osc(m, "sine", f * 5.4, t, t + 0.3, env(m, out, t, 0.002, 0.18, v * 0.06));
}
// the cinematic low hit where a section lands
function boom(m, t, v) {
  var o = osc(m, "sine", 64, t, t + 4, env(m, m.fx, t, 0.01, 3.6, v));
  o.frequency.exponentialRampToValueAtTime(29, t + 2);
  hit(m, t, 0.005, 2.2, v * 0.45, "lowpass", 170, 0.8, m.fx);
  hit(m, t, 0.01, 1.4, v * 0.08, "bandpass", 900, 0.6, m.fx, 0.3);
}
// a swell of air rising into the next section, cut on the downbeat
function swell(m, tEnd, dur, v) {
  var c = m.ctx, s = c.createBufferSource(), fl = c.createBiquadFilter(), x = c.createGain(), t = tEnd - dur;
  s.buffer = m.nb; s.loop = true; fl.type = "bandpass"; fl.Q.value = 1.4;
  fl.frequency.setValueAtTime(350, t); fl.frequency.exponentialRampToValueAtTime(4200, tEnd);
  x.gain.setValueAtTime(0.0001, t); x.gain.exponentialRampToValueAtTime(v, tEnd - 0.02); x.gain.linearRampToValueAtTime(0.0001, tEnd + 0.03);
  s.connect(fl); fl.connect(x); x.connect(m.fx); s.start(t); s.stop(tEnd + 0.1);
}

// ------------------------------------------------------------------ the parts, bar by bar
// the bass: [step, interval above the chord's bass note, length in steps, loudness]; sixteenth-note funk with octave pops
var BASS = [[[0, 0, 2, 1], [3, 0, 1, 0.5], [4, 12, 1, 0.75], [6, 0, 1, 0.6], [8, 7, 2, 0.85], [11, 0, 1, 0.55], [12, 12, 1, 0.8], [14, 7, 1, 0.6], [15, 0, 1, 0.45]],
            [[0, 0, 3, 1], [3, 12, 1, 0.7], [5, 0, 1, 0.5], [6, 0, 1, 0.7], [8, 0, 1, 0.6], [9, 12, 1, 0.75], [10, 7, 2, 0.8], [13, 0, 1, 0.5], [14, 12, 2, 0.7]]];
// the piano's stabs: [step, loudness, length]; mostly on the off-beats
var KEYS = [[[2, 0.6, 1], [6, 0.55, 1], [10, 0.6, 1], [14, 0.5, 1]], [[0, 0.7, 2], [3, 0.5, 1], [6, 0.6, 2], [10, 0.55, 1], [11, 0.5, 2]],
            [[2, 0.6, 2], [7, 0.5, 1], [10, 0.6, 2], [13, 0.45, 1]]];
// the lead plays the chord's own notes an octave up: [step, which note (0-3), length]; one motif per two bars
var LEAD = { lift: [[[0, 2, 3], [3, 3, 2], [6, 1, 6], [12, 0, 2], [14, 1, 2]], [[2, 2, 2], [4, 3, 4], [10, 2, 2], [12, 1, 4]]],
             ret:  [[[0, 3, 2], [2, 2, 2], [4, 1, 4], [10, 0, 2], [12, 1, 2], [14, 2, 2]], [[0, 3, 6], [8, 2, 2], [10, 1, 6]]] };

function scheduleBar(m, absBar, tBar, from, first) {
  var bar = ((absBar % BARS) + BARS) % BARS, W = where(bar), ch = CH[W.chord], r = rng(bar * 7919 + 17);
  var name = W.name, last = W.i === W.len - 1, full = name === "groove" || name === "lift" || name === "return" || name === "home";
  function T(st) { return tBar + st * SIX + (st & 1 ? SWING * SIX : 0); }
  // pad: a new chord, or the first bar played
  if (first || W.chord !== where(bar - 1).chord || W.i === 0) {
    var run = 1; while (W.i + run < W.len && where(bar + run).chord === W.chord) run++;
    var cut = name === "intro" ? 500 + W.i * 300 : CUT[name];
    pad(m, ch.v, T(from), run * BAR - from * SIX, cut, PADV[name]);
  }
  // section landings
  if (from === 0) {
    if (bar === START.groove || bar === START["return"]) boom(m, tBar, 0.9);
    if (bar === START.drift) boom(m, tBar, 1.15);
    if (bar === START.lift) boom(m, tBar, 0.5);
  }
  if (bar === START.groove - 2 || bar === START["return"] - 2) swell(m, tBar + 2 * BAR, 2 * BAR - from * SIX, 0.16);
  if (bar === START.lift - 1 || bar === START.drift - 1 || bar === BARS - 1) swell(m, tBar + BAR, BAR - from * SIX, 0.11);
  // bass
  if (full) {
    var pat = BASS[r() < 0.6 ? 0 : 1];
    pat.forEach(function (n) { if (n[0] >= from) bass(m, ch.b + n[1], T(n[0]), n[2] * SIX, n[3] * 0.9); });
  } else if ((name === "intro" && W.i >= 2) || name === "drift") {   // held notes, pushed on the last eighth
    if (from === 0) bass(m, ch.b, tBar, SIX * 10, 0.8);
    if (from <= 14) bass(m, ch.b + 12, T(14), SIX * 2, 0.55);
  }
  // piano
  var kp = name === "intro" ? (W.i >= 1 ? KEYS[0] : []) : name === "drift" ? [[0, 0.45, 12]] : KEYS[Math.floor(r() * 3)];
  var voice = ch.v.slice(); if (full && r() < 0.3) voice.pop();
  kp.forEach(function (k) {
    if (k[0] < from) return;
    voice.forEach(function (n, i) { ep(m, n, T(k[0]) + i * 0.009, k[2] * SIX, k[1] * 0.5, -0.25 + i * 0.17); });
  });
  // lead
  if (name === "lift" || name === "return" || name === "home") {
    var mot = LEAD[name === "lift" ? "lift" : "ret"][W.i % 2], tones = ch.v.map(function (n) { return n + 12; });
    mot.forEach(function (n) { if (n[0] >= from) pluck(m, tones[n[1]], T(n[0]), n[2] * SIX, 0.55); });
  }
  if (name === "drift") {
    [[0, 3, 0.5], [8, 1, 0.35], [12, 2, 0.22]].forEach(function (n) { if (n[0] >= from) bell(m, ch.v[n[1]] + 12, T(n[0]), n[2]); });
  }
  // drums
  for (var st = from; st < 16; st++) {
    var t = T(st), stopHalf = bar === BARS - 1 && st >= 8, rr = r();
    if (full && !stopHalf) {
      var fill = last && st >= 8, bright = name !== "groove";
      if (st === 0 || (st === 8 && !fill)) kick(m, t, st ? 0.85 : 0.95);
      else if (st === 10 && !fill && rr < 0.55) kick(m, t, 0.65);
      else if (st === 3 && rr < 0.3) kick(m, t, 0.45);
      else if (st === 15 && !fill && rr < 0.2) kick(m, t, 0.45);
      if (st === 4 || st === 12) { snare(m, t, 0.85); clap(m, t, 0.9); }
      else if (fill && st >= 12) snare(m, t, 0.3 + (st - 12) * 0.12);
      else if ((st === 7 || st === 9 || st === 14) && rr < 0.25) snare(m, t, 0.2);
      if (bright && st % 4 === 2) hat(m, t, 0.5, true);                 // open hats on the off-beats
      else hat(m, t, st % 4 === 2 ? 0.85 : st % 2 ? 0.35 : 0.55);
      shaker(m, t, [0.5, 0.25, 0.4, 0.3][st % 4]);
      if (bright && [3, 6, 11, 14].indexOf(st) >= 0 && rr < 0.7) bongo(m, t, st === 6 || st === 14 ? 0.7 : 0.5, st > 8);
    } else if (name === "intro" || name === "drift") {
      var lv = name === "drift" ? 1.2 : 0.7 + W.i * 0.15;
      shaker(m, t, [0.7, 0.3, 0.5, 0.3][st % 4] * lv);
      if (st % 2 === 0) hat(m, t, (st % 4 === 2 ? 0.8 : 0.45) * lv);
      if (name === "drift" && (st === 4 || st === 12)) clap(m, t, 0.65);
    }
  }
}

// ------------------------------------------------------------------ playing it live
function create(ctx, dest) {
  var m = null, origin = 0, nextBar = 0, timer = 0, vol = 1, on = false;
  function pump() {
    while (origin + nextBar * BAR < ctx.currentTime + 2.2) { scheduleBar(m, nextBar, origin + nextBar * BAR, 0, false); nextBar++; }
  }
  return {
    play: function (at) {
      if (on) return;
      at = ((at || 0) % LOOP + LOOP) % LOOP;
      m = desk(ctx, dest); on = true;
      var step = Math.ceil(at / SIX - 1e-6), t0 = ctx.currentTime + 0.08;
      origin = t0 - step * SIX; nextBar = Math.floor(step / 16);
      scheduleBar(m, nextBar, origin + nextBar * BAR, step % 16, true); nextBar++;
      m.sess.gain.setValueAtTime(0, t0); m.sess.gain.linearRampToValueAtTime(vol, t0 + 1.6);
      pump(); timer = setInterval(pump, 200);
    },
    stop: function (fade) {
      if (!on) return;
      on = false; clearInterval(timer);
      var old = m, t = ctx.currentTime, f = fade == null ? 1.2 : fade;
      old.sess.gain.cancelScheduledValues(t); old.sess.gain.setValueAtTime(old.sess.gain.value, t);
      old.sess.gain.linearRampToValueAtTime(0, t + f);
      setTimeout(function () { old.sess.disconnect(); }, f * 1000 + 100);
    },
    position: function () { return on ? (((ctx.currentTime - origin) % LOOP) + LOOP) % LOOP : null; },
    part: function () { var p = this.position(); return p == null ? null : where(Math.floor(p / BAR)).name; },
    playing: function () { return on; },
    volume: function (v) {
      vol = v; if (!on) return;
      var t = ctx.currentTime; m.sess.gain.cancelScheduledValues(t); m.sess.gain.setTargetAtTime(v, t, 0.08);
    }
  };
}

// ------------------------------------------------------------------ rendering it to a file
function render(seconds, sr, from, only) {
  sr = sr || 44100; from = from || 0;
  var c = new OfflineAudioContext(2, Math.ceil(seconds * sr), sr), m = desk(c, c.destination);
  m.sess.gain.value = 1;
  if (only) ["drums", "pad", "bass", "keys", "lead", "fx"].forEach(function (k) { if (k !== only) m[k].gain.value = 0; }); // one part alone, to check the mix
  var step = Math.ceil(from / SIX - 1e-6), origin = -step * SIX, b = Math.floor(step / 16);
  scheduleBar(m, b, origin + b * BAR, step % 16, true);
  for (b++; origin + b * BAR < seconds; b++) scheduleBar(m, b, origin + b * BAR, 0, false);
  return c.startRendering();
}

root.ZWDMusic = { BPM: BPM, BAR: BAR, LOOP: LOOP, FORM: FORM.map(function (f) { return { bar: f[0], name: f[1], at: f[0] * BAR }; }),
                  create: create, render: render };
})(typeof window !== "undefined" ? window : this);

// The site's sound effects (2026-12-09), all made in code like the music (zwd-music.js). Jason's choices:
//   - cinematic; the big moments clearly louder than the music, the small sounds quieter;
//   - after "Start the experience": a deep hit on the press, a fast shimmer of digital ticks as the digits spread, an
//     airy whoosh as the plexus opens (the music fades in on it); the opening's screens before the button stay silent;
//   - the flights (down over Nashville, into and out of a house, house to house, the turn down to the pond): wind
//     rushing past, rising and falling with the camera's speed;
//   - About us: only the actions, the puzzle's last piece clicking in and the arrow hitting the bullseye;
//   - the pond: real water, small bubbles when stirred (no lapping noise: it sounded like wind), a plop when the water is clicked, a droplet for each key typed, the
//     odd drop falling, a splash when the message is sent.
// On the site in media/sound.js (build.py, with controller.js); resources/sound/effects.html plays them over the music.
//
// ZWDSfx.create(ctx, dest) -> { start(), wind(speed 0-1), puzzle(), arrow(flySeconds), stir(speed 0-1), plop(),
//                               drop(), drip(), splash(), volume(v) }
// Every one-shot takes an optional time `at` (the context's clock) so it can be rendered offline as well as live.
(function (root) {
"use strict";

function makeIR(c, secs, decay) {
  var sr = c.sampleRate, n = Math.floor(sr * secs), b = c.createBuffer(2, n, sr);
  for (var ch = 0; ch < 2; ch++) {
    var d = b.getChannelData(ch), lp = 0;
    for (var i = 0; i < n; i++) { lp += ((Math.random() * 2 - 1) * Math.pow(1 - i / n, decay) - lp) * 0.35; d[i] = lp; }
  }
  return b;
}
function rnd(a, b) { return a + Math.random() * (b - a); }

function create(c, dest) {
  if (!c.__zwdNoise) {
    var nb = c.createBuffer(1, c.sampleRate * 2, c.sampleRate), nd = nb.getChannelData(0);
    for (var i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
    c.__zwdNoise = nb;
  }
  var NB = c.__zwdNoise;
  function g(v, to) { var x = c.createGain(); x.gain.value = v; if (to) x.connect(to); return x; }
  // the desk: a fader, a limiter, a cinematic hall, and three levels (the big moments, the About us actions, the pond)
  var out = g(1, dest), lim = c.createDynamicsCompressor();
  lim.threshold.value = -6; lim.knee.value = 2; lim.ratio.value = 12; lim.attack.value = 0.002; lim.release.value = 0.15;
  lim.connect(out);
  var mix = g(1, lim), rev = g(1), conv = c.createConvolver();
  conv.buffer = makeIR(c, 2.8, 3); rev.connect(conv); conv.connect(g(0.45, mix));
  var big = g(1, mix), mid = g(0.75, mix), small = g(0.4, mix);

  function now(at) { return at == null ? c.currentTime + 0.01 : at; }
  function env(to, t, a, d, v) {
    var x = c.createGain(); x.gain.setValueAtTime(0.0001, t); x.gain.linearRampToValueAtTime(v, t + a);
    x.gain.exponentialRampToValueAtTime(0.0001, t + a + d); x.connect(to); return x;
  }
  function osc(type, f, t, stop, to) { var o = c.createOscillator(); o.type = type; o.frequency.setValueAtTime(f, t); o.connect(to); o.start(t); o.stop(stop); return o; }
  function pan(p, to) { var x = c.createStereoPanner(); x.pan.value = p; x.connect(to); return x; }
  function send(to, amount) { var x = g(amount, rev); to.connect(x); return to; }
  function noise(t, a, d, v, type, f, q, to) {
    var s = c.createBufferSource(), fl = c.createBiquadFilter();
    s.buffer = NB; fl.type = type; fl.frequency.value = f; fl.Q.value = q;
    s.connect(fl); fl.connect(env(to, t, a, d, v)); s.start(t, Math.random() * 1.5); s.stop(t + a + d + 0.05);
    return fl;
  }
  function boomAt(t, v, to) {
    var o = osc("sine", 74, t, t + 3.4, env(to, t, 0.006, 3, v)); o.frequency.exponentialRampToValueAtTime(30, t + 1.6);
    var p = osc("sine", 150, t, t + 0.5, env(to, t, 0.003, 0.35, v * 0.45)); p.frequency.exponentialRampToValueAtTime(62, t + 0.3);
    noise(t, 0.001, 0.012, v * 0.35, "lowpass", 3500, 0.7, to);
    noise(t, 0.004, 1.8, v * 0.5, "lowpass", 160, 0.8, to);
  }
  // a band of noise that sweeps up (and down again if `fall`), swelling in and out: a whoosh
  function whoosh(t, dur, v, f0, f1, p0, p1, to, peakAt) {
    var s = c.createBufferSource(), fl = c.createBiquadFilter(), x = c.createGain(), pn = c.createStereoPanner(), pk = t + dur * (peakAt || 0.55);
    s.buffer = NB; s.loop = true; fl.type = "bandpass"; fl.Q.value = 1.1;
    fl.frequency.setValueAtTime(f0, t); fl.frequency.exponentialRampToValueAtTime(f1, pk); fl.frequency.exponentialRampToValueAtTime(f0 * 1.4, t + dur);
    x.gain.setValueAtTime(0.0001, t); x.gain.exponentialRampToValueAtTime(v, pk); x.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    pn.pan.setValueAtTime(p0, t); pn.pan.linearRampToValueAtTime(p1, t + dur);
    s.connect(fl); fl.connect(x); x.connect(pn); pn.connect(to); s.start(t, Math.random()); s.stop(t + dur + 0.05);
  }

  // ---------------------------------------------------------------- after "Start the experience"
  // The decode crosses the screen in 0.76 s (CFG.decode) and the plexus opens from about 0.9 s.
  function start(at) {
    var t = now(at), lv = g(0.3, big), b = send(g(1, lv), 0.5);
    boomAt(t, 0.95, b);
    var tk = send(g(1, lv), 0.35);
    for (var k = 0; k < 46; k++) {                      // the digits: ticks, thickest as the decode sweeps across
      var u = k / 45, tt = t + 0.04 + 0.78 * Math.pow(u, 0.85) + rnd(-0.012, 0.012);
      var f = rnd(1800, 3200) * (1 + u * 1.2), v = 0.05 + 0.07 * Math.sin(Math.PI * Math.min(1, u * 1.1));
      osc(k % 3 ? "sine" : "square", f, tt, tt + 0.05, env(pan(rnd(-0.8, 0.8), tk), tt, 0.001, rnd(0.012, 0.03), k % 3 ? v : v * 0.4));
    }
    noise(t + 0.03, 0.25, 0.6, 0.06, "highpass", 6500, 0.7, tk); // a fine hiss under the ticks
    var w = send(g(1, lv), 0.55);                       // the plexus opening outward: two whooshes parting left and right
    whoosh(t + 0.8, 1.9, 0.32, 260, 2600, 0, -0.75, w, 0.4);
    whoosh(t + 0.85, 1.9, 0.32, 300, 3000, 0, 0.75, w, 0.42);
    whoosh(t + 0.8, 1.6, 0.05, 4000, 9000, 0, 0, w, 0.35);
  }

  // ---------------------------------------------------------------- the flights: wind that follows the camera's speed
  var W = null;
  function windGraph(t) {
    W = { body: [], stopAt: 0 };
    var bus = send(g(0.6, big), 0.15);
    [-0.6, 0.6].forEach(function (p) {
      var s = c.createBufferSource(), fl = c.createBiquadFilter(), x = g(0), lfo = c.createOscillator(), ld = g(0);
      s.buffer = NB; s.loop = true; s.playbackRate.value = p < 0 ? 0.97 : 1.03;
      fl.type = "bandpass"; fl.Q.value = 0.8; fl.frequency.value = 400;
      lfo.frequency.value = p < 0 ? 0.31 : 0.43; lfo.connect(ld); ld.connect(fl.frequency);   // gusts
      s.connect(fl); fl.connect(x); x.connect(pan(p, bus)); s.start(t, Math.random()); lfo.start(t);
      W.body.push({ src: s, f: fl, x: x, ld: ld, lfo: lfo });
    });
    var r = c.createBufferSource(), rl = c.createBiquadFilter(); r.buffer = NB; r.loop = true; r.playbackRate.value = 0.5;
    rl.type = "lowpass"; rl.frequency.value = 130; W.rx = g(0); r.connect(rl); rl.connect(W.rx); W.rx.connect(bus); r.start(t);
    var h = c.createBufferSource(), hl = c.createBiquadFilter(); h.buffer = NB; h.loop = true;
    hl.type = "bandpass"; hl.Q.value = 7; hl.frequency.value = 1200; W.hx = g(0); W.hf = hl; h.connect(hl); hl.connect(W.hx); W.hx.connect(pan(0.2, bus)); h.start(t);
    W.srcs = W.body.map(function (b) { return b.src; }).concat(W.body.map(function (b) { return b.lfo; }), [r, h]);
  }
  function wind(v, at) {
    var t = now(at); v = v > 0 ? Math.min(1, v) : 0;   // (anything not a number is calm)
    if (!W) { if (v < 0.01) return; windGraph(t); }
    W.body.forEach(function (b) {
      b.x.gain.setTargetAtTime(0.5 * Math.pow(v, 1.4), t, 0.12);
      b.f.frequency.setTargetAtTime(280 + 1700 * v, t, 0.15); b.ld.gain.setTargetAtTime(120 + 500 * v, t, 0.2);
    });
    W.rx.gain.setTargetAtTime(0.9 * v * v, t, 0.15);
    W.hx.gain.setTargetAtTime(0.18 * v * v, t, 0.2); W.hf.frequency.setTargetAtTime(800 + 1400 * v, t, 0.25);
    if (v < 0.01) {                                       // calm: let it fade, then stop it so it costs nothing
      if (!W.stopAt) { var w = W; W.stopAt = t + 1.6; w.srcs.forEach(function (s) { s.stop(t + 1.6); }); setTimeout(function () { if (W === w) W = null; }, 1700); }
    } else if (W.stopAt) { W = null; wind(v, at); }
  }

  // ---------------------------------------------------------------- About us: the puzzle piece and the arrow
  function puzzle(at) {                                  // the last piece clicking into place (PUZZLE.timing.flash, 1.98 s)
    var t = now(at), b = send(g(0.6, mid), 0.35);
    noise(t, 0.0005, 0.012, 0.5, "highpass", 1800, 0.7, b);
    osc("sine", 430, t, t + 0.12, env(b, t, 0.001, 0.07, 0.35)).frequency.exponentialRampToValueAtTime(380, t + 0.06);
    var o = osc("sine", 115, t, t + 0.4, env(b, t, 0.002, 0.3, 0.85)); o.frequency.exponentialRampToValueAtTime(52, t + 0.25);
    osc("sine", 2700, t, t + 0.12, env(b, t, 0.001, 0.09, 0.04));
  }
  function arrow(fly, at) {                              // the arrow streaking in (TARGET.timing.fly, 0.32 s) and the hit
    var t = now(at), d = fly == null ? 0.32 : fly, h = t + d, b = send(g(0.36, mid), 0.4);
    whoosh(t - 0.05, d + 0.08, 0.28, 700, 4200, 0.85, 0, b, 0.95);
    boomAt(h, 0.85, b);
    noise(h, 0.001, 0.09, 0.45, "bandpass", 1500, 1, b);   // the crack
    noise(h, 0.003, 0.3, 0.35, "lowpass", 420, 0.8, b);     // the thud
    var q = c.createGain(), lfo = c.createOscillator(), ld = g(0.5);   // the arrow quivering in the bullseye
    q.gain.value = 0.5; lfo.frequency.value = 21; lfo.connect(ld); ld.connect(q.gain); lfo.start(h); lfo.stop(h + 0.9);
    q.connect(env(b, h, 0.004, 0.75, 0.22)); osc("triangle", 92, h, h + 0.9, q);
  }

  // ---------------------------------------------------------------- the pond: real water
  // a water drop is a small bubble ringing, its pitch rising fast as it closes
  function bubble(t, f, v, d, to) {
    var o = osc("sine", f, t, t + d + 0.05, env(to, t, 0.002, d, v));
    o.frequency.exponentialRampToValueAtTime(f * rnd(1.6, 2.2), t + d * 0.8);
  }
  function drop(at) {                                    // one key typed
    var t = now(at), b = send(g(1.8, small), 0.2);
    bubble(t, rnd(900, 1600), 0.35, rnd(0.045, 0.07), pan(rnd(-0.3, 0.3), b));
    noise(t, 0.0005, 0.004, 0.08, "highpass", 3500, 0.7, b);
  }
  function drip(at) {                                    // a drop falling on its own, further off
    var t = now(at), b = send(g(0.6, small), 0.5);
    bubble(t, rnd(700, 1200), 0.3, rnd(0.06, 0.09), pan(rnd(-0.6, 0.6), b));
  }
  function plop(at) {                                    // a click on the water
    var t = now(at), b = send(g(1, small), 0.3), p = pan(rnd(-0.2, 0.2), b);
    bubble(t, rnd(320, 480), 0.6, 0.13, p);
    noise(t, 0.002, 0.12, 0.12, "bandpass", 1400, 0.8, p);
    bubble(t + rnd(0.06, 0.1), rnd(1100, 1600), 0.18, 0.05, p);
  }
  function splash(at) {                                  // the message sent
    var t = now(at), b = send(g(1.05, small), 0.35);
    var o = osc("sine", 140, t, t + 0.35, env(b, t, 0.004, 0.25, 0.5)); o.frequency.exponentialRampToValueAtTime(60, t + 0.22);
    noise(t, 0.008, 0.5, 0.45, "bandpass", 900, 0.6, b);
    noise(t, 0.004, 0.35, 0.22, "highpass", 3000, 0.7, b);
    for (var k = 0; k < 16; k++) {                       // the water falling back
      var tt = t + 0.15 + Math.pow(Math.random(), 1.4) * 1.1;
      bubble(tt, rnd(700, 2200), 0.25 * (1 - (tt - t) / 1.4), rnd(0.03, 0.07), pan(rnd(-0.7, 0.7), b));
    }
  }
  // stirring: small bubbles, more as it's stirred faster (Jason, 2026-12-09: the low lapping noise under them sounded
  // like wind, and it's gone; the site only calls this while the pointer is over the water itself)
  function stir(v, at) {
    var t = now(at); v = v > 0 ? Math.min(1, v) : 0;
    if (v > 0.03 && Math.random() < v * 0.18) bubble(t, rnd(500, 1300), 0.12 * (0.4 + v), rnd(0.03, 0.06), pan(rnd(-0.5, 0.5), send(g(1, small), 0.25)));
  }

  return { start: start, wind: wind, puzzle: puzzle, arrow: arrow, stir: stir, plop: plop, drop: drop, drip: drip, splash: splash,
           volume: function (v) { out.gain.setTargetAtTime(v, c.currentTime, 0.05); } };
}

root.ZWDSfx = { create: create };
})(typeof window !== "undefined" ? window : this);

// ---------------------------------------------------------------- the site's sound: when it plays, and its controls
// (2026-12-09, Jason). One piece of music for the whole site, quiet behind the page, carrying on across pages from where
// it left off; the sound effects with it. The opening's screens are silent; "Start the experience" starts it. Where the
// opening doesn't play, the visitor is asked once ("Play the site's music and sound?") and the answer is remembered.
// The speaker button: beside Menu on computers and tablets, the first row of the menu on phones (no room beside it).
// Browsers only let sound start from a click, tap or key, so with sound on, a new page picks up the music at the first
// one. It stops while the tab is hidden. Remembered in the visitor's browser: zwd-sound ("on" or "off") and
// zwd-music-at (where the music was, in seconds).
// The other scripts call window.__zwdSound: experience() (the opening's Start button), wind(speed) (the street's
// flights), stir(speed), plop(), drop(), drip(), splash() (the pond and the form), puzzle(delay), arrow(delay, fly)
// (About us); state() shows where it is.
(function () {
"use strict";
var AC = window.AudioContext || window.webkitAudioContext;
if (!AC || !window.ZWDMusic || !window.ZWDSfx || !document.querySelector(".site-header")) return;
var KEY = "zwd-sound", POS = "zwd-music-at", ASKED = "zwd-sound-asked";
var MUSIC = 0.2, FX = 1;                                  // the music sits quietly; the effects' own levels are set against it
function get(k, s) { try { return (s ? sessionStorage : localStorage).getItem(k); } catch (e) { return null; } }
function put(k, v, s) { try { (s ? sessionStorage : localStorage).setItem(k, v); } catch (e) {} }
var pref = get(KEY); if (pref !== "on" && pref !== "off") pref = null;
var root = document.documentElement, ctx = null, music = null, sfx = null, hiddenStop = false;

function audio() {
  if (!ctx) {
    try { ctx = new AC(); } catch (e) { return false; }
    music = ZWDMusic.create(ctx, ctx.destination); music.volume(MUSIC);
    sfx = ZWDSfx.create(ctx, ctx.destination); sfx.volume(FX);
  }
  if (ctx.state !== "running") { try { ctx.resume(); } catch (e) {} }
  return true;
}
function live() { return pref === "on" && !!ctx && ctx.state === "running"; }
function playing() { return !!music && music.playing(); }
function savePos() { if (playing()) put(POS, music.position().toFixed(2)); }
function playMusic() { if (pref !== "on" || document.hidden || !audio() || playing()) return; music.play(+get(POS) || 0); paint(); }
function stopMusic(fade) { if (playing()) { savePos(); music.stop(fade == null ? 1 : fade); } if (sfx) { sfx.wind(0); sfx.stir(0); } paint(); }

// ---------- the first click, tap or key on a page picks the music up again ----------
var armed = false, GEST = ["pointerdown", "keydown", "touchend"];
function arm() { if (armed || pref !== "on" || playing()) return; armed = true; GEST.forEach(function (t) { addEventListener(t, onGesture, true); }); }
function disarm() { armed = false; GEST.forEach(function (t) { removeEventListener(t, onGesture, true); }); }
function onGesture(e) {
  if (root.classList.contains("intro-on")) return;                  // the opening stays silent until its button
  if (e.target && e.target.closest && e.target.closest(".snd-toggle, .snd-ask")) return;   // those decide for themselves
  disarm(); audio(); playMusic();
}

// ---------- the controls ----------
var ICON = '<svg class="snd-ic" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><g class="snd-on"><path d="M15.5 9a4.2 4.2 0 0 1 0 6"/><path d="M18 6.5a7.8 7.8 0 0 1 0 11"/></g>' +
  '<g class="snd-off"><path d="M16 9.5l5 5"/><path d="M21 9.5l-5 5"/></g></svg>';
var CSS = [
  ".site-header .snd-btn{order:3;flex:none;display:inline-flex;align-items:center;justify-content:center;width:46px;height:46px;padding:0;border-radius:999px;background:rgba(248,249,246,.74);border:1px solid rgba(255,255,255,.8);-webkit-backdrop-filter:blur(14px) saturate(1.4);backdrop-filter:blur(14px) saturate(1.4);box-shadow:inset 0 1px 0 rgba(255,255,255,.95),0 6px 20px rgba(14,24,34,.18);color:var(--text);cursor:pointer;pointer-events:auto}",
  ".site-header .snd-btn:hover{background:rgba(255,255,255,.9)}",
  ".snd-ic{flex:none;width:20px;height:20px}",
  ".snd-toggle .snd-off,.snd-toggle[aria-pressed=\"false\"] .snd-on{display:none}",
  ".snd-toggle[aria-pressed=\"false\"] .snd-off{display:inline}",
  ".snd-ask .snd-off{display:none}",
  ".site-header .nav .snd-row{display:none}",
  "@media (max-width:520px){.site-header .snd-btn{display:none}",
  " .site-header .nav .snd-row{display:flex;align-items:center;gap:10px;width:100%;min-height:48px;padding:12px 2px;margin:0;border:0;border-bottom:1px solid rgba(204,212,210,.7);background:none;color:var(--text);font:600 var(--fs-lg,17px) var(--body);text-align:left;cursor:pointer}}",
  ".snd-ask{position:fixed;z-index:51;top:calc(env(safe-area-inset-top,0px) + var(--header-h,64px) + 4px);right:var(--gutter,16px);width:min(300px,calc(100vw - 32px));padding:14px 16px 16px;border-radius:20px;background:rgba(248,249,246,.92);border:1px solid rgba(255,255,255,.85);-webkit-backdrop-filter:blur(18px) saturate(1.4);backdrop-filter:blur(18px) saturate(1.4);box-shadow:0 18px 44px rgba(14,24,34,.24);color:var(--text);font:var(--fs-md,15px)/1.4 var(--body);opacity:0;transform:translateY(-6px);transition:opacity .22s ease-out,transform .22s ease-out}",
  ".snd-ask.is-in{opacity:1;transform:none}",
  ".snd-ask p{margin:0 0 12px;font-weight:600;display:flex;align-items:center;gap:8px}",
  ".snd-ask .snd-pick{display:flex;gap:8px}",
  ".snd-ask button{flex:1;min-height:44px;border-radius:999px;font:600 var(--fs-md,15px) var(--body);cursor:pointer;border:1px solid rgba(14,24,34,.18);background:rgba(255,255,255,.7);color:var(--text)}",
  ".snd-ask .snd-yes{background:var(--lamp,#CA8A04);border-color:var(--lamp,#CA8A04);color:var(--ink,#0E1822)}",
  // on a phone, a slim bar at the bottom instead, clear of the headings and "Back to the street"; the buttons that live down there move up over it
  "@media (max-width:620px){.snd-ask{top:auto;bottom:calc(env(safe-area-inset-bottom,0px) + 10px);left:12px;right:12px;width:auto;display:flex;align-items:center;gap:10px;padding:6px 6px 6px 16px;border-radius:999px;transform:translateY(8px)}",
  " .snd-ask p{flex:1;margin:0;font-size:var(--fs-sm,13.5px);line-height:1.25;text-wrap:balance}.snd-ask p .snd-ic{display:none}",
  " .snd-ask .snd-pick{flex:none;gap:6px}.snd-ask button{flex:none;padding:0 13px;font-size:var(--fs-sm,13.5px);white-space:nowrap}",
  " html.snd-asking .skip-film,html.snd-asking .ab-skip,html.snd-asking .ab-glassctl,html.snd-asking .st-pager{translate:0 -62px}}",
  "@media (prefers-reduced-motion:reduce){.snd-ask{transition:none}}"
].join("\n");
var toggles = [];
function paint() { var on = pref === "on" && playing(); toggles.forEach(function (b) { b.setAttribute("aria-pressed", on ? "true" : "false"); }); }
function toggle() {
  if (pref === "on" && playing()) setPref("off");
  else setPref("on");
}
function setPref(p) {
  pref = p; put(KEY, p); hideAsk();
  if (p === "on") { disarm(); audio(); playMusic(); setTimeout(paint, 60); } else stopMusic(0.6);
  paint();
}
function controls() {
  var st = document.createElement("style"); st.textContent = CSS; document.head.appendChild(st);
  var menu = document.querySelector(".site-header .menu-btn"), nav = document.getElementById("site-nav");
  if (menu) {
    var b = document.createElement("button"); b.type = "button"; b.className = "snd-btn snd-toggle"; b.setAttribute("aria-label", "Sound");
    b.innerHTML = ICON; menu.parentNode.insertBefore(b, menu); toggles.push(b);
  }
  if (nav) {
    var r = document.createElement("button"); r.type = "button"; r.className = "snd-row snd-toggle";
    r.innerHTML = ICON + "Sound"; nav.insertBefore(r, nav.firstChild); toggles.push(r);
  }
  toggles.forEach(function (t) { t.addEventListener("click", toggle); });
  paint();
}

// ---------- asked once ----------
var ask = null, askT = 0;
function showAsk() {
  if (pref !== null || ask || get(ASKED, true)) return;
  if (matchMedia("(max-height:480px) and (min-width:521px)").matches) return;   // a phone on its side: no room for the question, and the speaker button is in the header
  put(ASKED, "1", true);                                  // ignored, it goes away and isn't asked again this visit
  ask = document.createElement("div"); ask.className = "snd-ask"; ask.setAttribute("role", "region"); ask.setAttribute("aria-label", "Sound");
  ask.innerHTML = "<p>" + ICON + "Play the site’s music and sound?</p><div class=\"snd-pick\"><button type=\"button\" class=\"snd-yes\">Sound on</button><button type=\"button\" class=\"snd-no\">No thanks</button></div>";
  ask.querySelector(".snd-yes").addEventListener("click", function () { setPref("on"); });
  ask.querySelector(".snd-no").addEventListener("click", function () { setPref("off"); });
  document.body.appendChild(ask); root.classList.add("snd-asking");
  requestAnimationFrame(function () { requestAnimationFrame(function () { if (ask) ask.classList.add("is-in"); }); });
  askT = setTimeout(hideAsk, 15000);
}
function hideAsk() {
  clearTimeout(askT); if (!ask) return;
  var a = ask; ask = null; a.classList.remove("is-in"); root.classList.remove("snd-asking");
  setTimeout(function () { if (a.parentNode) a.parentNode.removeChild(a); }, 260);
}

// ---------- when it starts ----------
function experience() {                                   // "Start the experience" (a click, so sound is allowed)
  if (pref === "off") return;
  pref = "on"; put(KEY, "on"); disarm(); hideAsk();
  if (!audio()) return;
  sfx.start();
  setTimeout(playMusic, 800);                             // the music comes in on the whoosh
}
function ready() { if (pref === null) setTimeout(showAsk, 1200); else if (pref === "on") arm(); }
controls();
if (root.classList.contains("intro-on")) {                // the opening is playing: wait for it to end
  var mo = new MutationObserver(function () { if (!root.classList.contains("intro-on")) { mo.disconnect(); ready(); } });
  mo.observe(root, { attributes: true, attributeFilter: ["class"] });
} else ready();

document.addEventListener("visibilitychange", function () {
  if (document.hidden) { if (playing()) { hiddenStop = true; stopMusic(0.3); } }
  else if (hiddenStop) { hiddenStop = false; if (pref === "on") { audio(); playMusic(); } }
});
addEventListener("pagehide", savePos);
addEventListener("pageshow", function (e) { if (e.persisted && pref === "on" && !playing()) arm(); });
setInterval(savePos, 1000);

// ---------- the hooks ----------
var stirLv = 0, stirRaf = 0;
function stirLoop() { stirLv *= 0.9; var v = stirLv < 0.01 ? 0 : stirLv; if (sfx) sfx.stir(v); stirRaf = v ? requestAnimationFrame(stirLoop) : 0; }
function fx(name) { return function () { if (live()) sfx[name](); }; }
window.__zwdSound = {
  experience: experience,
  wind: function (v) { if (sfx) sfx.wind(live() ? v : 0); },
  stir: function (v) { if (!live()) return; stirLv = Math.max(stirLv, v > 0 ? Math.min(1, v) : 0); if (!stirRaf) stirRaf = requestAnimationFrame(stirLoop); },
  plop: fx("plop"), drop: fx("drop"), drip: fx("drip"), splash: fx("splash"),
  puzzle: function (delay) { if (live()) sfx.puzzle(ctx.currentTime + (delay || 0)); },
  arrow: function (delay, fly) { if (live()) sfx.arrow(fly, ctx.currentTime + (delay || 0)); },
  state: function () { return { pref: pref, audio: ctx ? ctx.state : "none", music: playing(), at: playing() ? +music.position().toFixed(1) : +get(POS) || 0, asked: !!get(ASKED, true) }; }
};
})();

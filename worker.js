// Analysis + pitch-shift worker. Everything runs locally in the browser.
import { EssentiaWASM } from './lib/essentia-wasm.es.js';
import Essentia from './lib/essentia.js-core.es.js';
import { SoundTouch, SimpleFilter } from './lib/soundtouch.js';

let essentia = null;
function ess() {
  if (!essentia) essentia = new Essentia(EssentiaWASM);
  return essentia;
}

const KEY_INDEX = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };
const PROFILES = ['edma', 'bgate', 'temperley', 'krumhansl', 'shaath'];
// Krumhansl-Kessler + Temperley, used to rank all 24 keys for the runner-up candidate.
const KK_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const TP_MAJ = [0.748, 0.060, 0.488, 0.082, 0.670, 0.460, 0.096, 0.715, 0.104, 0.366, 0.057, 0.400];
const TP_MIN = [0.712, 0.084, 0.474, 0.618, 0.049, 0.460, 0.105, 0.747, 0.404, 0.067, 0.133, 0.330];

const ANALYSIS_SR = 44100;
const FRAME = 4096;
const HOP = 2048;
const MAX_KEY_SEC = 480;
const MAX_RHYTHM_SEC = 300;

// Essentia's vectorToArray throws "Empty vector input" on empty vectors (e.g. a frame with no spectral peaks).
const toArr = (v) => { try { return v && v.size() > 0 ? ess().vectorToArray(v) : new Float32Array(0); } catch (_) { return new Float32Array(0); } };
const free = (...v) => { for (const x of v) { try { x && x.delete && x.delete(); } catch (_) { /* already freed */ } } };

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'analyze') {
      const result = analyze(msg);
      self.postMessage({ type: 'result', id: msg.id, result }, [result.peaks.buffer]);
    } else if (msg.type === 'shift') {
      const channels = pitchShift(msg.channels, msg.semitones, msg.tempo);
      self.postMessage({ type: 'shifted', id: msg.id, token: msg.token, channels }, channels.map((c) => c.buffer));
    } else if (msg.type === 'warmup') {
      ess();
      self.postMessage({ type: 'ready' });
    }
  } catch (err) {
    // Essentia's C++ exceptions arrive as bare numbers.
    const text = typeof err === 'number' ? `Lỗi engine phân tích (mã ${err})` : String(err && err.message ? err.message : err);
    self.postMessage({ type: 'error', id: msg.id, token: msg.token, message: text });
  }
};

function progress(id, stage) { self.postMessage({ type: 'progress', id, stage }); }

function analyze({ id, mono, channels, sr }) {
  const duration = channels[0].length / sr;

  progress(id, 'Loudness');
  const loud = loudness(channels, sr);
  const peaks = wavePeaks(mono, 1200);

  progress(id, 'Phân tích phổ');
  const spec = spectralPass(mono);

  // Each stage is optional: a failure (silence, odd material) drops that result, not the whole file.
  const safe = (fn) => { try { return fn(); } catch (_) { return null; } };
  progress(id, 'Key');
  const key = spec.activeFrames >= 4 ? safe(() => detectKey(spec)) : null;
  const dominant = safe(() => dominantPitch(spec));

  let rhythm = null;
  const audible = isFinite(loud.integrated) && loud.integrated > -60;
  if (duration >= 6 && audible && spec.activeFrames >= 8) {
    progress(id, 'BPM');
    rhythm = safe(() => detectRhythm(mono));
    if (rhythm && rhythm.ticks.length >= 8) {
      progress(id, 'Beat 1');
      rhythm.downbeat = {};
      for (const meter of [4, 3]) {
        const d = safe(() => downbeatPhase(rhythm.ticks, mono, spec, meter));
        if (d) rhythm.downbeat[meter] = d;
      }
    }
  }

  // Classify: music with a key / tonal SFX with a dominant note / atonal.
  let kind;
  if (key && duration >= 15 && key.strength >= 0.45) kind = 'music';
  else if (dominant && dominant.tonalRatio >= 0.3) kind = 'tonal';
  else if (key && duration >= 4 && key.strength >= 0.6) kind = 'music';
  else kind = 'atonal';

  return { duration, sr, loud, peaks, key, dominant, rhythm, kind, tuningCents: spec.tuningCents };
}

/* ---------------- spectral analysis: tuning, HPCP, pitch ---------------- */

function spectralPass(mono) {
  const E = ess();
  const len = Math.min(mono.length, MAX_KEY_SEC * ANALYSIS_SR);
  const signal = mono.subarray(0, len);
  // Frames are cut in JS (FrameGenerator throws on silent input). Frame i is centred on i*HOP,
  // zero-padded at the edges, same as Essentia's FrameGenerator default.
  const n = Math.floor(len / HOP) + 1;
  const buf = new Float32Array(FRAME);

  const peakFreqs = [];
  const peakMags = [];
  const pitches = [];
  const rmsList = [];
  let tunSin = 0, tunCos = 0;

  for (let i = 0; i < n; i++) {
    const start = i * HOP - FRAME / 2;
    let s = 0;
    for (let j = 0; j < FRAME; j++) {
      const k = start + j;
      const v = k >= 0 && k < len ? signal[k] : 0;
      buf[j] = v; s += v * v;
    }
    const rms = Math.sqrt(s / FRAME);
    rmsList.push(rms);
    if (rms < 1e-3) { peakFreqs.push(null); peakMags.push(null); pitches.push(null); continue; }
    const frame = E.arrayToVector(buf);

    const win = E.Windowing(frame, true, FRAME, 'blackmanharris62');
    const sp = E.Spectrum(win.frame, FRAME);
    const pk = E.SpectralPeaks(sp.spectrum, 0.0001, 5000, 60, 25, 'magnitude', ANALYSIS_SR);
    const f = toArr(pk.frequencies);
    const m = toArr(pk.magnitudes);
    const py = E.PitchYinFFT(sp.spectrum, FRAME, true, 4000, 30, ANALYSIS_SR, 1);
    pitches.push({ hz: py.pitch, conf: py.pitchConfidence, rms });
    peakFreqs.push(f); peakMags.push(m);

    for (let j = 0; j < f.length; j++) {
      if (f[j] < 60 || f[j] > 3500) continue;
      const c = 1200 * Math.log2(f[j] / 440);
      const ang = (c / 100) * 2 * Math.PI; // deviation from the 440 grid, circular
      tunSin += m[j] * Math.sin(ang);
      tunCos += m[j] * Math.cos(ang);
    }
    free(pk.frequencies, pk.magnitudes, sp.spectrum, win.frame, frame);
  }

  const tuningCents = (tunSin === 0 && tunCos === 0) ? 0 : Math.atan2(tunSin, tunCos) / (2 * Math.PI) * 100;
  const refHz = 440 * Math.pow(2, tuningCents / 1200);

  // Second pass: HPCP at the measured tuning, energy-weighted average.
  // Also keep a 12-bin chroma per frame (for downbeat detection: chords change on bar lines).
  const hpcpSum = new Float64Array(36);
  const chroma = new Float32Array(peakFreqs.length * 12);
  let active = 0;
  for (let i = 0; i < peakFreqs.length; i++) {
    const f = peakFreqs[i];
    if (!f || f.length === 0 || !peakMags[i] || peakMags[i].length !== f.length) continue;
    const fv = E.arrayToVector(f);
    const mv = E.arrayToVector(peakMags[i]);
    const h = E.HPCP(fv, mv, false, 500, 8, 3500, false, 25, false, 'unitMax', refHz, ANALYSIS_SR, 36, 'cosine', 1);
    const ha = toArr(h.hpcp);
    const w = Math.min(1, rmsList[i] * 20);
    if (ha.length < 36) { free(fv, mv, h.hpcp); continue; }
    for (let j = 0; j < 36; j++) {
      hpcpSum[j] += ha[j] * w;
      chroma[i * 12 + (9 + Math.round(j / 3)) % 12] += ha[j];
    }
    active++;
    free(fv, mv, h.hpcp);
  }
  let mx = 0;
  for (let j = 0; j < 36; j++) mx = Math.max(mx, hpcpSum[j]);
  const hpcp = Array.from(hpcpSum, (v) => (mx > 0 ? v / mx : 0));
  return { hpcp, tuningCents, refHz, pitches, activeFrames: active, chroma, frameCount: peakFreqs.length };
}

function detectKey(spec) {
  const E = ess();
  const votes = [];
  for (const prof of PROFILES) {
    const v = E.arrayToVector(spec.hpcp);
    const k = E.Key(v, 4, 36, prof, 0.6, false, true, true);
    free(v);
    const root = KEY_INDEX[k.key];
    if (root === undefined) continue;
    votes.push({ profile: prof, root, scale: k.scale === 'minor' ? 'minor' : 'major', strength: k.strength });
  }
  if (!votes.length) return null;

  const tally = new Map();
  for (const v of votes) {
    const id = v.root + ':' + v.scale;
    const t = tally.get(id) || { root: v.root, scale: v.scale, votes: 0, strength: 0 };
    t.votes++; t.strength += v.strength;
    tally.set(id, t);
  }
  const ranked = [...tally.values()].sort((a, b) => b.votes - a.votes || b.strength - a.strength);
  const best = ranked[0];
  const meanStrength = best.strength / best.votes;
  const agreement = best.votes / votes.length;
  const confidence = Math.max(0, Math.min(1, agreement * 0.6 + meanStrength * 0.4));

  // Runner-up: next voted key, else best correlation that is not the winner.
  let second = ranked[1] ? { root: ranked[1].root, scale: ranked[1].scale } : null;
  if (!second) {
    const chroma = new Array(12).fill(0);
    // Essentia's HPCP bin 0 is A (the reference frequency); 3 bins per semitone.
    for (let j = 0; j < 36; j++) chroma[(9 + Math.round(j / 3)) % 12] += spec.hpcp[j];
    const scores = [];
    for (let r = 0; r < 12; r++) {
      for (const scale of ['major', 'minor']) {
        const a = scale === 'major' ? KK_MAJ : KK_MIN;
        const b = scale === 'major' ? TP_MAJ : TP_MIN;
        scores.push({ root: r, scale, s: corr(chroma, a, r) + corr(chroma, b, r) });
      }
    }
    scores.sort((x, y) => y.s - x.s);
    const s2 = scores.find((x) => !(x.root === best.root && x.scale === best.scale));
    second = s2 ? { root: s2.root, scale: s2.scale } : null;
  }

  return { root: best.root, scale: best.scale, strength: meanStrength, confidence, second, votes };
}

function corr(chroma, profile, root) {
  let ma = 0, mb = 0;
  for (let i = 0; i < 12; i++) { ma += chroma[i]; mb += profile[i]; }
  ma /= 12; mb /= 12;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < 12; i++) {
    const a = chroma[(i + root) % 12] - ma;
    const b = profile[i] - mb;
    num += a * b; da += a * a; db += b * b;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

function dominantPitch(spec) {
  const pts = spec.pitches.filter((p) => p);
  if (!pts.length) return null;
  const good = pts.filter((p) => p.conf >= 0.8 && p.hz > 30 && p.hz < 4000);
  const tonalRatio = good.length / pts.length;
  if (good.length < 2) return { tonalRatio, midi: null };
  const items = good.map((p) => ({ m: 69 + 12 * Math.log2(p.hz / 440), w: p.conf * p.rms })).sort((a, b) => a.m - b.m);
  // Weighted mode over semitone bins, then weighted median inside the winning bin.
  const bins = new Map();
  for (const it of items) { const k = Math.round(it.m); bins.set(k, (bins.get(k) || 0) + it.w); }
  let bestBin = null, bw = -1;
  for (const [k, w] of bins) if (w > bw) { bw = w; bestBin = k; }
  const inBin = items.filter((it) => Math.round(it.m) === bestBin);
  const total = inBin.reduce((s, it) => s + it.w, 0);
  let acc = 0, med = inBin[0].m;
  for (const it of inBin) { acc += it.w; if (acc >= total / 2) { med = it.m; break; } }
  return { tonalRatio, midi: med, hz: 440 * Math.pow(2, (med - 69) / 12) };
}

/* ---------------- rhythm ---------------- */

function detectRhythm(mono) {
  const E = ess();
  const len = Math.min(mono.length, MAX_RHYTHM_SEC * ANALYSIS_SR);
  const v = E.arrayToVector(mono.subarray(0, len));
  const run = (minT, maxT) => {
    const r = E.RhythmExtractor2013(v, maxT, 'multifeature', minT);
    let ticks = [];
    try { ticks = Array.from(toArr(r.ticks)); } catch (_) { ticks = []; }
    free(r.ticks, r.estimates, r.bpmIntervals);
    return { bpm: r.bpm, confidence: r.confidence, ticks };
  };
  let best = run(40, 208);
  // Cross-check with Percival: multifeature sometimes locks onto a 4:3 / 3:2 pulse
  // with low confidence. If the two disagree, re-run multifeature inside Percival's range.
  let perc = null;
  try { perc = E.PercivalBpmEstimator(v, 1024, 2048, 128, 128, 210, 50, ANALYSIS_SR).bpm; } catch (_) { perc = null; }
  const related = (a, b) => [1, 2, 0.5].some((k) => Math.abs(a / (b * k) - 1) < 0.04);
  if (perc && isFinite(perc) && best.bpm && !related(best.bpm, perc) && best.confidence < 3) {
    // Window narrow enough to exclude 4:3 and 3:2 partners. Very narrow windows
    // make Essentia throw, so fall back to Percival's value (no beat grid) then.
    const lo = Math.max(40, Math.min(180, Math.floor(perc * 0.8)));
    const hi = Math.max(lo + 20, Math.min(250, Math.ceil(perc * 1.25)));
    let alt = null;
    try { alt = run(lo, hi); } catch (_) { alt = null; }
    if (alt && alt.bpm && isFinite(alt.bpm) && related(alt.bpm, perc)) best = alt;
    else best = { bpm: perc, confidence: 0, ticks: [] };
  }
  free(v);
  if (!best.bpm || !isFinite(best.bpm)) return null;
  return { bpm: best.bpm, confidence: best.confidence, ticks: best.ticks, analyzedSec: len / ANALYSIS_SR };
}

/* ---------------- downbeats ---------------- */

// Which beat (0..meter-1) is beat 1 of the bar. Bar lines usually carry the
// strongest bass/kick hit and the chord changes, so score each phase by
// low-band energy at the beat plus chroma change across the beat.
function downbeatPhase(ticks, mono, spec, meter) {
  const sr = ANALYSIS_SR;
  // low-band envelope (one-pole low-pass ~150 Hz)
  const a = Math.exp(-2 * Math.PI * 150 / sr);
  const n = ticks.length;
  const low = new Float64Array(n);
  let y = 0, idx = 0;
  const win0 = Math.round(0.03 * sr), win1 = Math.round(0.12 * sr);
  for (let b = 0; b < n; b++) {
    const s = Math.max(0, Math.round(ticks[b] * sr) - win0), e = Math.min(mono.length, Math.round(ticks[b] * sr) + win1);
    if (s < idx) { y = 0; idx = s; }
    for (; idx < s; idx++) y = (1 - a) * mono[idx] + a * y;
    let acc = 0;
    for (; idx < e; idx++) { y = (1 - a) * mono[idx] + a * y; acc += y * y; }
    low[b] = Math.sqrt(acc / Math.max(1, e - s));
  }
  // chroma per beat interval and its change vs the previous beat
  const frameSec = HOP / sr, F = spec.frameCount;
  const beatChroma = [];
  for (let b = 0; b < n; b++) {
    const t0 = ticks[b], t1 = b + 1 < n ? ticks[b + 1] : ticks[b] + (ticks[b] - ticks[b - 1] || 0.5);
    const v = new Float64Array(12);
    for (let f = Math.max(0, Math.floor(t0 / frameSec)); f < Math.min(F, Math.ceil(t1 / frameSec)); f++) {
      for (let k = 0; k < 12; k++) v[k] += spec.chroma[f * 12 + k];
    }
    beatChroma.push(v);
  }
  const change = new Float64Array(n);
  for (let b = 1; b < n; b++) {
    const p = beatChroma[b - 1], q = beatChroma[b];
    let d = 0, np = 0, nq = 0;
    for (let k = 0; k < 12; k++) { d += p[k] * q[k]; np += p[k] * p[k]; nq += q[k] * q[k]; }
    change[b] = np && nq ? 1 - d / Math.sqrt(np * nq) : 0;
  }
  const z = (arr) => {
    let m = 0; for (const v of arr) m += v; m /= arr.length;
    let s = 0; for (const v of arr) s += (v - m) * (v - m); s = Math.sqrt(s / arr.length) || 1;
    return Array.from(arr, (v) => (v - m) / s);
  };
  const zl = z(low), zc = z(change);
  const scores = new Array(meter).fill(0), counts = new Array(meter).fill(0);
  for (let b = 0; b < n; b++) { scores[b % meter] += zl[b] + zc[b]; counts[b % meter]++; }
  for (let p = 0; p < meter; p++) scores[p] /= Math.max(1, counts[p]);
  const order = scores.map((s, p) => [s, p]).sort((x, y2) => y2[0] - x[0]);
  return { phase: order[0][1], margin: order[0][0] - (order[1] ? order[1][0] : 0) };
}

/* ---------------- loudness (EBU R128 / BS.1770) ---------------- */

function biquad(x, b0, b1, b2, a1, a2) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = xi; y2 = y1; y1 = yi;
    y[i] = yi;
  }
  return y;
}

function kWeight(x, fs) {
  // Coefficients for any sample rate (same derivation as libebur128).
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  let K = Math.tan(Math.PI * f0 / fs);
  const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const s1 = biquad(x, (Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
  f0 = 38.13547087602444; Q = 0.5003270373238773;
  K = Math.tan(Math.PI * f0 / fs);
  a0 = 1 + K / Q + K * K;
  return biquad(s1, 1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
}

function loudness(channels, fs) {
  const chs = channels.slice(0, 2);
  const kw = chs.map((c) => kWeight(c, fs));
  const block = Math.round(0.4 * fs), step = Math.round(0.1 * fs);
  const n = chs[0].length;
  const blocks = [];
  // prefix sums of squares for fast block energy
  const pre = kw.map((c) => { const p = new Float64Array(c.length + 1); for (let i = 0; i < c.length; i++) p[i + 1] = p[i] + c[i] * c[i]; return p; });
  for (let s = 0; s + block <= n; s += step) {
    let z = 0;
    for (const p of pre) z += (p[s + block] - p[s]) / block;
    blocks.push(z);
  }
  if (!blocks.length) { // shorter than 400 ms: one block over everything
    let z = 0; for (const p of pre) z += p[n] / Math.max(1, n); blocks.push(z);
  }
  const L = (z) => -0.691 + 10 * Math.log10(z);
  const abs = blocks.filter((z) => L(z) > -70);
  let integrated = -Infinity;
  if (abs.length) {
    const rel = L(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
    const g = abs.filter((z) => L(z) > rel);
    if (g.length) integrated = L(g.reduce((a, b) => a + b, 0) / g.length);
  }

  let sp = 0;
  for (const c of chs) for (let i = 0; i < c.length; i++) { const a = Math.abs(c[i]); if (a > sp) sp = a; }
  const tp = Math.max(sp, truePeak(chs, sp));
  const db = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
  return { integrated, samplePeak: db(sp), truePeak: db(tp) };
}

// 4x oversampled peak, evaluated only around samples within 3 dB of the sample peak.
function truePeak(chs, sp) {
  if (sp <= 0) return 0;
  const TAPS = 16, thr = sp * 0.707;
  const kern = [];
  for (const frac of [0.25, 0.5, 0.75]) {
    const k = [];
    for (let t = -TAPS + 1; t <= TAPS; t++) {
      const x = t - frac;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const w = 0.5 + 0.5 * Math.cos(Math.PI * x / TAPS);
      k.push(sinc * w);
    }
    kern.push(k);
  }
  let best = 0;
  for (const c of chs) {
    for (let i = TAPS; i < c.length - TAPS; i++) {
      if (Math.abs(c[i]) < thr && Math.abs(c[i + 1]) < thr) continue;
      for (const k of kern) {
        let s = 0;
        for (let t = 0; t < k.length; t++) s += c[i + t - TAPS + 1] * k[t];
        const a = Math.abs(s);
        if (a > best) best = a;
      }
    }
  }
  return best;
}

function wavePeaks(mono, bins) {
  const out = new Float32Array(bins * 2);
  const per = mono.length / bins;
  for (let b = 0; b < bins; b++) {
    let lo = 0, hi = 0;
    const s = Math.floor(b * per), e = Math.min(mono.length, Math.floor((b + 1) * per));
    for (let i = s; i < e; i++) { const v = mono[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    out[b * 2] = lo; out[b * 2 + 1] = hi;
  }
  return out;
}

/* ---------------- offline pitch shift (SoundTouch) ---------------- */

function pitchShift(channels, semitones, tempo) {
  const left = channels[0];
  const right = channels[1] || channels[0];
  const pad = 32768; // flush SoundTouch's internal buffers
  const src = {
    extract(target, numFrames, position) {
      let i = 0;
      for (; i < numFrames; i++) {
        const p = position + i;
        if (p >= left.length + pad) break;
        target[i * 2] = p < left.length ? left[p] : 0;
        target[i * 2 + 1] = p < right.length ? right[p] : 0;
      }
      return i;
    },
  };
  const st = new SoundTouch();
  st.pitchSemitones = semitones;
  st.tempo = tempo || 1;
  const filter = new SimpleFilter(src, st);
  const expected = Math.ceil(left.length / (tempo || 1));
  const outL = new Float32Array(expected);
  const outR = new Float32Array(expected);
  const chunk = 8192;
  const buf = new Float32Array(chunk * 2);
  let pos = 0;
  while (pos < expected) {
    const got = filter.extract(buf, chunk);
    if (got === 0) break;
    for (let i = 0; i < got && pos < expected; i++, pos++) { outL[pos] = buf[i * 2]; outR[pos] = buf[i * 2 + 1]; }
  }
  return channels.length > 1 ? [outL, outR] : [outL];
}

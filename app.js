// Key · BPM · Match — UI, decoding, queue, playback, export.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mod = (a, n) => ((a % n) + n) % n;

const MAJ = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const MIN = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'B♭', 'B'];
const SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const KIND_LABEL = { music: 'Nhạc', tonal: 'SFX có nốt', atonal: 'Atonal' };
const KIND_CYCLE = ['music', 'tonal', 'atonal'];

const keyName = (root, scale) => (scale === 'minor' ? MIN[root] + 'm' : MAJ[root]);
const keyLong = (root, scale) => (scale === 'minor' ? MIN[root] + ' minor' : MAJ[root] + ' major');
const camelot = (root, scale) => (scale === 'minor' ? (mod(root * 7 + 5, 12) || 12) + 'A' : (mod(root * 7 + 8, 12) || 12) + 'B');
const relative = (root, scale) => (scale === 'minor' ? { root: mod(root + 3, 12), scale: 'major' } : { root: mod(root + 9, 12), scale: 'minor' });
const noteOf = (midi) => { const r = Math.round(midi); return { name: SHARP[mod(r, 12)] + (Math.floor(r / 12) - 1), cents: (midi - r) * 100 }; };
const signed = (v, d = 0) => { const s = Number(v).toFixed(d); if (Number(s) === 0) return (0).toFixed(d); return (v > 0 ? '+' : '') + s.replace('-', '−'); };
const fmtBpm = (b) => (Math.abs(b - Math.round(b)) < 0.15 ? String(Math.round(b)) : b.toFixed(1));
const fmtDur = (s) => { const m = Math.floor(s / 60); const r = s - m * 60; return m ? `${m}:${String(Math.floor(r)).padStart(2, '0')}` : `${r.toFixed(1)} s`; };
const fmtDb = (v, d = 1) => (isFinite(v) ? signed(v, d) : '−∞');

const state = {
  files: [],
  refId: null,
  selId: null,
  mode: 'relative',
  target: -14,
  matchSpeed: false,
  // Resolve plugin only: what "Áp" writes into the clip.
  apply: { pitch: true, speed: false, gain: false, keywords: true },
  markers: { mode: 'all', down: 'Red', beat: 'Cream' },
  undo: [],
};
let nextId = 1;
// Present only inside the DaVinci Resolve plugin (preload.js); the web version runs without it.
const host = window.resolveAPI || null;

/* ---------------- worker ---------------- */

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
const pending = new Map();
let shiftToken = 0;
worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'progress') {
    const f = byId(m.id); if (f) { f.stage = m.stage; renderRows(); }
  } else if (m.type === 'result' || m.type === 'shifted' || m.type === 'error') {
    const key = m.token != null ? 't' + m.token : 'a' + m.id;
    const p = pending.get(key);
    if (p) { pending.delete(key); m.type === 'error' ? p.reject(new Error(m.message)) : p.resolve(m); }
  }
};
worker.onerror = (e) => {
  for (const p of pending.values()) p.reject(new Error(e.message || 'Worker lỗi'));
  pending.clear();
};
worker.postMessage({ type: 'warmup' });

function call(msg, transfer) {
  return new Promise((resolve, reject) => {
    pending.set(msg.token != null ? 't' + msg.token : 'a' + msg.id, { resolve, reject });
    worker.postMessage(msg, transfer);
  });
}

/* ---------------- audio decode ---------------- */

let actx = null;
const ctx = () => (actx ||= new (window.AudioContext || window.webkitAudioContext)());

async function decode(file) {
  const buf = await file.arrayBuffer();
  try {
    return await ctx().decodeAudioData(buf.slice(0));
  } catch (err) {
    const a = decodeAiff(buf);
    if (a) return a;
    throw new Error('Trình duyệt không đọc được định dạng này');
  }
}

// Minimal AIFF / AIFF-C (NONE, sowt, fl32) reader; Chrome can't decode AIFF natively.
function decodeAiff(ab) {
  const v = new DataView(ab);
  const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (ab.byteLength < 12 || tag(0) !== 'FORM') return null;
  const form = tag(8);
  if (form !== 'AIFF' && form !== 'AIFC') return null;
  let off = 12, comm = null, ssnd = null;
  while (off + 8 <= ab.byteLength) {
    const id = tag(off), size = v.getUint32(off + 4);
    if (id === 'COMM') comm = off + 8;
    if (id === 'SSND') ssnd = off + 8;
    off += 8 + size + (size & 1);
  }
  if (comm == null || ssnd == null) return null;
  const nch = v.getInt16(comm), frames = v.getUint32(comm + 2), bits = v.getInt16(comm + 6);
  // 80-bit extended sample rate
  const exp = v.getUint16(comm + 8) & 0x7fff, hi = v.getUint32(comm + 10), lo = v.getUint32(comm + 14);
  const sr = Math.round((hi * Math.pow(2, exp - 16383 - 31)) + (lo * Math.pow(2, exp - 16383 - 63)));
  const comp = form === 'AIFC' ? tag(comm + 18) : 'NONE';
  const little = comp === 'sowt';
  const isFloat = comp === 'fl32' || comp === 'FL32';
  if (!['NONE', 'sowt', 'fl32', 'FL32'].includes(comp)) return null;
  const start = ssnd + 8 + v.getUint32(ssnd);
  const bps = isFloat ? 4 : Math.ceil(bits / 8);
  const out = ctx().createBuffer(nch, frames, sr);
  const chans = Array.from({ length: nch }, (_, c) => out.getChannelData(c));
  let p = start;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      let s;
      if (isFloat) s = v.getFloat32(p, little);
      else if (bps === 1) s = v.getInt8(p) / 128;
      else if (bps === 2) s = v.getInt16(p, little) / 32768;
      else if (bps === 3) {
        const b0 = v.getUint8(p), b1 = v.getUint8(p + 1), b2 = v.getUint8(p + 2);
        let x = little ? (b2 << 16) | (b1 << 8) | b0 : (b0 << 16) | (b1 << 8) | b2;
        if (x & 0x800000) x -= 0x1000000;
        s = x / 8388608;
      } else s = v.getInt32(p, little) / 2147483648;
      chans[c][i] = s;
      p += bps;
    }
  }
  return out;
}

/* ---------------- Resolve clips (plugin only) ---------------- */

const fullDecodeCache = new Map(); // file path -> whole decoded AudioBuffer

function toArrayBuffer(bytes) {
  if (bytes instanceof ArrayBuffer) return bytes;
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function sliceBuffer(buf, t0, t1) {
  if (!(t1 > t0) || t0 >= buf.duration - 0.05) {
    throw new Error(`Đoạn clip (${t0.toFixed(2)}–${t1.toFixed(2)} s) nằm ngoài file (dài ${buf.duration.toFixed(2)} s)`);
  }
  const s = Math.max(0, Math.floor(t0 * buf.sampleRate));
  const e = Math.min(buf.length, Math.ceil(t1 * buf.sampleRate));
  if (s === 0 && e >= buf.length) return buf;
  const out = ctx().createBuffer(buf.numberOfChannels, Math.max(1, e - s), buf.sampleRate);
  for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c).subarray(s, e), c);
  return out;
}

// Decode only the part of the source file the timeline clip actually uses.
async function decodeClip(rc) {
  let full = fullDecodeCache.get(rc.path);
  if (!full) {
    if (!rc.path) throw new Error('Clip không có file nguồn (title / generator?)');
    const bytes = toArrayBuffer(await host.readFile(rc.path));
    try {
      full = await ctx().decodeAudioData(bytes.slice(0));
    } catch (_) {
      full = decodeAiff(bytes);
      if (!full) {
        // e.g. ProRes MOV with PCM audio: decode just the used range with ffmpeg.
        const wav = toArrayBuffer(await host.ffmpegDecode(rc.path, rc.srcIn, rc.srcOut - rc.srcIn));
        return await ctx().decodeAudioData(wav);
      }
    }
    fullDecodeCache.set(rc.path, full);
  }
  return sliceBuffer(full, rc.srcIn, rc.srcOut);
}

async function loadSelection() {
  const btn = $('#rGet');
  btn.disabled = true;
  try {
    const sel = await host.getSelection();
    $('#rInfo').innerHTML = `<b>${esc(sel.project)}</b> · ${esc(sel.timeline)} · ${sel.fps} fps · ${sel.items.length} clip âm thanh`;
    if (!sel.items.length) {
      toast(sel.selectedCount ? 'Clip đang chọn không có audio' : 'Chưa chọn clip nào trên timeline');
      return;
    }
    state.fps = sel.fps;
    let added = 0;
    for (const rc of sel.items) {
      const existing = state.files.find((f) => f.rc?.uid === rc.uid);
      if (existing) { existing.rc = { ...existing.rc, ...rc }; continue; }
      const f = { id: nextId++, name: rc.name, rc, status: 'queued', stage: 'Chờ', result: null, buffer: null, kindOverride: null };
      state.files.push(f);
      if (!state.refId) state.refId = f.id;
      added++;
    }
    toast(added ? `Đã thêm ${added} clip` : 'Các clip này đã có trong danh sách');
    render();
    pump();
  } catch (err) {
    toast('Lỗi: ' + err.message, 5000);
  } finally {
    btn.disabled = false;
  }
}

function opsFor(f) {
  const ref = byId(state.refId), r = f.result, o = state.apply, ops = {};
  if (o.pitch) { const s = shiftFor(f, ref); if (s) ops.pitch = { semis: s.semis, cents: s.cents }; }
  if (o.speed) { const sp = speedFor(f, ref); if (sp && Math.abs(sp.ratio - 1) > 0.0005) ops.speedPct = +(sp.ratio * 100).toFixed(3); }
  if (o.gain && isFinite(r.loud.integrated)) ops.volumeDb = +Math.max(-60, Math.min(30, state.target - r.loud.integrated)).toFixed(1);
  if (o.keywords) {
    const k = kindOf(f), kw = [];
    if (k === 'music' && r.key) kw.push('Key ' + keyName(r.key.root, r.key.scale), 'Camelot ' + camelot(r.key.root, r.key.scale));
    else if (r.dominant?.midi != null && k !== 'atonal') kw.push('Note ' + noteOf(r.dominant.midi).name);
    if (r.rhythm) kw.push(fmtBpm(r.rhythm.bpm) + ' BPM');
    if (kw.length) ops.keywords = kw;
  }
  return ops;
}

async function applyToClips(files) {
  const batch = [];
  const errors = [];
  let n = 0;
  for (const f of files) {
    if (!f.rc || f.status !== 'done') continue;
    const ops = opsFor(f);
    if (f.id === state.refId) { delete ops.pitch; delete ops.speedPct; }
    if (!Object.keys(ops).length) continue;
    try {
      const res = await host.apply(f.rc.uid, ops);
      batch.push({ uid: f.rc.uid, before: res.before });
      f.rc.props = { pitchSemis: res.now.pitchSemis, pitchCents: res.now.pitchCents, volume: res.now.volume };
      f.rc.speed = res.now.speed;
      f.applied = res.done.join(', ');
      n++;
    } catch (err) {
      errors.push(`${f.name}: ${err.message}`);
    }
  }
  if (batch.length) state.undo.push(batch);
  render();
  toast(errors.length ? `Áp ${n} clip, lỗi ${errors.length}: ${errors[0]}` : n ? `Đã áp vào ${n} clip trong Resolve` : 'Không có gì để áp (kiểm tra các ô tick)', errors.length ? 6000 : 2600);
}

async function undoLast() {
  const batch = state.undo.pop();
  if (!batch) return;
  let n = 0;
  for (const b of batch) {
    try {
      if (await host.restore(b.uid, b.before)) {
        n++;
        const f = state.files.find((x) => x.rc?.uid === b.uid);
        if (f) {
          f.rc.props = { pitchSemis: b.before.AudioPitchSemiTones, pitchCents: b.before.AudioPitchCents, volume: b.before.AudioVolume };
          f.rc.speed = b.before.speed?.Percentage || 100;
          f.applied = 'đã hoàn tác';
        }
      }
    } catch (_) { /* clip gone */ }
  }
  render();
  toast(`Đã hoàn tác ${n} clip (Pitch / Speed / Volume; marker và Keywords giữ nguyên)`, 4000);
}

async function toMono44k(buffer) {
  const sr = 44100;
  const len = Math.max(1, Math.ceil(buffer.duration * sr));
  const oc = new OfflineAudioContext(1, len, sr);
  const src = oc.createBufferSource();
  src.buffer = buffer;
  src.connect(oc.destination);
  src.start();
  const r = await oc.startRendering();
  return r.getChannelData(0);
}

/* ---------------- queue ---------------- */

let busy = false;
async function pump() {
  if (busy) return;
  const f = state.files.find((x) => x.status === 'queued');
  if (!f) return;
  busy = true;
  try {
    f.status = 'working'; f.stage = 'Giải mã'; renderRows();
    f.buffer = f.rc ? await decodeClip(f.rc) : await decode(f.file);
    const mono = await toMono44k(f.buffer);
    const channels = [];
    for (let c = 0; c < Math.min(2, f.buffer.numberOfChannels); c++) channels.push(f.buffer.getChannelData(c).slice());
    f.stage = 'Phân tích';
    renderRows();
    const m = await call({ type: 'analyze', id: f.id, mono, channels, sr: f.buffer.sampleRate }, [mono.buffer, ...channels.map((c) => c.buffer)]);
    f.result = m.result;
    f.status = 'done';
  } catch (err) {
    f.status = 'error';
    f.error = err.message || String(err);
  }
  f.file = null; // keep only the decoded buffer
  busy = false;
  if (!state.refId || !byId(state.refId) || byId(state.refId).status === 'error') {
    const first = state.files.find((x) => x.status === 'done');
    if (first) state.refId = first.id;
  }
  if (!state.selId && f.status === 'done') state.selId = f.id;
  render();
  pump();
}

function addFiles(list) {
  const files = [...list].filter((f) => f.type.startsWith('audio/') || /\.(wav|mp3|aiff?|flac|m4a|aac|ogg|opus|webm)$/i.test(f.name));
  if (!files.length) { toast('Không có file âm thanh nào trong số vừa thả'); return; }
  for (const file of files) {
    const f = { id: nextId++, name: file.name, file, status: 'queued', stage: 'Chờ', result: null, buffer: null, kindOverride: null };
    state.files.push(f);
    if (!state.refId) state.refId = f.id;
  }
  render();
  pump();
}

const byId = (id) => state.files.find((f) => f.id === id);

/* ---------------- music logic ---------------- */

const kindOf = (f) => f.kindOverride || f.result?.kind;

function anchor(f) {
  const r = f?.result;
  if (!r) return null;
  const k = kindOf(f);
  if (k === 'music' && r.key) return { root: r.key.root, scale: r.key.scale, cents: r.tuningCents };
  if (k === 'tonal' && r.dominant?.midi != null) {
    const m = r.dominant.midi, rr = Math.round(m);
    return { root: mod(rr, 12), scale: null, cents: (m - rr) * 100 };
  }
  if (k === 'music' && !r.key && r.dominant?.midi != null) {
    const m = r.dominant.midi, rr = Math.round(m);
    return { root: mod(rr, 12), scale: null, cents: (m - rr) * 100 };
  }
  return null;
}

function shiftFor(f, ref) {
  if (!f || !ref || f.id === ref.id) return null;
  const a = anchor(f), r = anchor(ref);
  if (!a || !r) return null;
  let target = r.root;
  let targetScale = r.scale;
  if (state.mode === 'relative' && a.scale && r.scale && a.scale !== r.scale) {
    target = a.scale === 'minor' ? mod(r.root + 9, 12) : mod(r.root + 3, 12);
    targetScale = a.scale;
  } else if (a.scale) targetScale = a.scale;
  let diff = mod(target - a.root, 12);
  if (diff > 6) diff -= 12;
  const total = diff * 100 + (r.cents - a.cents);
  const semis = Math.round(total / 100);
  const cents = Math.round(total - semis * 100);
  // A file without a scale (tonal SFX) is matched to a note, not a key.
  const targetLabel = a.scale && targetScale ? keyName(target, targetScale) : 'nốt ' + SHARP[target];
  return { semis, cents, total: total / 100, targetLabel, tritone: Math.abs(semis) === 6 };
}

function speedFor(f, ref) {
  if (!f || !ref || f.id === ref.id) return null;
  const a = f.result?.rhythm?.bpm, b = ref.result?.rhythm?.bpm;
  if (!a || !b) return null;
  let best = null;
  for (const k of [1, 2, 0.5]) {
    const ratio = b / (a * k);
    if (!best || Math.abs(Math.log(ratio)) < Math.abs(Math.log(best.ratio)) - 1e-9) best = { ratio, k };
  }
  return best;
}

// Beat grid with bar lines. Auto phase from the worker, adjustable per file (meter, shift).
function beatInfo(f) {
  const r = f?.result?.rhythm;
  if (!r?.ticks?.length) return null;
  const meter = f.meter || 4;
  const auto = r.downbeat?.[meter]?.phase ?? 0;
  const phase = mod(auto + (f.beatShift || 0), meter);
  const ticks = r.ticks;
  const isDown = (i) => mod(i - phase, meter) === 0;
  const barOf = (i) => Math.floor((i - phase) / meter) + 1; // pickup beats before the first bar line = bar 0
  const bars = Math.ceil((ticks.length - phase) / meter);
  return { ticks, meter, phase, isDown, barOf, bars, firstDown: ticks[phase] };
}

const fmtShift = (s) => (s.semis === 0 && s.cents === 0 ? '0' : `${signed(s.semis)} st ${signed(s.cents)} ¢`);
const speedNote = (s) => (s.k === 2 ? 'theo double-time' : s.k === 0.5 ? 'theo half-time' : '');

/* ---------------- rendering ---------------- */

function render() {
  const any = state.files.length > 0;
  $('#tableWrap').hidden = !any;
  $('#drop').classList.toggle('compact', any);
  $('#drop strong').textContent = any ? 'Thả thêm file' : 'Thả file nhạc / SFX vào đây';
  const done = state.files.some((f) => f.status === 'done');
  $('#exportCsv').disabled = !done;
  $('#exportJson').disabled = !done;
  $('#clearAll').disabled = !any;
  if (host) {
    $('#rApplyAll').disabled = !state.files.some((f) => f.rc && f.status === 'done');
    $('#rUndo').disabled = !state.undo.length;
  }
  renderRef();
  renderRows();
  renderDetail();
}

function renderRef() {
  const ref = byId(state.refId);
  const bar = $('#refBar');
  if (!ref) { bar.hidden = true; return; }
  bar.hidden = false;
  const r = ref.result;
  let facts = '<span class="status">đang phân tích…</span>';
  if (ref.status === 'error') facts = `<span class="err">${esc(ref.error)}</span>`;
  else if (r) {
    const k = kindOf(ref);
    const parts = [];
    if (k === 'music' && r.key) parts.push(`<b>${keyLong(r.key.root, r.key.scale)}</b>`, camelot(r.key.root, r.key.scale));
    else if (r.dominant?.midi != null) parts.push(`nốt <b>${noteOf(r.dominant.midi).name}</b>`);
    else parts.push('atonal, không có key để match');
    if (r.rhythm) parts.push(`<b>${fmtBpm(r.rhythm.bpm)}</b> BPM`);
    if (k === 'music') parts.push(`tuning ${signed(r.tuningCents)} ¢`);
    parts.push(`${fmtDb(r.loud.integrated)} LUFS`);
    facts = parts.map((p) => `<span>${p}</span>`).join('');
  }
  bar.innerHTML = `<span class="tag">★ FILE GỐC (REF)</span><span class="name">${esc(ref.name)}</span><span class="facts">${facts}</span>`;
}

function renderRows() {
  const ref = byId(state.refId);
  $('#rows').innerHTML = state.files.map((f) => {
    const isRef = f.id === state.refId;
    const star = `<button class="star ${isRef ? 'on' : ''}" data-ref="${f.id}" title="Đặt làm file gốc" aria-label="Đặt làm file gốc">${isRef ? '★' : '☆'}</button>`;
    const r = f.result;
    let nameCell = `<span class="fname" title="${esc(f.name)}">${esc(f.name)}</span>`;
    if (f.status === 'error') {
      return `<tr data-id="${f.id}"><td class="c-star">${star}</td><td>${nameCell}</td><td colspan="7" class="err">${esc(f.error)}</td></tr>`;
    }
    if (f.status !== 'done') {
      return `<tr data-id="${f.id}"><td class="c-star">${star}</td><td>${nameCell}</td><td colspan="7" class="status"><span class="spin"></span>${esc(f.stage || 'Chờ')}…</td></tr>`;
    }
    const k = kindOf(f);
    nameCell += `<span class="sub">${f.rc ? `${f.rc.track} · ${f.rc.tc} · ` : ''}${fmtDur(r.duration)}<button class="kind" data-kind="${f.id}" title="Bấm để đổi loại file">${KIND_LABEL[k]}${f.kindOverride ? ' ✎' : ''}</button></span>`;
    if (f.applied) nameCell += `<span class="applied">✓ ${esc(f.applied)}</span>`;

    let keyCell = '<span class="dim">—</span>', altCell = '<span class="dim">—</span>', tunCell = '<span class="dim">—</span>';
    if (k === 'music' && r.key) {
      const c = Math.round(r.key.confidence * 100);
      keyCell = `<span class="big">${keyName(r.key.root, r.key.scale)}</span><span class="conf ${c < 55 ? 'lo' : ''}">${c}%</span>`;
      const rel = relative(r.key.root, r.key.scale);
      const sec = r.key.second ? `<span class="sub">2nd: ${keyName(r.key.second.root, r.key.second.scale)}</span>` : '';
      altCell = `<span class="mono">${keyName(rel.root, rel.scale)} · ${camelot(r.key.root, r.key.scale)}</span><br>${sec}`;
      tunCell = `<span class="mono">${signed(r.tuningCents)} ¢</span>`;
    } else if ((k === 'tonal' || k === 'music') && r.dominant?.midi != null) {
      const n = noteOf(r.dominant.midi);
      keyCell = `<span class="big">${n.name}</span><span class="sub"> nốt chủ đạo</span>`;
      altCell = `<span class="mono">${r.dominant.hz.toFixed(1)} Hz</span>`;
      tunCell = `<span class="mono">${signed(n.cents)} ¢</span>`;
    } else {
      keyCell = '<span class="dim">không có key</span>';
    }

    let bpmCell = '<span class="dim">—</span>';
    if (r.rhythm) bpmCell = `<span class="big">${fmtBpm(r.rhythm.bpm)}</span><br><span class="sub">½ ${fmtBpm(r.rhythm.bpm / 2)} · ×2 ${fmtBpm(r.rhythm.bpm * 2)}</span>`;

    let shiftCell, speedCell;
    if (isRef) { shiftCell = '<span class="dim">REF</span>'; speedCell = '<span class="dim">REF</span>'; }
    else {
      const s = shiftFor(f, ref);
      shiftCell = s ? `<span class="shift">${fmtShift(s)}</span><br><span class="sub">→ ${s.targetLabel}${s.tritone ? ' · hoặc ' + signed(-Math.sign(s.semis) * 6) + ' st' : ''}</span>`
        : `<span class="dim">${k === 'atonal' ? 'không cần' : '—'}</span>`;
      const sp = speedFor(f, ref);
      speedCell = sp ? `<span class="mono">${(sp.ratio * 100).toFixed(1)}%</span>${speedNote(sp) ? `<br><span class="sub">${speedNote(sp)}</span>` : ''}` : '<span class="dim">—</span>';
    }
    const gain = state.target - r.loud.integrated;
    const lufsCell = `<span class="mono">${fmtDb(r.loud.integrated)}</span><br><span class="sub">${isFinite(gain) ? signed(gain, 1) + ' dB' : ''}</span>`;

    return `<tr data-id="${f.id}" class="${f.id === state.selId ? 'sel' : ''}">
      <td class="c-star">${star}</td><td>${nameCell}</td><td>${keyCell}</td><td>${altCell}</td>
      <td class="num">${bpmCell}</td><td class="num">${tunCell}</td><td class="num">${shiftCell}</td>
      <td class="num">${speedCell}</td><td class="num">${lufsCell}</td></tr>`;
  }).join('');
}

function stat(label, value, sub = '', acc = false) {
  return `<div class="stat ${acc ? 'acc' : ''}"><div class="l">${label}</div><div class="v">${value}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>`;
}

function renderDetail() {
  const f = byId(state.selId);
  const box = $('#detail');
  if (!f || f.status !== 'done') { box.hidden = true; return; }
  box.hidden = false;
  const r = f.result, ref = byId(state.refId), isRef = f.id === state.refId;
  const k = kindOf(f);
  const s = shiftFor(f, ref), sp = speedFor(f, ref);

  const stats = [];
  if (k === 'music' && r.key) {
    const rel = relative(r.key.root, r.key.scale);
    const agree = r.key.votes.filter((v) => v.root === r.key.root && v.scale === r.key.scale).length;
    stats.push(stat('Key', keyLong(r.key.root, r.key.scale), `${Math.round(r.key.confidence * 100)}% · ${agree}/${r.key.votes.length} profile đồng ý`));
    stats.push(stat('Alt key', `${keyName(rel.root, rel.scale)} · ${camelot(r.key.root, r.key.scale)}`, r.key.second ? `Ứng viên 2: ${keyLong(r.key.second.root, r.key.second.scale)}` : ''));
    stats.push(stat('Tuning', `${signed(r.tuningCents)} ¢`, `A = ${(440 * Math.pow(2, r.tuningCents / 1200)).toFixed(1)} Hz`));
  }
  if (r.dominant?.midi != null) {
    const n = noteOf(r.dominant.midi);
    stats.push(stat('Nốt chủ đạo', n.name, `${r.dominant.hz.toFixed(1)} Hz · ${signed(n.cents)} ¢ · ${Math.round(r.dominant.tonalRatio * 100)}% khung có cao độ`));
  }
  if (r.rhythm) {
    const c = r.rhythm.confidence;
    stats.push(stat('BPM', fmtBpm(r.rhythm.bpm), `½ ${fmtBpm(r.rhythm.bpm / 2)} · ×2 ${fmtBpm(r.rhythm.bpm * 2)} · tin cậy ${c >= 3.5 ? 'cao' : c >= 1.5 ? 'trung bình' : 'thấp'}`));
  }
  const gain = state.target - r.loud.integrated;
  stats.push(stat('Loudness', `${fmtDb(r.loud.integrated)} LUFS`, isFinite(gain) ? `${signed(gain, 1)} dB để về ${state.target} LUFS` : ''));
  stats.push(stat('Peak', `${fmtDb(r.loud.truePeak)} dBTP`, `sample peak ${fmtDb(r.loud.samplePeak)} dBFS${isFinite(gain) && r.loud.truePeak + gain > -1 ? ' · cần limiter nếu tăng gain' : ''}`));
  if (!isRef && s) stats.push(stat('Pitch → REF', fmtShift(s), `= ${signed(s.total, 2)} semitone · về ${s.targetLabel}`, true));
  if (!isRef && sp) stats.push(stat('Speed → REF', `${(sp.ratio * 100).toFixed(1)}%`, `${fmtBpm(r.rhythm.bpm * sp.ratio)} BPM${speedNote(sp) ? ' · ' + speedNote(sp) : ''}`, true));

  let resolve = '';
  if (!isRef && (s || sp)) {
    const parts = [];
    if (s) parts.push(`Inspector → Audio → <b>Pitch</b>: Semitones <b>${signed(s.semis)}</b>, Cents <b>${signed(s.cents)}</b>`);
    if (sp && Math.abs(sp.ratio - 1) > 0.001) parts.push(`Change Clip Speed: <b>${(sp.ratio * 100).toFixed(2)}%</b> (tick Pitch Correction để đổi speed không làm lệch pitch)`);
    resolve = `<div class="resolve">Trong DaVinci Resolve, chọn clip rồi: ${parts.join('<br>')}</div>`;
  }

  const canShift = !isRef && s && (s.semis !== 0 || s.cents !== 0 || (state.matchSpeed && sp));
  box.innerHTML = `
    <div class="card">
      <h2 title="${esc(f.name)}">${esc(f.name)}</h2>
      <h3>${fmtDur(r.duration)} · ${(r.sr / 1000).toFixed(1)} kHz · ${KIND_LABEL[k]}${r.rhythm && r.rhythm.analyzedSec < r.duration - 1 ? ` · BPM tính trên ${Math.round(r.rhythm.analyzedSec)} s đầu` : ''}</h3>
      <canvas class="wave" id="wave" aria-label="Waveform, bấm để tua"></canvas>
      <div class="transport">
        <button class="btn" data-play="orig">▶ Gốc</button>
        <button class="btn primary" data-play="shift" ${canShift ? '' : 'disabled'}>▶ Đã shift</button>
        <button class="btn" data-play="mix" ${isRef ? 'disabled' : ''}>▶ Chồng với REF</button>
        <button class="btn ghost" data-play="stop">■ Dừng</button>
        <label class="chk"><input type="checkbox" id="matchSpeed" ${state.matchSpeed ? 'checked' : ''} ${sp ? '' : 'disabled'}> kèm match speed</label>
        <button class="btn" id="dlShift" ${canShift ? '' : 'disabled'}>⬇ WAV đã shift</button>
        <button class="btn ghost" id="removeFile">Xoá khỏi danh sách</button>
        ${host && f.rc ? `<button class="btn primary" id="rApplyOne">Áp vào clip trong Resolve</button>` : ''}
      </div>
      ${beatControls(f)}
      ${host && f.rc ? `<div class="rinfo" style="margin-top:10px">Clip ${esc(f.rc.track)} · ${esc(f.rc.tc)} hiện tại: Pitch <b>${signed(f.rc.props.pitchSemis)} st ${signed(f.rc.props.pitchCents)} ¢</b> · Speed <b>${(+f.rc.speed).toFixed(1)}%</b> · Volume <b>${signed(f.rc.props.volume, 1)} dB</b></div>` : ''}
      <div class="grid">${stats.join('')}</div>
      ${resolve}
    </div>
    <div class="card">
      <h3>Vòng Camelot</h3>
      ${wheelSvg(f, ref)}
      <div class="legend"><span><i style="background:var(--accent)"></i>REF</span><span><i style="background:var(--accent-soft);border:1px solid var(--accent)"></i>hợp key với REF</span><span><i style="border:2px solid var(--text)"></i>file đang chọn</span></div>
      ${compatList(ref)}
    </div>`;
  drawWave();
}

const MARKER_COLORS = ['Red', 'Yellow', 'Green', 'Cyan', 'Blue', 'Purple', 'Fuchsia', 'Rose', 'Lavender', 'Sky', 'Mint', 'Lemon', 'Sand', 'Cocoa', 'Cream', 'Pink'];
const SWATCH = { Red: '#e64b3c', Yellow: '#e8c23a', Green: '#4cb35a', Cyan: '#3ec1d3', Blue: '#3a7be0', Purple: '#8a4fd8', Fuchsia: '#d13fbf', Rose: '#e68aa8', Lavender: '#b4a2e6', Sky: '#8cc8f0', Mint: '#8fdcb5', Lemon: '#e9ea7a', Sand: '#c9a46a', Cocoa: '#7a5233', Cream: '#efe5c8', Pink: '#f06aa8' };

function beatControls(f) {
  const bi = beatInfo(f);
  if (!bi) return '';
  const opts = (sel) => MARKER_COLORS.map((c) => `<option value="${c}" ${c === sel ? 'selected' : ''}>${c}</option>`).join('');
  const m = state.markers;
  const resolvePart = host && f.rc ? `
      <div class="rrow">
        <span class="rlabel">Marker trên clip nhạc</span>
        <select id="mkMode" class="sel"><option value="all" ${m.mode === 'all' ? 'selected' : ''}>Mọi beat</option><option value="down" ${m.mode === 'down' ? 'selected' : ''}>Chỉ beat 1 mỗi ô nhịp</option></select>
        <label class="chk">Beat 1 <i class="sw" style="background:${SWATCH[m.down]}"></i><select id="mkDown" class="sel">${opts(m.down)}</select></label>
        <label class="chk" ${m.mode === 'down' ? 'hidden' : ''}>Beat khác <i class="sw" style="background:${SWATCH[m.beat]}"></i><select id="mkBeat" class="sel">${opts(m.beat)}</select></label>
        <button class="btn primary" id="mkAdd">Đặt beat marker lên clip</button>
        <button class="btn ghost" id="mkClear">Xoá beat marker</button>
      </div>` : '';
  return `
    <div class="beatbox">
      <div class="rrow">
        <span class="rlabel">Nhịp</span>
        <select id="meter" class="sel"><option value="4" ${bi.meter === 4 ? 'selected' : ''}>4/4</option><option value="3" ${bi.meter === 3 ? 'selected' : ''}>3/4</option></select>
        <span class="rlabel">Beat 1 đầu tiên</span>
        <button class="btn" data-shift="-1" title="Dời beat 1 sớm hơn 1 phách" aria-label="Dời beat 1 sớm hơn">◀</button>
        <span class="mono">${bi.firstDown.toFixed(2)} s</span>
        <button class="btn" data-shift="1" title="Dời beat 1 trễ hơn 1 phách" aria-label="Dời beat 1 trễ hơn">▶</button>
        <span class="sub">${bi.ticks.length} beat · ${bi.bars} ô nhịp</span>
        <button class="btn" data-play="click">▶ Nghe kèm click</button>
      </div>${resolvePart}
    </div>`;
}

async function placeBeatMarkers(f) {
  const bi = beatInfo(f);
  if (!bi || !f.rc) return;
  const btn = $('#mkAdd');
  if (btn) btn.disabled = true;
  try {
    const res = await host.addClipBeats(f.rc.uid, {
      times: bi.ticks,
      downs: bi.ticks.map((_, i) => bi.isDown(i)),
      bars: bi.ticks.map((_, i) => bi.barOf(i)),
      meter: bi.meter,
      onlyDown: state.markers.mode === 'down',
      colors: { down: state.markers.down, beat: state.markers.beat },
      note: `${fmtBpm(f.result.rhythm.bpm)} BPM · ${bi.meter}/4 · ${f.name}`,
    });
    f.applied = `${res.added} beat marker trên clip`;
    toast(`Đã đặt ${res.added} marker${res.removed ? `, thay ${res.removed} marker cũ` : ''}${res.occupied ? ` · ${res.occupied} beat trùng frame có marker khác nên bỏ qua` : ''}`, 5000);
    renderRows();
  } catch (err) {
    toast('Lỗi: ' + err.message, 5000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function wheelSvg(f, ref) {
  const C = 134, R1 = 130, R2 = 94, R3 = 58;
  const refA = anchor(ref);
  const refCode = ref && kindOf(ref) === 'music' && ref.result?.key ? camelot(ref.result.key.root, ref.result.key.scale) : null;
  const selCode = kindOf(f) === 'music' && f.result?.key ? camelot(f.result.key.root, f.result.key.scale) : null;
  const compat = new Set(refCode ? compatibleCodes(refCode) : []);
  const pt = (r, a) => [C + r * Math.cos(a), C + r * Math.sin(a)];
  let out = `<svg class="wheel" viewBox="0 0 268 268" role="img" aria-label="Vòng Camelot">`;
  for (let n = 1; n <= 12; n++) {
    const mid = ((n % 12) * 30 - 90) * Math.PI / 180, a0 = mid - Math.PI / 12, a1 = mid + Math.PI / 12;
    for (const [letter, ro, ri] of [['B', R1, R2], ['A', R2, R3]]) {
      const code = n + letter;
      const [x0, y0] = pt(ro, a0), [x1, y1] = pt(ro, a1), [x2, y2] = pt(ri, a1), [x3, y3] = pt(ri, a0);
      const isRef = code === refCode, isSel = code === selCode, isC = compat.has(code);
      const fill = isRef ? 'var(--accent)' : isC ? 'var(--accent-soft)' : 'var(--panel-2)';
      const stroke = isSel ? 'var(--text)' : 'var(--line)';
      out += `<path d="M${x0},${y0} A${ro},${ro} 0 0 1 ${x1},${y1} L${x2},${y2} A${ri},${ri} 0 0 0 ${x3},${y3} Z" fill="${fill}" stroke="${stroke}" stroke-width="${isSel ? 2.5 : 1}"/>`;
      const [tx, ty] = pt((ro + ri) / 2, mid);
      const { root, scale } = fromCamelot(code);
      const ink = isRef ? 'var(--accent-ink)' : 'var(--text)';
      out += `<text x="${tx}" y="${ty - 3}" text-anchor="middle" font-size="10" font-weight="600" fill="${ink}">${code}</text>`;
      out += `<text x="${tx}" y="${ty + 9}" text-anchor="middle" font-size="9" fill="${isRef ? 'var(--accent-ink)' : 'var(--muted)'}">${keyName(root, scale)}</text>`;
    }
  }
  out += `<text x="${C}" y="${C + 4}" text-anchor="middle" font-size="11" fill="var(--muted)">${refA ? 'REF' : ''}</text></svg>`;
  return out;
}

function fromCamelot(code) {
  const n = parseInt(code, 10), minor = code.endsWith('A');
  for (let r = 0; r < 12; r++) if (camelot(r, minor ? 'minor' : 'major') === code) return { root: r, scale: minor ? 'minor' : 'major' };
  return { root: 0, scale: 'major' };
}
function compatibleCodes(code) {
  const n = parseInt(code, 10), L = code.slice(-1), O = L === 'A' ? 'B' : 'A';
  const w = (x) => mod(x - 1, 12) + 1;
  return [code, w(n - 1) + L, w(n + 1) + L, n + O];
}
function compatList(ref) {
  if (!ref || kindOf(ref) !== 'music' || !ref.result?.key) return '<div class="compat">Chọn một file nhạc có key làm REF để xem các key hợp.</div>';
  const codes = compatibleCodes(camelot(ref.result.key.root, ref.result.key.scale));
  const keys = codes.map((c) => { const k = fromCamelot(c); return `${c} ${keyName(k.root, k.scale)}`; }).join(', ');
  const matches = state.files.filter((f) => f.id !== ref.id && f.status === 'done' && kindOf(f) === 'music' && f.result.key && codes.includes(camelot(f.result.key.root, f.result.key.scale)));
  return `<div class="compat">Hợp với REF mà không cần shift: <b>${keys}</b>${matches.length ? `<br>File đã hợp sẵn: <b>${matches.map((m) => esc(m.name)).join(', ')}</b>` : ''}</div>`;
}

/* ---------------- waveform + playback ---------------- */

const play = { sources: [], start: 0, offset: 0, dur: 0, rate: 1, id: null, raf: 0, mode: null };

function drawWave() {
  const cv = $('#wave');
  const f = byId(state.selId);
  if (!cv || !f?.result) return;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  cv.width = w * dpr; cv.height = h * dpr;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  const css = getComputedStyle(document.documentElement);
  const peaks = f.result.peaks, bins = peaks.length / 2;
  let mx = 0.0001;
  for (let i = 0; i < peaks.length; i++) mx = Math.max(mx, Math.abs(peaks[i]));
  const dur = f.result.duration;
  // beat grid: beat 1 of each bar in accent colour with its bar number
  const bi = beatInfo(f);
  if (bi) {
    g.font = `10px ${css.getPropertyValue('--mono')}`;
    bi.ticks.forEach((t, i) => {
      const x = Math.round(t / dur * w);
      if (bi.isDown(i)) {
        g.fillStyle = css.getPropertyValue('--accent');
        g.globalAlpha = 0.85; g.fillRect(x, 0, 1.5, h); g.globalAlpha = 1;
        if (w / bi.bars > 18) g.fillText(String(bi.barOf(i)), x + 3, 11);
      } else {
        g.fillStyle = css.getPropertyValue('--line');
        g.fillRect(x, 14, 1, h - 14);
      }
    });
  }
  let px = -1;
  if (play.id === f.id && play.sources.length) {
    const t = play.offset + (ctx().currentTime - play.start) * play.rate;
    px = Math.min(1, t / (play.dur || dur)) * w;
  }
  const mid = h / 2;
  for (let x = 0; x < w; x++) {
    const b0 = Math.floor(x / w * bins), b1 = Math.max(b0 + 1, Math.floor((x + 1) / w * bins));
    let lo = 0, hi = 0;
    for (let b = b0; b < b1 && b < bins; b++) { lo = Math.min(lo, peaks[b * 2]); hi = Math.max(hi, peaks[b * 2 + 1]); }
    g.fillStyle = px >= 0 && x <= px ? css.getPropertyValue('--accent') : css.getPropertyValue('--wave');
    const y0 = mid - (hi / mx) * (mid - 4), y1 = mid - (lo / mx) * (mid - 4);
    g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }
  if (px >= 0) { g.fillStyle = css.getPropertyValue('--text'); g.fillRect(px, 0, 1.5, h); }
}

function stop() {
  for (const s of play.sources) { try { s.stop(); } catch (_) { /* not started */ } }
  play.sources = []; play.mode = null;
  cancelAnimationFrame(play.raf);
  drawWave();
}

function startSources(list, offsetSec, rate, dur, id, mode) {
  stop();
  const c = ctx();
  c.resume();
  const t0 = c.currentTime + 0.05;
  for (const { buffer, gain, at } of list) {
    const src = c.createBufferSource();
    src.buffer = buffer;
    const gn = c.createGain(); gn.gain.value = gain;
    src.connect(gn).connect(c.destination);
    const o = at != null ? at : offsetSec;
    if (o < buffer.duration) src.start(t0, o);
    src.onended = () => { if (play.sources[0] === src) stop(); };
    play.sources.push(src);
  }
  Object.assign(play, { start: t0, offset: offsetSec, rate, dur, id, mode });
  const tick = () => { drawWave(); play.raf = requestAnimationFrame(tick); };
  tick();
}

// Metronome over the track: high blip on beat 1, low blip on other beats.
function scheduleClicks(f, offset) {
  const bi = beatInfo(f);
  if (!bi) return;
  const c = ctx();
  bi.ticks.forEach((t, i) => {
    if (t < offset) return;
    const when = play.start + (t - offset);
    const osc = c.createOscillator(), g = c.createGain();
    osc.frequency.value = bi.isDown(i) ? 1760 : 990;
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(bi.isDown(i) ? 0.5 : 0.3, when + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, when + 0.05);
    osc.connect(g).connect(c.destination);
    osc.start(when);
    osc.stop(when + 0.06);
    play.sources.push(osc);
  });
}

const shiftCache = new Map();
async function shiftedBuffer(f) {
  const ref = byId(state.refId);
  const s = shiftFor(f, ref) || { semis: 0, cents: 0 };
  const sp = state.matchSpeed ? speedFor(f, ref) : null;
  const tempo = sp ? sp.ratio : 1;
  const key = `${f.id}|${s.semis}|${s.cents}|${tempo.toFixed(5)}`;
  if (shiftCache.has(key)) return { buffer: shiftCache.get(key), tempo, s };
  toast('Đang render bản pitch shift…', 60000);
  const chans = [];
  for (let c = 0; c < Math.min(2, f.buffer.numberOfChannels); c++) chans.push(f.buffer.getChannelData(c).slice());
  const m = await call({ type: 'shift', token: ++shiftToken, channels: chans, semitones: s.semis + s.cents / 100, tempo }, chans.map((c) => c.buffer));
  const out = ctx().createBuffer(m.channels.length, m.channels[0].length, f.buffer.sampleRate);
  m.channels.forEach((d, i) => out.copyToChannel(d, i));
  shiftCache.set(key, out);
  toast('');
  return { buffer: out, tempo, s };
}

async function doPlay(mode, at = 0) {
  const f = byId(state.selId);
  if (!f?.buffer) return;
  if (mode === 'stop') { stop(); return; }
  try {
    if (mode === 'orig' || mode === 'click') {
      startSources([{ buffer: f.buffer, gain: 1 }], at * f.buffer.duration, 1, f.buffer.duration, f.id, mode);
      if (mode === 'click') scheduleClicks(f, at * f.buffer.duration);
    } else {
      const ref = byId(state.refId);
      const isRef = ref && ref.id === f.id;
      const sh = isRef ? { buffer: f.buffer, tempo: 1 } : await shiftedBuffer(f);
      const list = [{ buffer: sh.buffer, gain: mode === 'mix' ? 0.8 : 1 }];
      if (mode === 'mix' && ref?.buffer && !isRef) list.push({ buffer: ref.buffer, gain: 0.55, at: at * sh.buffer.duration });
      // The waveform shows the original timeline; playback rate maps shifted time back to it.
      startSources(list, at * sh.buffer.duration, 1, sh.buffer.duration, f.id, mode);
    }
  } catch (err) { toast('Lỗi: ' + err.message); }
}

/* ---------------- export ---------------- */

function wav24(buffer) {
  const nch = buffer.numberOfChannels, len = buffer.length, sr = buffer.sampleRate;
  const data = len * nch * 3;
  const ab = new ArrayBuffer(44 + data), v = new DataView(ab);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + data, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, nch, true); v.setUint32(24, sr, true);
  v.setUint32(28, sr * nch * 3, true); v.setUint16(32, nch * 3, true); v.setUint16(34, 24, true);
  w(36, 'data'); v.setUint32(40, data, true);
  const ch = Array.from({ length: nch }, (_, c) => buffer.getChannelData(c));
  let p = 44;
  for (let i = 0; i < len; i++) for (let c = 0; c < nch; c++) {
    let x = Math.max(-1, Math.min(1, ch[c][i]));
    x = Math.round(x < 0 ? x * 8388608 : x * 8388607);
    v.setUint8(p, x & 255); v.setUint8(p + 1, (x >> 8) & 255); v.setUint8(p + 2, (x >> 16) & 255);
    p += 3;
  }
  return new Blob([ab], { type: 'audio/wav' });
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function rowsForExport() {
  const ref = byId(state.refId);
  return state.files.filter((f) => f.status === 'done').map((f) => {
    const r = f.result, k = kindOf(f), s = shiftFor(f, ref), sp = speedFor(f, ref);
    const key = k === 'music' && r.key ? r.key : null;
    const rel = key ? relative(key.root, key.scale) : null;
    return {
      file: f.name,
      is_ref: f.id === state.refId,
      type: KIND_LABEL[k],
      duration_s: +r.duration.toFixed(2),
      key: key ? keyLong(key.root, key.scale) : '',
      key_confidence_pct: key ? Math.round(key.confidence * 100) : '',
      relative_key: rel ? keyLong(rel.root, rel.scale) : '',
      camelot: key ? camelot(key.root, key.scale) : '',
      key_2nd: key?.second ? keyLong(key.second.root, key.second.scale) : '',
      bpm: r.rhythm ? +r.rhythm.bpm.toFixed(2) : '',
      first_downbeat_s: beatInfo(f) ? +beatInfo(f).firstDown.toFixed(3) : '',
      tuning_cents: key ? +r.tuningCents.toFixed(1) : '',
      dominant_note: r.dominant?.midi != null ? noteOf(r.dominant.midi).name : '',
      dominant_hz: r.dominant?.hz ? +r.dominant.hz.toFixed(1) : '',
      lufs: isFinite(r.loud.integrated) ? +r.loud.integrated.toFixed(1) : '',
      true_peak_dbtp: isFinite(r.loud.truePeak) ? +r.loud.truePeak.toFixed(1) : '',
      gain_to_target_db: isFinite(r.loud.integrated) ? +(state.target - r.loud.integrated).toFixed(1) : '',
      shift_semitones: s ? s.semis : '',
      shift_cents: s ? s.cents : '',
      speed_pct: sp ? +(sp.ratio * 100).toFixed(2) : '',
    };
  });
}

/* ---------------- events ---------------- */

const drop = $('#drop');
$('#fileInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#fileInput').click(); } });
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; drop.classList.add('over'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; drop.classList.remove('over'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; drop.classList.remove('over');
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});

$('#rows').addEventListener('click', (e) => {
  const refBtn = e.target.closest('[data-ref]');
  if (refBtn) { e.stopPropagation(); state.refId = +refBtn.dataset.ref; shiftCache.clear(); stop(); render(); return; }
  const kindBtn = e.target.closest('[data-kind]');
  if (kindBtn) {
    e.stopPropagation();
    const f = byId(+kindBtn.dataset.kind);
    const cur = kindOf(f), next = KIND_CYCLE[(KIND_CYCLE.indexOf(cur) + 1) % 3];
    f.kindOverride = next === f.result.kind ? null : next;
    shiftCache.clear(); render(); return;
  }
  const tr = e.target.closest('tr[data-id]');
  if (tr) { const id = +tr.dataset.id; if (id !== state.selId) { stop(); state.selId = id; render(); } }
});

$('#detail').addEventListener('click', async (e) => {
  const p = e.target.closest('[data-play]');
  if (p) { doPlay(p.dataset.play); return; }
  if (e.target.id === 'wave') {
    const rect = e.target.getBoundingClientRect();
    const at = (e.clientX - rect.left) / rect.width;
    doPlay(play.mode && play.id === state.selId ? play.mode : 'orig', at);
    return;
  }
  if (e.target.id === 'dlShift') {
    const f = byId(state.selId);
    try {
      const sh = await shiftedBuffer(f);
      const base = f.name.replace(/\.[^.]+$/, '');
      const tag = `${signed(sh.s.semis)}st${signed(sh.s.cents)}c`.replace(/−/g, '-') + (sh.tempo !== 1 ? `_${(sh.tempo * 100).toFixed(1)}pct` : '');
      download(wav24(sh.buffer), `${base}_shift${tag}.wav`);
    } catch (err) { toast('Lỗi: ' + err.message); }
    return;
  }
  const sh = e.target.closest('[data-shift]');
  if (sh) {
    const f = byId(state.selId);
    f.beatShift = (f.beatShift || 0) + Number(sh.dataset.shift);
    renderDetail();
    return;
  }
  if (e.target.id === 'mkAdd') { placeBeatMarkers(byId(state.selId)); return; }
  if (e.target.id === 'mkClear') {
    const f = byId(state.selId);
    try {
      const n = await host.clearClipBeats(f.rc && f.rc.uid);
      f.applied = 'đã xoá beat marker';
      toast(`Đã xoá ${n} beat marker`);
      renderRows();
    } catch (err) { toast('Lỗi: ' + err.message, 5000); }
    return;
  }
  if (e.target.id === 'rApplyOne') {
    const f = byId(state.selId);
    if (f.id === state.refId && (state.apply.pitch || state.apply.speed)) toast('Clip này là REF: chỉ áp Volume / marker / Keywords');
    await applyToClips([f]);
    return;
  }
  if (e.target.id === 'removeFile') {
    const id = state.selId;
    stop();
    state.files = state.files.filter((f) => f.id !== id);
    for (const k of [...shiftCache.keys()]) if (k.startsWith(id + '|')) shiftCache.delete(k);
    if (state.refId === id) state.refId = state.files.find((f) => f.status === 'done')?.id || state.files[0]?.id || null;
    state.selId = state.files.find((f) => f.status === 'done')?.id || null;
    render();
  }
});
$('#detail').addEventListener('change', (e) => {
  if (e.target.id === 'matchSpeed') { state.matchSpeed = e.target.checked; stop(); renderDetail(); }
  if (e.target.id === 'meter') { const f = byId(state.selId); f.meter = Number(e.target.value); f.beatShift = 0; renderDetail(); }
  if (e.target.id === 'mkMode') { state.markers.mode = e.target.value; save(); renderDetail(); }
  if (e.target.id === 'mkDown') { state.markers.down = e.target.value; save(); renderDetail(); }
  if (e.target.id === 'mkBeat') { state.markers.beat = e.target.value; save(); renderDetail(); }
});

$('#matchMode').addEventListener('change', (e) => { state.mode = e.target.value; shiftCache.clear(); stop(); render(); save(); });
$('#targetLufs').addEventListener('change', (e) => { const v = parseFloat(e.target.value); if (isFinite(v)) { state.target = v; render(); save(); } });
$('#clearAll').addEventListener('click', () => {
  if (!confirm('Xoá toàn bộ danh sách file?')) return;
  stop(); state.files = []; state.refId = null; state.selId = null; shiftCache.clear(); render();
});
$('#exportCsv').addEventListener('click', () => {
  const rows = rowsForExport();
  const cols = Object.keys(rows[0]);
  const q = (v) => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const csv = '﻿' + [cols.join(','), ...rows.map((r) => cols.map((c) => q(r[c])).join(','))].join('\r\n');
  download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'key_bpm_match.csv');
});
$('#exportJson').addEventListener('click', () => {
  download(new Blob([JSON.stringify({ match_mode: state.mode, target_lufs: state.target, files: rowsForExport() }, null, 2)], { type: 'application/json' }), 'key_bpm_match.json');
});
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || /INPUT|SELECT|BUTTON|TEXTAREA/.test(document.activeElement?.tagName)) return;
  if (!byId(state.selId)?.buffer) return;
  e.preventDefault();
  play.sources.length ? stop() : doPlay('orig');
});
window.addEventListener('resize', () => drawWave());

let toastTimer = 0;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  clearTimeout(toastTimer);
  if (!msg) { t.classList.remove('show'); return; }
  t.textContent = msg; t.classList.add('show');
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

function save() { try { localStorage.setItem('kbm-settings', JSON.stringify({ mode: state.mode, target: state.target, apply: state.apply, markers: state.markers })); } catch (_) { /* storage blocked */ } }
try {
  const s = JSON.parse(localStorage.getItem('kbm-settings') || 'null');
  if (s) {
    state.mode = s.mode || state.mode;
    state.target = isFinite(s.target) ? s.target : state.target;
    if (s.apply) { Object.assign(state.apply, s.apply); delete state.apply.beats; }
    if (s.markers) Object.assign(state.markers, s.markers);
  }
} catch (_) { /* storage blocked */ }

if (host) {
  $('#resolveBar').hidden = false;
  $('#drop span').textContent = 'hoặc bấm để chọn · có thể thả 1 bài nhạc làm REF rồi áp cho clip trên timeline';
  for (const el of document.querySelectorAll('[data-opt]')) {
    el.checked = !!state.apply[el.dataset.opt];
    el.addEventListener('change', () => { state.apply[el.dataset.opt] = el.checked; save(); });
  }
  $('#rGet').addEventListener('click', loadSelection);
  $('#rApplyAll').addEventListener('click', () => applyToClips(state.files));
  $('#rUndo').addEventListener('click', undoLast);
}
$('#matchMode').value = state.mode;
$('#targetLufs').value = state.target;
render();

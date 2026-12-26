// Download manager: fetches streams in chunks through the Invidious proxy and stores them as
// Blobs in IndexedDB. Audio and video are stored separately (no muxing needed — the player
// plays them as two synced elements, same as when streaming).
import * as db from './db.js';
import * as api from './api.js';

export const events = new EventTarget();
const emit = (id) => events.dispatchEvent(new CustomEvent('change', { detail: id }));
const controllers = new Map();
let running = false;

const CHUNK = 3 * 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mimeOf = (fmt) => (fmt.type || '').split(';')[0] || 'application/octet-stream';

export async function enqueue(meta, { audioOnly = false, folderId = null } = {}) {
  const existing = await db.get('downloads', meta.id);
  if (existing && existing.status === 'done' && (audioOnly || !existing.audioOnly)) return 'exists';
  if (existing && (existing.status === 'downloading' || existing.status === 'queued')) return 'queued';
  if (existing) await removeBlobs(meta.id);
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
  await db.put('downloads', {
    id: meta.id,
    meta,
    audioOnly,
    quality: api.settings().dlQuality,
    folderId: folderId ?? existing?.folderId ?? null,
    status: 'queued',
    progress: 0,
    addedAt: existing?.addedAt || Date.now(),
  });
  emit(meta.id);
  pump();
  return 'added';
}

async function fetchRanged(url, total, type, onProgress, signal) {
  if (!total) {
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const b = await r.blob();
    onProgress(b.size);
    return new Blob([b], { type });
  }
  const chunks = [];
  let pos = 0;
  while (pos < total) {
    const end = Math.min(pos + CHUNK, total) - 1;
    let attempt = 0;
    for (;;) {
      try {
        // `range` as a query param (understood by googlevideo) avoids a CORS preflight.
        const r = await fetch(`${url}&range=${pos}-${end}`, { signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const b = await r.blob();
        if (!b.size) throw new Error('empty response');
        chunks.push(b);
        pos += b.size;
        break;
      } catch (e) {
        if (signal.aborted || ++attempt >= 4) throw e;
        await sleep(1500 * attempt);
      }
    }
    onProgress(pos);
  }
  return new Blob(chunks, { type });
}

async function runOne(d) {
  const ctl = new AbortController();
  controllers.set(d.id, ctl);
  d.status = 'downloading';
  d.progress = 0;
  d.error = '';
  await db.put('downloads', d);
  emit(d.id);
  try {
    const info = await api.video(d.id);
    if (info.liveNow) throw new Error('Live streams can’t be downloaded');
    const s = api.pickStreams(info, d.quality);
    const parts = [];
    if (s.audio) {
      parts.push({ key: 'a', fmt: s.audio });
      if (!d.audioOnly && s.video) parts.push({ key: 'v', fmt: s.video });
    } else if (s.muxed) {
      parts.push({ key: 'm', fmt: s.muxed });
    } else {
      throw new Error('No downloadable streams');
    }
    const total = parts.reduce((n, p) => n + (+p.fmt.clen || 0), 0) || 1;
    let done = 0;
    let lastSave = 0;
    for (const p of parts) {
      const blob = await fetchRanged(p.fmt.url, +p.fmt.clen || 0, mimeOf(p.fmt), (n) => {
        d.progress = Math.min(1, (done + n) / total);
        emit(d.id);
        if (Date.now() - lastSave > 2000) { lastSave = Date.now(); db.put('downloads', { ...d }); }
      }, ctl.signal);
      done += blob.size;
      await db.put('blobs', { key: `${d.id}:${p.key}`, blob });
    }
    try {
      const r = await fetch(api.thumb(d.id));
      if (r.ok) await db.put('blobs', { key: `${d.id}:t`, blob: await r.blob() });
    } catch { /* thumbnail optional */ }
    d.meta = {
      ...d.meta,
      ...api.toMeta(info),
      description: (info.description || '').slice(0, 5000),
    };
    d.parts = parts.map((p) => p.key);
    d.videoHeight = parts.find((p) => p.key === 'v')?.fmt.height || null;
    d.mimeA = s.audio ? mimeOf(s.audio) : null;
    d.size = done;
    d.status = 'done';
    d.progress = 1;
    d.finishedAt = Date.now();
  } catch (e) {
    if (ctl.signal.aborted) return; // removed while downloading
    d.status = 'error';
    d.error = e.message;
  } finally {
    controllers.delete(d.id);
  }
  if (await db.get('downloads', d.id)) await db.put('downloads', d);
  emit(d.id);
}

async function pump() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      if (!navigator.onLine) break;
      const next = (await db.all('downloads'))
        .filter((x) => x.status === 'queued')
        .sort((a, b) => a.addedAt - b.addedAt)[0];
      if (!next) break;
      await runOne(next);
    }
  } finally {
    running = false;
  }
}

// On startup: anything interrupted (app closed mid-download) goes back in the queue.
export async function resume() {
  for (const d of await db.all('downloads')) {
    if (d.status === 'downloading') { d.status = 'queued'; await db.put('downloads', d); }
  }
  pump();
  window.addEventListener('online', pump);
}

export async function retry(id) {
  const d = await db.get('downloads', id);
  if (!d) return;
  d.status = 'queued';
  await db.put('downloads', d);
  emit(id);
  pump();
}

async function removeBlobs(id) {
  for (const k of ['a', 'v', 'm', 't']) await db.del('blobs', `${id}:${k}`);
}

export async function remove(id) {
  controllers.get(id)?.abort();
  await db.del('downloads', id);
  await removeBlobs(id);
  emit(id);
}

export async function move(id, folderId) {
  const d = await db.get('downloads', id);
  if (!d) return;
  d.folderId = folderId;
  await db.put('downloads', d);
  emit(id);
}

export async function getBlob(id, key) {
  return (await db.get('blobs', `${id}:${key}`))?.blob || null;
}

// Object URLs for offline playback. Caller must revoke them.
export async function getUrls(id) {
  const out = {};
  for (const k of ['a', 'v', 'm', 't']) {
    const b = await getBlob(id, k);
    if (b) out[k] = URL.createObjectURL(b);
  }
  return out;
}

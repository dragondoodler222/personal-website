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

// ---- Import local files (e.g. made with yt-dlp) when no Invidious server can serve a download.
// Files are grouped by the YouTube id yt-dlp puts in its default file names ("Title [id].ext"),
// falling back to the base name. A group may hold: one muxed video, or a video-only + audio
// pair (yt-dlp -f "bv,ba"), or just audio, plus an optional .info.json and thumbnail image.
const YT_ID = /\[([\w-]{11})\](?!.*\[[\w-]{11}\])/; // last [id] in the name
export const isYouTubeId = (id) => /^[\w-]{11}$/.test(id);
const extOf = (n) => (n.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
const AUDIO_EXT = { m4a: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', opus: 'audio/ogg', ogg: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac', webm: 'audio/webm' };
const VIDEO_EXT = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska' };
const IMAGE_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

function classify(f) {
  const n = f.name.toLowerCase();
  if (n.endsWith('.info.json')) return 'info';
  const e = extOf(n);
  if (f.type.startsWith('image/') || IMAGE_EXT[e]) return 'image';
  if (f.type.startsWith('audio/') || (AUDIO_EXT[e] && e !== 'webm')) return 'audio';
  if (f.type.startsWith('video/') || VIDEO_EXT[e]) return 'video';
  return null;
}
const groupKey = (name) => name.match(YT_ID)?.[1]
  || name.replace(/\.info\.json$/i, '').replace(/\.[a-z0-9]+$/i, '').replace(/\.f[\w-]+$/i, '');

// Duration / size of a media file, read by loading its metadata.
function probe(blob, kind) {
  return new Promise((resolve) => {
    const el = document.createElement(kind);
    const url = URL.createObjectURL(blob);
    const done = (r) => { URL.revokeObjectURL(url); el.removeAttribute('src'); resolve(r); };
    el.preload = 'metadata';
    el.muted = true;
    el.onloadedmetadata = () => done({ duration: el.duration, height: el.videoHeight || 0, hasVideo: !!el.videoWidth });
    el.onerror = () => done(null);
    setTimeout(() => done(null), 8000);
    el.src = url;
  });
}

const ytdlpDate = (s) => (/^\d{8}$/.test(s || '') ? Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) / 1000 : 0);

export async function importFiles(files, { folderId = null } = {}) {
  const groups = new Map();
  for (const f of files) {
    const kind = classify(f);
    if (!kind) continue;
    const k = groupKey(f.name);
    if (!groups.has(k)) groups.set(k, { key: k, audio: [], video: [], image: [], info: [] });
    groups.get(k)[kind].push(f);
  }
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
  const results = [];
  for (const g of groups.values()) {
    if (!g.audio.length && !g.video.length) continue;
    try {
      let info = {};
      if (g.info[0]) { try { info = JSON.parse(await g.info[0].text()); } catch { /* ignore bad json */ } }
      const id = isYouTubeId(info.id || '') ? info.id : (isYouTubeId(g.key) ? g.key : `file-${Math.random().toString(36).slice(2, 10)}`);
      const largest = (arr) => [...arr].sort((a, b) => b.size - a.size)[0];
      let vFile = largest(g.video);
      let aFile = largest(g.audio);
      const vMeta = vFile ? await probe(vFile, 'video') : null;
      // A "video" file with no picture (e.g. audio-only .mp4/.webm) is treated as audio.
      if (vFile && vMeta && !vMeta.hasVideo && !aFile) { aFile = vFile; vFile = null; }
      const aMeta = aFile ? await probe(aFile, 'audio') : null;
      const parts = [];
      const typeOf = (f, table) => f.type || table[extOf(f.name)] || 'application/octet-stream';
      if (vFile && aFile) {
        // Separate streams, played as synced elements just like Invidious downloads.
        parts.push({ key: 'a', blob: new Blob([aFile], { type: typeOf(aFile, AUDIO_EXT) }) });
        parts.push({ key: 'v', blob: new Blob([vFile], { type: typeOf(vFile, VIDEO_EXT) }) });
      } else if (vFile) {
        parts.push({ key: 'm', blob: new Blob([vFile], { type: typeOf(vFile, VIDEO_EXT) }) });
      } else {
        parts.push({ key: 'a', blob: new Blob([aFile], { type: typeOf(aFile, AUDIO_EXT) }) });
      }
      const existing = await db.get('downloads', id);
      if (existing) { controllers.get(id)?.abort(); await removeBlobs(id); }
      for (const p of parts) await db.put('blobs', { key: `${id}:${p.key}`, blob: p.blob });
      let thumb = g.image[0] ? new Blob([g.image[0]], { type: typeOf(g.image[0], IMAGE_EXT) }) : null;
      if (!thumb && isYouTubeId(id)) {
        try { const r = await fetch(api.thumb(id)); if (r.ok) thumb = await r.blob(); } catch { /* offline */ }
      }
      if (thumb) await db.put('blobs', { key: `${id}:t`, blob: thumb });
      const fileTitle = (vFile || aFile).name.replace(/\.[a-z0-9]+$/i, '').replace(/\.f[\w-]+$/i, '').replace(/\s*\[[\w-]{11}\]\s*$/, '').trim();
      const meta = {
        ...(existing?.meta || {}),
        id,
        title: info.title || existing?.meta?.title || fileTitle || 'Imported video',
        author: info.channel || info.uploader || existing?.meta?.author || '',
        authorId: (info.channel_id && info.channel_id.startsWith('UC') ? info.channel_id : '') || existing?.meta?.authorId || '',
        lengthSeconds: Math.round(info.duration || vMeta?.duration || aMeta?.duration || 0) || 0,
        published: info.timestamp || ytdlpDate(info.upload_date) || existing?.meta?.published || 0,
        viewCount: info.view_count || existing?.meta?.viewCount || 0,
        live: false,
        description: (info.description || existing?.meta?.description || '').slice(0, 5000),
      };
      await db.put('downloads', {
        id,
        meta,
        audioOnly: !vFile,
        quality: vMeta?.height || null,
        folderId: folderId ?? existing?.folderId ?? null,
        status: 'done',
        progress: 1,
        addedAt: existing?.addedAt || Date.now(),
        finishedAt: Date.now(),
        parts: parts.map((p) => p.key),
        videoHeight: vFile ? vMeta?.height || null : null,
        size: parts.reduce((n, p) => n + p.blob.size, 0),
        imported: true,
      });
      emit(id);
      results.push({ id, title: meta.title, ok: true });
    } catch (e) {
      results.push({ title: g.key, ok: false, error: e.message });
    }
  }
  return results;
}

// Settings + Invidious API client with automatic failover across instances.

// ---------- settings (localStorage) ----------
const DEFAULTS = {
  instances: ['https://yt.chocolatemoo53.com'],
  quality: 360,            // max video height for streaming
  dlQuality: 360,          // max video height for downloads
  audioOnly: false,        // start videos in audio-only mode
  mix: true,               // iOS: mix with other apps' audio (Spotify) via audioSession "ambient"
  volume: 1,               // 0..2 gain
  webAudio: true,          // route audio through Web Audio (needed for the volume slider on iOS)
  speed: 1,
  keepAwake: true,         // keep the screen on while a video (not audio-only) is playing
  autoplay: true,          // play next item in the queue when one ends
  autoRelated: false,      // when queue runs out, play a related video
  history: true,
  sponsorblock: ['sponsor', 'selfpromo', 'interaction'],
  feedMaxAgeMin: 30,
};
const KEY = 'tube.settings';
let cur;
export function settings() {
  if (!cur) {
    try { cur = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { cur = { ...DEFAULTS }; }
  }
  return cur;
}
export function setSetting(k, v) {
  settings()[k] = v;
  localStorage.setItem(KEY, JSON.stringify(cur));
}
export const DEFAULT_INSTANCES = DEFAULTS.instances;

// ---------- request with failover ----------
let good = sessionStorage.getItem('tube.goodInstance') || '';

function order() {
  const list = settings().instances.length ? settings().instances : DEFAULTS.instances;
  return good && list.includes(good) ? [good, ...list.filter((x) => x !== good)] : list.slice();
}

async function fetchJSON(url, timeout = 15000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    if (j && !Array.isArray(j) && j.error) throw new Error(j.error);
    return j;
  } finally {
    clearTimeout(t);
  }
}

async function req(path) {
  if (navigator.onLine === false) throw new Error('You are offline');
  let lastErr;
  for (const base of order()) {
    try {
      const j = await fetchJSON(base.replace(/\/$/, '') + path);
      if (good !== base) { good = base; sessionStorage.setItem('tube.goodInstance', base); }
      return j;
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`Couldn't reach any server (${lastErr?.message || 'unknown error'}). Check Settings → Servers.`);
}

const enc = encodeURIComponent;
export const search = (q, page = 1, type = 'all') => req(`/api/v1/search?q=${enc(q)}&page=${page}&type=${type}`);
export const suggestions = (q) => req(`/api/v1/search/suggestions?q=${enc(q)}`).then((r) => r.suggestions || []);
export const video = (id) => req(`/api/v1/videos/${enc(id)}?local=true`);
export const channel = (id) => req(`/api/v1/channels/${enc(id)}`);
export const channelVideos = (id, cont) => req(`/api/v1/channels/${enc(id)}/videos${cont ? `?continuation=${enc(cont)}` : ''}`);
export const playlist = (id, page = 1) => req(`/api/v1/playlists/${enc(id)}?page=${page}`);
export const trending = () => req('/api/v1/trending');
export const comments = (id, { sort = 'top', continuation = '' } = {}) =>
  req(`/api/v1/comments/${enc(id)}?sort_by=${sort}${continuation ? `&continuation=${enc(continuation)}` : ''}`);

// ---------- helpers ----------
export const thumb = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

export function toMeta(x) {
  return {
    id: x.videoId,
    title: x.title || '',
    author: x.author || '',
    authorId: x.authorId || '',
    lengthSeconds: x.lengthSeconds || 0,
    published: x.published || 0,
    viewCount: x.viewCount || 0,
    live: !!(x.liveNow || x.isUpcoming),
  };
}

export function bestAvatar(thumbs = []) {
  const t = [...thumbs].sort((a, b) => (b.width || 0) - (a.width || 0)).find((x) => (x.width || 0) <= 176) || thumbs[0];
  if (!t) return '';
  return t.url.startsWith('//') ? `https:${t.url}` : t.url;
}

// Pick streams playable on iOS Safari: AAC audio + H.264 video-only (or a muxed stream as fallback).
export function pickStreams(v, maxHeight) {
  const af = v.adaptiveFormats || [];
  const audio = af.find((f) => f.itag === '140')
    || af.find((f) => f.type?.startsWith('audio/mp4'))
    || af.find((f) => f.type?.startsWith('audio/'));
  const videos = af
    .filter((f) => f.type?.startsWith('video/mp4') && f.type.includes('avc1'))
    .map((f) => ({ ...f, height: parseInt(f.qualityLabel || f.resolution, 10) || 0 }))
    .sort((a, b) => a.height - b.height);
  const video = [...videos].reverse().find((f) => f.height <= maxHeight) || videos[0] || null;
  const muxed = (v.formatStreams || [])
    .map((f) => ({ ...f, height: parseInt(f.qualityLabel || f.resolution, 10) || 0 }))
    .sort((a, b) => b.height - a.height)
    .find((f) => f.height <= Math.max(maxHeight, 360)) || (v.formatStreams || [])[0] || null;
  const heights = [...new Set(videos.map((f) => f.height))];
  return { audio, video, muxed, heights };
}

// Find working public instances (API enabled, CORS, streams via local proxy).
export async function discoverInstances(onStatus = () => {}) {
  const list = await fetchJSON('https://api.invidious.io/instances.json?sort_by=health');
  const candidates = list
    .filter(([, i]) => i.type === 'https')
    .map(([name, i]) => i.uri || `https://${name}`);
  const ok = [];
  await Promise.all(candidates.map(async (base) => {
    try {
      const j = await fetchJSON(`${base}/api/v1/videos/jNQXAC9IVRw?local=true`, 12000);
      if ((j.adaptiveFormats || []).length || (j.formatStreams || []).length) ok.push(base);
      onStatus(`${base}: works`);
    } catch (e) {
      onStatus(`${base}: ${e.message}`);
    }
  }));
  return ok;
}

export async function testInstance(base) {
  const t0 = performance.now();
  const j = await fetchJSON(`${base.replace(/\/$/, '')}/api/v1/videos/jNQXAC9IVRw?local=true`, 12000);
  if (!(j.adaptiveFormats || []).length && !(j.formatStreams || []).length) throw new Error('no streams');
  return Math.round(performance.now() - t0);
}

// SponsorBlock (CORS-enabled public API)
export async function sponsorSegments(id, categories) {
  if (!categories.length || navigator.onLine === false) return [];
  try {
    const r = await fetch(`https://sponsor.ajay.app/api/skipSegments?videoID=${enc(id)}&categories=${enc(JSON.stringify(categories))}`);
    if (!r.ok) return [];
    return (await r.json()).map((s) => ({ start: s.segment[0], end: s.segment[1], category: s.category }));
  } catch {
    return [];
  }
}

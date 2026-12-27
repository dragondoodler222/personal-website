import * as db from './db.js';
import * as api from './api.js';
import { settings, setSetting } from './api.js';
import { Engine } from './player.js';
import * as dl from './downloads.js';

// ============================================================ utilities
const $ = (s, r = document) => r.querySelector(s);
const view = $('#view');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10);

function fmtTime(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
}
function fmtCount(n) {
  if (!n) return '';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace(/\.0$/, '')}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}
function fmtAgo(sec) {
  if (!sec) return '';
  const d = Date.now() / 1000 - sec;
  if (d < 0) return 'upcoming';
  const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [u, s] of units) if (d >= s) { const n = Math.floor(d / s); return `${n} ${u}${n > 1 ? 's' : ''} ago`; }
  return 'just now';
}
const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// Bottom action sheet. actions: [{label, fn, danger, sub}] or strings as section headers.
function sheet(title, actions) {
  const s = $('#sheet'); const b = $('#sheet-backdrop');
  s.innerHTML = `${title ? `<div class="sheet-title">${esc(title)}</div>` : ''}${actions.map((a, i) => (typeof a === 'string'
    ? `<div class="sheet-sec">${esc(a)}</div>`
    : `<button data-i="${i}" class="${a.danger ? 'danger' : ''}">${esc(a.label)}${a.sub ? `<small>${esc(a.sub)}</small>` : ''}</button>`)).join('')}
    <button class="cancel">Cancel</button>`;
  s.hidden = false; b.hidden = false;
  const close = () => { s.hidden = true; b.hidden = true; s.onclick = null; };
  b.onclick = close;
  s.onclick = (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    close();
    const a = actions[btn.dataset.i];
    if (a && a.fn) a.fn();
  };
}

// ============================================================ shared state
const metas = new Map();               // videoId -> meta (anything we've rendered)
const remember = (m) => { if (m?.id) metas.set(m.id, { ...metas.get(m.id), ...m }); return m; };
const historyMap = new Map();          // videoId -> history row
const downloadsMap = new Map();        // videoId -> download row
const subsSet = new Set();             // authorIds followed

async function loadState() {
  for (const h of await db.all('history')) historyMap.set(h.id, h);
  for (const d of await db.all('downloads')) downloadsMap.set(d.id, d);
  for (const s of await db.all('subs')) subsSet.add(s.authorId);
  // built-in lists
  for (const [id, name] of [['watchlater', 'Watch later'], ['favorites', 'Favorites']]) {
    if (!(await db.get('lists', id))) await db.put('lists', { id, name, items: [], created: Date.now(), builtin: true });
  }
}

// ============================================================ rendering helpers
function card(m, ctx = '') {
  remember(m);
  const h = historyMap.get(m.id);
  const pct = h && h.duration ? Math.min(100, (h.position / h.duration) * 100) : 0;
  const d = downloadsMap.get(m.id);
  const badge = d ? (d.status === 'done' ? `<span class="badge dl">${d.audioOnly ? '♪' : '↓'}</span>` : '<span class="badge">…</span>') : '';
  const sub = [m.author, m.viewCount ? `${fmtCount(m.viewCount)} views` : '', fmtAgo(m.published)].filter(Boolean).join(' · ');
  return `<div class="card" data-play="${esc(m.id)}" data-ctx="${esc(ctx)}">
    <div class="thumb"><img loading="lazy" src="${api.thumb(m.id)}" alt="" onerror="this.style.visibility='hidden'">
      ${m.live ? '<span class="dur live">LIVE</span>' : (m.lengthSeconds ? `<span class="dur">${fmtTime(m.lengthSeconds)}</span>` : '')}
      ${badge}${pct > 2 ? `<div class="prog"><div style="width:${pct}%"></div></div>` : ''}
    </div>
    <div class="meta"><div class="t">${esc(m.title)}</div><div class="s">${esc(sub)}</div></div>
    <button class="more" data-more="${esc(m.id)}" data-ctx="${esc(ctx)}" aria-label="More">⋯</button>
  </div>`;
}
const cards = (list, ctx) => (list.length ? list.map((m) => card(m, ctx)).join('') : '<p class="empty">Nothing here yet.</p>');

function channelRow(c) {
  const followed = subsSet.has(c.authorId);
  return `<div class="row-item" data-href="#/channel/${esc(c.authorId)}">
    <img class="avatar" src="${esc(api.bestAvatar(c.authorThumbnails) || c.thumb || '')}" alt="" onerror="this.style.visibility='hidden'">
    <div class="meta"><div class="t">${esc(c.author)}</div><div class="s">${esc([c.subCount ? `${fmtCount(c.subCount)} subscribers` : '', c.videoCount ? `${c.videoCount} videos` : ''].filter(Boolean).join(' · '))}</div></div>
    <button class="btn small ${followed ? '' : 'primary'}" data-follow="${esc(c.authorId)}" data-name="${esc(c.author)}" data-thumb="${esc(api.bestAvatar(c.authorThumbnails) || c.thumb || '')}">${followed ? 'Following' : 'Follow'}</button>
  </div>`;
}

function playlistRow(p) {
  const t = p.playlistThumbnail || (p.videos?.[0] ? api.thumb(p.videos[0].videoId) : '');
  return `<div class="row-item" data-href="#/playlist/${esc(p.playlistId)}">
    <img class="pl-thumb" src="${esc(t)}" alt="" onerror="this.style.visibility='hidden'">
    <div class="meta"><div class="t">${esc(p.title)}</div><div class="s">${esc(p.author || '')} · ${p.videoCount ?? '?'} videos</div></div>
  </div>`;
}

const errorBox = (e) => `<div class="error-box"><p>${esc(e.message || e)}</p><button class="btn" onclick="location.reload()">Retry</button></div>`;
const loading = '<div class="loading"><div class="spinner"></div></div>';

function setTitle(t, actionsHtml = '') {
  $('#title').textContent = t;
  $('#top-actions').innerHTML = actionsHtml;
}

// ============================================================ router
const TABS = ['feed', 'search', 'library', 'downloads', 'settings'];
let routeToken = 0;
const scrolls = new Map();
let currentHash = '';
let viewQueue = null; // when set, tapping a card in this view queues the whole list

function render(tk, html) {
  if (tk !== routeToken) return false;
  view.innerHTML = html;
  return true;
}

async function route() {
  scrolls.set(currentHash, window.scrollY);
  currentHash = location.hash || '#/feed';
  const [path, qs] = currentHash.slice(2).split('?');
  const parts = path.split('/').map(decodeURIComponent);
  const name = parts[0] || 'feed';
  const params = new URLSearchParams(qs || '');
  const tk = ++routeToken;
  viewQueue = null;
  document.querySelectorAll('#tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === (TAB_OF[name] || name)));
  $('#back').hidden = TABS.includes(name) && parts.length === 1 && !params.toString();
  view.innerHTML = loading;
  view.onclick = null; view.onchange = null;
  setTitle('');
  const fn = ROUTES[name] || viewFeed;
  try {
    await fn(parts.slice(1), params, tk);
  } catch (e) {
    console.error(e);
    render(tk, errorBox(e));
  }
  if (tk === routeToken) window.scrollTo(0, scrolls.get(currentHash) || 0);
}
const TAB_OF = { list: 'library', history: 'library', subs: 'library', queue: 'library', playlist: 'library', channel: 'search' };

// ============================================================ views
async function viewFeed(_, params, tk) {
  setTitle('Feed', '<button class="icon-btn" id="feed-refresh" aria-label="Refresh">⟳</button>');
  const subs = await db.all('subs');
  if (!subs.length) {
    render(tk, `<div class="notice">Follow channels to build your feed. Find them through Search, or import your subscriptions in <a href="#/subs">Library → Following</a>.</div><h3 class="sec">Trending</h3>${loading}`);
    const items = (await api.trending()).filter((x) => x.type === 'video' || x.videoId).map(api.toMeta);
    viewQueue = null;
    render(tk, `<div class="notice">Follow channels to build your feed. Find them through Search, or import your subscriptions in <a href="#/subs">Library → Following</a>.</div><h3 class="sec">Trending</h3>${cards(items)}`);
    return;
  }
  const filter = params.get('f') || 'all';
  const draw = (feed, status = '') => {
    let items = feed?.items || [];
    if (filter === 'unwatched') items = items.filter((m) => !historyMap.has(m.id));
    if (filter === 'long') items = items.filter((m) => m.lengthSeconds > 180);
    render(tk, `<div class="chips">
        ${[['all', 'All'], ['unwatched', 'Unwatched'], ['long', 'No shorts']].map(([k, l]) => `<a class="chip ${filter === k ? 'on' : ''}" href="#/feed${k === 'all' ? '' : `?f=${k}`}">${l}</a>`).join('')}
      </div>
      ${status ? `<div class="status">${esc(status)}</div>` : ''}
      ${feed ? `<div class="status">Updated ${fmtAgo(feed.time / 1000)}${feed.failed ? ` · ${feed.failed} channel(s) failed` : ''}</div>` : ''}
      ${cards(items)}`);
  };
  const cached = await db.get('cache', 'feed');
  const feed = cached?.value ? { ...cached.value, time: cached.time } : null;
  draw(feed, feed ? '' : 'Loading feed…');
  const doRefresh = async () => {
    draw(feed, 'Refreshing…');
    try {
      const fresh = await refreshFeed(subs, (done) => tk === routeToken && $('.status') && ($('.status').textContent = `Refreshing… ${done}/${subs.length}`));
      draw({ ...fresh, time: Date.now() });
    } catch (e) {
      draw(feed, e.message);
    }
  };
  $('#feed-refresh').onclick = doRefresh;
  const stale = !feed || Date.now() - feed.time > settings().feedMaxAgeMin * 60000;
  if (stale && navigator.onLine) doRefresh();
}

async function refreshFeed(subs, onProgress) {
  const items = []; let failed = 0; let done = 0;
  const queue = subs.slice();
  const worker = async () => {
    while (queue.length) {
      const s = queue.shift();
      try {
        const r = await api.channelVideos(s.authorId);
        const vids = (r.videos || r || []).map(api.toMeta);
        items.push(...vids.slice(0, 15));
        if (vids[0] && (s.author === s.authorId || !s.author)) { s.author = vids[0].author; await db.put('subs', s); }
      } catch { failed++; }
      onProgress(++done);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (!items.length && failed) throw new Error('Couldn’t load the feed — the server may be down.');
  const seen = new Set();
  const out = items.sort((a, b) => b.published - a.published).filter((m) => !seen.has(m.id) && seen.add(m.id)).slice(0, 250);
  const value = { items: out, failed };
  await db.cacheSet('feed', value);
  return value;
}

// ---- search
const searchState = { key: '', items: [], page: 1, more: true };
function recentSearches() { try { return JSON.parse(localStorage.getItem('tube.recent') || '[]'); } catch { return []; } }
function addRecent(q) { localStorage.setItem('tube.recent', JSON.stringify([q, ...recentSearches().filter((x) => x !== q)].slice(0, 20))); }

function parseYouTubeUrl(q) {
  let m = q.match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/live\/|\/embed\/)([\w-]{11})/);
  if (m) return { video: m[1] };
  m = q.match(/[?&]list=([\w-]+)/);
  if (m) return { playlist: m[1] };
  m = q.match(/\/channel\/(UC[\w-]{22})/);
  if (m) return { channel: m[1] };
  return null;
}

async function viewSearch(_, params, tk) {
  const q = params.get('q') || '';
  const type = params.get('type') || 'all';
  setTitle('Search');
  const types = [['all', 'All'], ['video', 'Videos'], ['channel', 'Channels'], ['playlist', 'Playlists']];
  render(tk, `<form id="search-form" class="search-bar">
      <input id="q" type="search" placeholder="Search or paste a YouTube link" value="${esc(q)}" autocomplete="off" enterkeyhint="search">
    </form>
    <div id="suggest"></div>
    ${q ? `<div class="chips">${types.map(([k, l]) => `<a class="chip ${type === k ? 'on' : ''}" href="#/search?q=${encodeURIComponent(q)}&type=${k}">${l}</a>`).join('')}</div>` : ''}
    <div id="results">${q ? loading : recentHtml()}</div>`);
  const input = $('#q');
  const go = (text) => {
    text = text.trim(); if (!text) return;
    const link = parseYouTubeUrl(text);
    if (link?.video) { input.blur(); playNow({ id: link.video, title: 'Loading…' }); return; }
    if (link?.playlist) { location.hash = `#/playlist/${link.playlist}`; return; }
    if (link?.channel) { location.hash = `#/channel/${link.channel}`; return; }
    addRecent(text);
    location.hash = `#/search?q=${encodeURIComponent(text)}&type=${type}`;
  };
  $('#search-form').onsubmit = (e) => { e.preventDefault(); input.blur(); go(input.value); };
  let sugTimer;
  input.oninput = () => {
    clearTimeout(sugTimer);
    const v = input.value.trim();
    if (!v) { $('#suggest').innerHTML = ''; return; }
    sugTimer = setTimeout(async () => {
      try {
        const s = await api.suggestions(v);
        if (input.value.trim() !== v) return;
        $('#suggest').innerHTML = s.slice(0, 8).map((x) => `<button class="sugg" data-s="${esc(x)}">${esc(x)}</button>`).join('');
      } catch { /* ignore */ }
    }, 250);
  };
  $('#suggest').onclick = (e) => { const b = e.target.closest('[data-s]'); if (b) go(b.dataset.s); };
  if (!q) {
    $('#results').onclick = (e) => {
      const b = e.target.closest('[data-s]'); if (b) go(b.dataset.s);
      if (e.target.id === 'clear-recent') { localStorage.removeItem('tube.recent'); $('#results').innerHTML = recentHtml(); }
    };
    setTimeout(() => input.focus(), 50);
    return;
  }
  const key = `${q}|${type}`;
  const draw = () => {
    if (tk !== routeToken) return;
    $('#results').innerHTML = searchState.items.map((x) => {
      if (x.type === 'channel') return channelRow(x);
      if (x.type === 'playlist') return playlistRow(x);
      if (x.type === 'video') return card(api.toMeta(x));
      return '';
    }).join('') + (searchState.more ? '<button class="btn wide" id="more-results">Load more</button>' : '');
    const more = $('#more-results');
    if (more) more.onclick = async () => {
      more.disabled = true; more.textContent = 'Loading…';
      try {
        const r = await api.search(q, searchState.page + 1, type);
        searchState.page++;
        searchState.items.push(...r);
        searchState.more = r.length > 0;
      } catch (e) { toast(e.message); }
      draw();
    };
  };
  if (searchState.key !== key) {
    const r = await api.search(q, 1, type);
    Object.assign(searchState, { key, items: r, page: 1, more: r.length > 0 });
  }
  draw();
}
function recentHtml() {
  const r = recentSearches();
  if (!r.length) return '<p class="empty">Search YouTube, or paste a video, playlist or channel link.</p>';
  return `<h3 class="sec">Recent <button class="link" id="clear-recent">Clear</button></h3>${r.map((x) => `<button class="sugg" data-s="${esc(x)}">↺ ${esc(x)}</button>`).join('')}`;
}

// ---- channel
async function viewChannel([id], _, tk) {
  setTitle('Channel');
  const [info, vids] = await Promise.all([api.channel(id).catch(() => null), api.channelVideos(id)]);
  let items = (vids.videos || []).map(api.toMeta);
  let cont = vids.continuation;
  const name = info?.author || items[0]?.author || 'Channel';
  setTitle(name);
  const avatar = api.bestAvatar(info?.authorThumbnails || []);
  const draw = () => {
    viewQueue = items;
    render(tk, `<div class="chan-head">
        ${avatar ? `<img class="avatar big" src="${esc(avatar)}" alt="">` : ''}
        <div><div class="t">${esc(name)}</div><div class="s">${info?.subCount ? `${fmtCount(info.subCount)} subscribers` : ''}</div></div>
        <button class="btn small ${subsSet.has(id) ? '' : 'primary'}" data-follow="${esc(id)}" data-name="${esc(name)}" data-thumb="${esc(avatar)}">${subsSet.has(id) ? 'Following' : 'Follow'}</button>
      </div>
      <div class="btn-bar"><button class="btn" id="ch-play">▶ Play all</button><button class="btn" id="ch-shuffle">⤮ Shuffle</button></div>
      ${cards(items)}
      ${cont ? '<button class="btn wide" id="ch-more">Load more</button>' : ''}`);
    $('#ch-play').onclick = () => playQueue(items, 0);
    $('#ch-shuffle').onclick = () => playQueue(shuffle(items), 0);
    const more = $('#ch-more');
    if (more) more.onclick = async () => {
      more.disabled = true; more.textContent = 'Loading…';
      try {
        const r = await api.channelVideos(id, cont);
        items = items.concat((r.videos || []).map(api.toMeta));
        cont = r.continuation;
        const y = window.scrollY; draw(); window.scrollTo(0, y);
      } catch (e) { toast(e.message); more.disabled = false; more.textContent = 'Load more'; }
    };
  };
  draw();
}

// ---- remote (YouTube) playlist
async function viewPlaylist([id], _, tk) {
  setTitle('Playlist');
  let page = 1;
  const p = await api.playlist(id, page);
  let items = (p.videos || []).map(api.toMeta);
  const saved = await db.get('remote', id);
  setTitle(p.title);
  const draw = () => {
    viewQueue = items;
    render(tk, `<div class="pl-head"><div class="t">${esc(p.title)}</div><div class="s">${esc(p.author || '')} · ${p.videoCount} videos</div></div>
      <div class="btn-bar">
        <button class="btn" id="pl-play">▶ Play all</button><button class="btn" id="pl-shuffle">⤮ Shuffle</button>
        <button class="btn" id="pl-save">${saved ? '★ Saved' : '☆ Save'}</button><button class="btn" id="pl-more-act">⋯</button>
      </div>
      ${cards(items)}
      ${items.length < p.videoCount ? '<button class="btn wide" id="pl-more">Load more</button>' : ''}`);
    $('#pl-play').onclick = () => playQueue(items, 0);
    $('#pl-shuffle').onclick = () => playQueue(shuffle(items), 0);
    $('#pl-save').onclick = async () => {
      if (await db.get('remote', id)) { await db.del('remote', id); toast('Removed from Library'); } else {
        await db.put('remote', { id, title: p.title, author: p.author, count: p.videoCount, thumb: items[0] ? api.thumb(items[0].id) : '', savedAt: Date.now() });
        toast('Saved to Library');
      }
      route();
    };
    $('#pl-more-act').onclick = () => sheet(p.title, [
      { label: 'Copy into a new local list', fn: async () => { const all = await loadAllPlaylist(id, p, items); const lid = uid(); await db.put('lists', { id: lid, name: p.title, items: all, created: Date.now() }); toast(`Created list with ${all.length} videos`); } },
      { label: 'Download all (video)', fn: async () => downloadMany(await loadAllPlaylist(id, p, items), false) },
      { label: 'Download all (audio only)', fn: async () => downloadMany(await loadAllPlaylist(id, p, items), true) },
    ]);
    const more = $('#pl-more');
    if (more) more.onclick = async () => {
      more.disabled = true; more.textContent = 'Loading…';
      try {
        const r = await api.playlist(id, ++page);
        const add = (r.videos || []).map(api.toMeta).filter((m) => !items.some((x) => x.id === m.id));
        items = items.concat(add);
        if (!add.length) p.videoCount = items.length;
        const y = window.scrollY; draw(); window.scrollTo(0, y);
      } catch (e) { toast(e.message); }
    };
  };
  draw();
}
async function loadAllPlaylist(id, p, items) {
  let all = items.slice(); let page = Math.ceil(items.length / 100) + 1;
  while (all.length < p.videoCount && page < 30) {
    const r = await api.playlist(id, page++);
    const add = (r.videos || []).map(api.toMeta).filter((m) => !all.some((x) => x.id === m.id));
    if (!add.length) break;
    all = all.concat(add);
  }
  return all;
}

// ---- library
async function viewLibrary(_, __, tk) {
  setTitle('Library', '<button class="icon-btn" id="new-list" aria-label="New list">＋</button>');
  const lists = (await db.all('lists')).sort((a, b) => (b.builtin - a.builtin) || a.created - b.created);
  const remote = (await db.all('remote')).sort((a, b) => b.savedAt - a.savedAt);
  const subs = await db.all('subs');
  const thumbOf = (l) => (l.items[0] ? api.thumb(l.items[0].id) : '');
  render(tk, `
    <div class="tiles">
      <a class="tile" href="#/history"><span>🕘</span>History<small>${historyMap.size}</small></a>
      <a class="tile" href="#/subs"><span>👤</span>Following<small>${subs.length}</small></a>
      <a class="tile" href="#/queue"><span>☰</span>Queue<small>${P.queue.length}</small></a>
    </div>
    <h3 class="sec">My lists</h3>
    ${lists.map((l) => `<div class="row-item" data-href="#/list/${esc(l.id)}">
      <img class="pl-thumb" src="${esc(thumbOf(l))}" alt="" onerror="this.style.visibility='hidden'">
      <div class="meta"><div class="t">${esc(l.name)}</div><div class="s">${l.items.length} videos</div></div></div>`).join('')}
    <h3 class="sec">Saved playlists</h3>
    ${remote.length ? remote.map((r) => `<div class="row-item" data-href="#/playlist/${esc(r.id)}">
      <img class="pl-thumb" src="${esc(r.thumb)}" alt="" onerror="this.style.visibility='hidden'">
      <div class="meta"><div class="t">${esc(r.title)}</div><div class="s">${esc(r.author || '')} · ${r.count} videos</div></div></div>`).join('')
    : '<p class="empty">Save YouTube playlists from a playlist page.</p>'}`);
  $('#new-list').onclick = async () => { const l = await newList(); if (l) route(); };
}
async function newList() {
  const name = prompt('List name');
  if (!name?.trim()) return null;
  const l = { id: uid(), name: name.trim(), items: [], created: Date.now() };
  await db.put('lists', l);
  return l;
}

async function viewList([id], _, tk) {
  const l = await db.get('lists', id);
  if (!l) { render(tk, '<p class="empty">List not found.</p>'); return; }
  setTitle(l.name, '<button class="icon-btn" id="list-menu" aria-label="List options">⋯</button>');
  viewQueue = l.items;
  render(tk, `<div class="btn-bar"><button class="btn" id="l-play">▶ Play all</button><button class="btn" id="l-shuffle">⤮ Shuffle</button></div>
    ${cards(l.items, `list:${id}`)}`);
  $('#l-play').onclick = () => playQueue(l.items, 0);
  $('#l-shuffle').onclick = () => playQueue(shuffle(l.items), 0);
  $('#list-menu').onclick = () => sheet(l.name, [
    ...(l.builtin ? [] : [{ label: 'Rename', fn: async () => { const n = prompt('New name', l.name); if (n?.trim()) { l.name = n.trim(); await db.put('lists', l); route(); } } }]),
    { label: 'Download all (video)', fn: () => downloadMany(l.items, false) },
    { label: 'Download all (audio only)', fn: () => downloadMany(l.items, true) },
    { label: 'Add all to queue', fn: () => { l.items.forEach((m) => P.queue.push(m)); toast(`Queued ${l.items.length}`); P.renderInfo(); } },
    { label: 'Clear list', danger: true, fn: async () => { if (confirm('Remove every video from this list?')) { l.items = []; await db.put('lists', l); route(); } } },
    ...(l.builtin ? [] : [{ label: 'Delete list', danger: true, fn: async () => { if (confirm(`Delete “${l.name}”?`)) { await db.del('lists', id); location.hash = '#/library'; } } }]),
  ]);
}

async function viewHistory(_, __, tk) {
  setTitle('History', '<button class="icon-btn" id="hist-menu" aria-label="History options">⋯</button>');
  const rows = [...historyMap.values()].sort((a, b) => b.watchedAt - a.watchedAt);
  render(tk, `${settings().history ? '' : '<div class="notice">History is paused.</div>'}${cards(rows.map((r) => r.meta), 'history')}`);
  $('#hist-menu').onclick = () => sheet('History', [
    { label: settings().history ? 'Pause history' : 'Resume history', fn: () => { setSetting('history', !settings().history); route(); } },
    { label: 'Clear history', danger: true, fn: async () => { if (confirm('Clear all watch history?')) { await db.clear('history'); historyMap.clear(); route(); } } },
  ]);
}

async function viewSubs(_, __, tk) {
  setTitle('Following', '<button class="icon-btn" id="subs-menu" aria-label="Options">⋯</button>');
  const subs = (await db.all('subs')).sort((a, b) => a.author.localeCompare(b.author));
  render(tk, subs.length ? subs.map((s) => channelRow({ authorId: s.authorId, author: s.author, thumb: s.thumb })).join('')
    : '<p class="empty">Not following anyone yet. Follow channels from search results or channel pages, or import a NewPipe / Google Takeout export.</p>');
  $('#subs-menu').onclick = () => sheet('Following', [
    { label: 'Import subscriptions', sub: 'NewPipe .json, Google Takeout .csv, or any text with channel links', fn: importSubs },
    { label: 'Export (NewPipe format)', fn: async () => {
      const s = await db.all('subs');
      saveFile('subscriptions.json', JSON.stringify({ app_version: '0.27.0', app_version_int: 1000, subscriptions: s.map((x) => ({ service_id: 0, url: `https://www.youtube.com/channel/${x.authorId}`, name: x.author })) }, null, 1));
    } },
  ]);
}

function pickFile(accept, multiple = false) {
  return new Promise((resolve) => {
    const i = document.createElement('input');
    i.type = 'file'; i.accept = accept; i.multiple = multiple;
    i.onchange = () => resolve(multiple ? [...i.files] : (i.files[0] || null));
    i.click();
  });
}

async function importSubs() {
  const f = await pickFile('.json,.csv,.txt,application/json,text/csv,text/plain');
  if (!f) return;
  const text = await f.text();
  const found = new Map();
  try {
    const j = JSON.parse(text);
    for (const s of j.subscriptions || []) {
      const m = (s.url || '').match(/UC[\w-]{22}/);
      if (m) found.set(m[0], s.name || m[0]);
    }
  } catch {
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/UC[\w-]{22}/);
      if (!m) continue;
      const cols = line.split(',');
      found.set(m[0], (cols.length >= 3 ? cols.slice(2).join(',').trim() : '') || m[0]);
    }
  }
  let n = 0;
  for (const [authorId, author] of found) {
    if (subsSet.has(authorId)) continue;
    await db.put('subs', { authorId, author, thumb: '', addedAt: Date.now() });
    subsSet.add(authorId); n++;
  }
  await db.del('cache', 'feed');
  toast(`Imported ${n} channel(s)`);
  route();
}

async function toggleFollow(authorId, author, thumb) {
  if (subsSet.has(authorId)) {
    if (!confirm(`Unfollow ${author}?`)) return false;
    await db.del('subs', authorId); subsSet.delete(authorId);
  } else {
    await db.put('subs', { authorId, author, thumb, addedAt: Date.now() }); subsSet.add(authorId);
    toast(`Following ${author}`);
  }
  await db.del('cache', 'feed');
  return true;
}

// ---- queue
async function viewQueueRoute(_, __, tk) {
  setTitle('Queue', '<button class="icon-btn" id="q-clear" aria-label="Clear">🗑</button>');
  render(tk, P.queue.length ? P.queue.map((m, i) => `<div class="${i === P.index ? 'q-current' : ''}">${card(m, `queue:${i}`)}</div>`).join('')
    : '<p class="empty">The queue is empty.</p>');
  $('#q-clear').onclick = () => { if (confirm('Clear queue (keeps the current video)?')) { const cur = P.queue[P.index]; P.queue = cur ? [cur] : []; P.index = 0; route(); P.renderInfo(); } };
}

// ---- downloads
async function viewDownloads(_, params, tk) {
  setTitle('Downloads', '<button class="icon-btn" id="dl-menu" aria-label="Options">⋯</button>');
  const folder = params.get('f') || 'all';
  const folders = (await db.all('folders')).sort((a, b) => a.name.localeCompare(b.name));
  const rows = (await db.all('downloads')).sort((a, b) => b.addedAt - a.addedAt);
  rows.forEach((d) => downloadsMap.set(d.id, d));
  const inFolder = rows.filter((d) => folder === 'all' || (folder === 'none' ? !d.folderId : d.folderId === folder));
  const active = inFolder.filter((d) => d.status !== 'done');
  const done = inFolder.filter((d) => d.status === 'done');
  let est = '';
  try {
    const e = await navigator.storage.estimate();
    const persisted = await navigator.storage.persisted?.();
    est = `${fmtBytes(e.usage || 0)} used of ~${fmtBytes(e.quota || 0)}${persisted ? '' : ' · storage not yet marked persistent'}`;
  } catch { /* ignore */ }
  viewQueue = done.map((d) => d.meta);
  const curFolder = folders.find((f) => f.id === folder);
  render(tk, `<div class="chips">
      <a class="chip ${folder === 'all' ? 'on' : ''}" href="#/downloads">All</a>
      <a class="chip ${folder === 'none' ? 'on' : ''}" href="#/downloads?f=none">Unsorted</a>
      ${folders.map((f) => `<a class="chip ${folder === f.id ? 'on' : ''}" href="#/downloads?f=${esc(f.id)}">📁 ${esc(f.name)}</a>`).join('')}
      <button class="chip" id="new-folder">＋ Folder</button>
    </div>
    <div class="status">${esc(est)} · ${done.length} item(s), ${fmtBytes(done.reduce((n, d) => n + (d.size || 0), 0))}</div>
    ${active.map((d) => `<div class="dl-row" data-dl="${esc(d.id)}">
      <img src="${api.thumb(d.id)}" alt="" onerror="this.style.visibility='hidden'">
      <div class="meta"><div class="t">${esc(d.meta.title)}</div>
        <div class="s">${d.status === 'error' ? `⚠ ${esc(d.error)}` : d.status === 'queued' ? 'Queued' : `Downloading ${Math.round(d.progress * 100)}%`}${d.audioOnly ? ' · audio' : ''}</div>
        <div class="bar"><div style="width:${Math.round((d.progress || 0) * 100)}%"></div></div></div>
      ${d.status === 'error' ? `<button class="icon-btn" data-retry="${esc(d.id)}">↻</button>` : ''}
      <button class="icon-btn" data-cancel="${esc(d.id)}">✕</button>
    </div>`).join('')}
    ${done.length ? `<div class="btn-bar"><button class="btn" id="dl-play">▶ Play all</button><button class="btn" id="dl-shuffle">⤮ Shuffle</button></div>` : ''}
    ${done.length ? done.map((d) => card(d.meta, 'dl')).join('') : (active.length ? '' : '<p class="empty">No downloads here. Use ⋯ → Download on any video.</p>')}
    ${params.get('help') ? `<details class="desc help" open><summary>Import files made with yt-dlp</summary><div>If the servers are down, download with yt-dlp (on a computer, or on iPhone in the free a-Shell app after <code>pip install yt-dlp</code>), save the files to the Files app, then tap ⋯ → <b>Import files</b> here and select all of them.

Video (no ffmpeg needed, gives separate video and audio files):
<code>yt-dlp -f "bv[vcodec^=avc1][height&lt;=720],ba[ext=m4a]" -o "%(title)s [%(id)s].f%(format_id)s.%(ext)s" --write-info-json --write-thumbnail URL</code>

Audio only:
<code>yt-dlp -f "ba[ext=m4a]" --write-info-json --write-thumbnail URL</code>

Or one merged file (needs ffmpeg):
<code>yt-dlp -f "bv[vcodec^=avc1][height&lt;=1080]+ba[ext=m4a]/b[ext=mp4]" --merge-output-format mp4 --write-info-json URL</code>

Files are matched by the <code>[video id]</code> in their names. The .info.json gives the title, channel and description; without it the file name is used. Use mp4 / m4a (H.264 + AAC): iPhone Safari can’t play VP9/AV1 or mkv. Works for playlists too.</div></details>` : ''}`);
  // Thumbnails from storage: when offline, and always for imported non-YouTube files.
  {
    for (const d of done.filter((x) => !navigator.onLine || !dl.isYouTubeId(x.id))) {
      const b = await dl.getBlob(d.id, 't');
      const img = view.querySelector(`.card[data-play="${CSS.escape(d.id)}"] img`);
      if (b && img) { img.src = URL.createObjectURL(b); img.style.visibility = ''; }
    }
  }
  $('#new-folder').onclick = async () => {
    const name = prompt('Folder name'); if (!name?.trim()) return;
    const f = { id: uid(), name: name.trim(), created: Date.now() };
    await db.put('folders', f);
    location.hash = `#/downloads?f=${f.id}`;
  };
  const playAll = $('#dl-play');
  if (playAll) { playAll.onclick = () => playQueue(done.map((d) => d.meta), 0); $('#dl-shuffle').onclick = () => playQueue(shuffle(done.map((d) => d.meta)), 0); }
  view.onclick = async (e) => {
    const r = e.target.closest('[data-retry]'); if (r) { dl.retry(r.dataset.retry); return; }
    const c = e.target.closest('[data-cancel]'); if (c) { await dl.remove(c.dataset.cancel); downloadsMap.delete(c.dataset.cancel); route(); }
  };
  $('#dl-menu').onclick = () => sheet('Downloads', [
    ...(curFolder ? [
      { label: `Rename folder “${curFolder.name}”`, fn: async () => { const n = prompt('Folder name', curFolder.name); if (n?.trim()) { curFolder.name = n.trim(); await db.put('folders', curFolder); route(); } } },
      { label: `Delete folder “${curFolder.name}”`, sub: 'Downloads inside move to Unsorted', danger: true, fn: async () => { for (const d of rows.filter((x) => x.folderId === curFolder.id)) await dl.move(d.id, null); await db.del('folders', curFolder.id); location.hash = '#/downloads'; } },
    ] : []),
    { label: 'Import files…', sub: 'Videos / audio made with yt-dlp (select the .info.json and thumbnails too)', fn: importMedia },
    { label: 'How to import from yt-dlp', fn: () => { location.hash = `#/downloads?${new URLSearchParams({ ...(folder !== 'all' ? { f: folder } : {}), help: 1 })}`; } },
    { label: 'Make storage persistent', sub: 'Asks the browser not to evict downloads', fn: async () => { const ok = await navigator.storage?.persist?.(); toast(ok ? 'Storage is persistent' : 'The browser declined (adding to Home Screen helps)'); route(); } },
    { label: 'Retry failed downloads', fn: async () => { for (const d of rows.filter((x) => x.status === 'error')) await dl.retry(d.id); } },
    { label: 'Delete all downloads in this view', danger: true, fn: async () => { if (confirm(`Delete ${inFolder.length} download(s)?`)) { for (const d of inFolder) { await dl.remove(d.id); downloadsMap.delete(d.id); } route(); } } },
  ]);
}

async function importMedia() {
  const files = await pickFile('video/*,audio/*,image/*,.mp4,.m4a,.m4v,.mov,.mp3,.webm,.opus,.json,.jpg,.jpeg,.webp,.png', true);
  if (!files?.length) return;
  const f = new URLSearchParams(location.hash.split('?')[1] || '').get('f');
  const folderId = f && f !== 'none' && f !== 'all' ? f : null;
  toast(`Importing ${files.length} file(s)…`);
  const res = await dl.importFiles(files, { folderId });
  const ok = res.filter((r) => r.ok);
  const bad = res.filter((r) => !r.ok);
  for (const r of ok) downloadsMap.set(r.id, await db.get('downloads', r.id));
  toast(!res.length ? 'No video or audio files found'
    : `Imported ${ok.length}${bad.length ? ` · ${bad.length} failed: ${bad[0].error}` : ''}`);
  route();
}

dl.events.addEventListener('change', async (e) => {
  const id = e.detail;
  const d = await db.get('downloads', id);
  if (d) downloadsMap.set(id, d); else downloadsMap.delete(id);
  if (!location.hash.startsWith('#/downloads')) return;
  const row = view.querySelector(`[data-dl="${CSS.escape(id)}"]`);
  if (d && row && d.status === 'downloading') {
    row.querySelector('.s').textContent = `Downloading ${Math.round(d.progress * 100)}%${d.audioOnly ? ' · audio' : ''}`;
    row.querySelector('.bar div').style.width = `${Math.round(d.progress * 100)}%`;
  } else if (!row || (d && d.status !== 'downloading')) {
    clearTimeout(dlRerender); dlRerender = setTimeout(() => { const y = window.scrollY; route().then(() => window.scrollTo(0, y)); }, 300);
  }
});
let dlRerender;

async function downloadOne(m, audioOnly, folderId) {
  const r = await dl.enqueue(m, { audioOnly, folderId });
  toast(r === 'exists' ? 'Already downloaded' : r === 'queued' ? 'Already downloading' : `Downloading ${audioOnly ? 'audio' : 'video'}…`);
}
async function downloadMany(list, audioOnly) {
  if (!list.length) return;
  const folders = await db.all('folders');
  const go = async (folderId) => { for (const m of list) await dl.enqueue(m, { audioOnly, folderId }); toast(`Queued ${list.length} download(s)`); };
  sheet('Download into folder', [
    { label: 'Unsorted', fn: () => go(null) },
    ...folders.map((f) => ({ label: `📁 ${f.name}`, fn: () => go(f.id) })),
    { label: '＋ New folder…', fn: async () => { const n = prompt('Folder name'); if (!n?.trim()) return; const f = { id: uid(), name: n.trim(), created: Date.now() }; await db.put('folders', f); go(f.id); } },
  ]);
}

async function saveAudioToFiles(m) {
  const d = downloadsMap.get(m.id);
  const b = await dl.getBlob(m.id, d?.parts?.includes('m') ? 'm' : 'a');
  if (!b) { toast('Not downloaded'); return; }
  const ext = b.type.includes('mp4') ? 'm4a' : b.type.includes('webm') ? 'webm' : 'audio';
  const name = `${m.title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80)}.${ext}`;
  const file = new File([b], name, { type: b.type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: m.title }); } catch { /* cancelled */ }
  } else {
    saveFile(name, b);
  }
}

function saveFile(name, data) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: 'application/json' });
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) { navigator.share({ files: [file] }).catch(() => {}); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// ---- settings
async function viewSettings(_, __, tk) {
  setTitle('Settings');
  const s = settings();
  const toggle = (k, label, sub = '') => `<label class="set-row"><div><div>${label}</div>${sub ? `<small>${sub}</small>` : ''}</div><input type="checkbox" data-set="${k}" ${s[k] ? 'checked' : ''}></label>`;
  const select = (k, label, opts) => `<label class="set-row"><div>${label}</div><select data-set-num="${k}">${opts.map(([v, l]) => `<option value="${v}" ${s[k] === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`;
  const q = [[144, '144p'], [240, '240p'], [360, '360p'], [480, '480p'], [720, '720p'], [1080, '1080p']];
  const sbCats = [['sponsor', 'Sponsors'], ['selfpromo', 'Self-promotion'], ['interaction', 'Like/subscribe reminders'], ['intro', 'Intros'], ['outro', 'Outros / end cards'], ['preview', 'Previews / recaps'], ['music_offtopic', 'Non-music parts of music videos'], ['filler', 'Filler tangents']];
  render(tk, `
    <h3 class="sec">Playback</h3>
    ${toggle('mix', 'Mix with other audio', 'Keeps Spotify etc. playing underneath. While on, audio follows the silent switch and may stop when the screen locks.')}
    ${toggle('webAudio', 'Custom volume control (0–200%)', 'Turn off only if videos play with no sound. Reopen the app after changing.')}
    ${toggle('keepAwake', 'Keep screen on while watching', 'Like the YouTube app. Not in audio-only mode or while paused.')}
    ${toggle('audioOnly', 'Start in audio-only mode', 'Saves data; toggle per video with the “Audio only” chip')}
    ${select('quality', 'Streaming quality (max)', q)}
    ${toggle('autoplay', 'Autoplay next in queue')}
    ${toggle('autoRelated', 'When the queue ends, play a related video')}
    <h3 class="sec">Downloads</h3>
    ${select('dlQuality', 'Download quality (max)', q)}
    <h3 class="sec">SponsorBlock — auto-skip</h3>
    ${sbCats.map(([k, l]) => `<label class="set-row"><div>${l}</div><input type="checkbox" data-sb="${k}" ${s.sponsorblock.includes(k) ? 'checked' : ''}></label>`).join('')}
    <h3 class="sec">Privacy</h3>
    ${toggle('history', 'Save watch history')}
    <h3 class="sec">Servers (Invidious)</h3>
    <p class="hint">Requests go to the first server that answers. Public servers come and go. If playback stops working, tap “Find working servers”. Later you can add your own self-hosted server here.</p>
    <div id="instances">${s.instances.map((u, i) => `<div class="inst-row"><span class="u">${esc(u)}</span><span class="st" data-st="${i}"></span>
      <button class="btn small" data-test="${i}">Test</button><button class="btn small" data-rm="${i}">✕</button></div>`).join('')}</div>
    <form id="add-inst" class="inline-form"><input id="inst-url" type="url" placeholder="https://your-invidious.example" autocomplete="off"><button class="btn small">Add</button></form>
    <div class="btn-bar"><button class="btn" id="discover">Find working servers</button><button class="btn" id="reset-inst">Reset</button></div>
    <div id="discover-log" class="hint"></div>
    <h3 class="sec">Backup</h3>
    <p class="hint">Everything (lists, follows, history, settings) is stored only on this device. Export a backup now and then. Downloads aren’t included.</p>
    <div class="btn-bar"><button class="btn" id="export">Export backup</button><button class="btn" id="import">Import backup</button></div>
    <h3 class="sec">Storage</h3>
    <div class="btn-bar"><button class="btn" id="clear-cache">Clear feed cache</button></div>
    <p class="hint">Tip: in Safari, Share → Add to Home Screen. Installed web apps keep their storage. In a normal Safari tab, iOS may delete it after a few weeks unused.</p>
  `);
  view.onchange = (e) => {
    const t = e.target;
    if (t.dataset.set) setSetting(t.dataset.set, t.checked);
    if (t.dataset.setNum) setSetting(t.dataset.setNum, +t.value);
    if (t.dataset.sb) {
      const set = new Set(settings().sponsorblock);
      if (t.checked) set.add(t.dataset.sb); else set.delete(t.dataset.sb);
      setSetting('sponsorblock', [...set]);
    }
    if (t.dataset.set === 'mix') P.engine.applySession();
  };
  view.onclick = async (e) => {
    const test = e.target.closest('[data-test]');
    if (test) {
      const i = +test.dataset.test; const st = view.querySelector(`[data-st="${i}"]`);
      st.textContent = '…';
      try { st.textContent = `✓ ${await api.testInstance(settings().instances[i])} ms`; } catch (err) { st.textContent = `✗ ${err.message}`; }
    }
    const rm = e.target.closest('[data-rm]');
    if (rm) { const l = settings().instances.slice(); l.splice(+rm.dataset.rm, 1); setSetting('instances', l); route(); }
  };
  $('#add-inst').onsubmit = (e) => {
    e.preventDefault();
    const u = $('#inst-url').value.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(u)) { toast('Enter a full URL'); return; }
    setSetting('instances', [u, ...settings().instances.filter((x) => x !== u)]);
    route();
  };
  $('#reset-inst').onclick = () => { setSetting('instances', api.DEFAULT_INSTANCES.slice()); route(); };
  $('#discover').onclick = async () => {
    const log = $('#discover-log'); log.textContent = 'Checking public servers…';
    try {
      const ok = await api.discoverInstances((m) => { log.textContent = m; });
      const added = ok.filter((u) => !settings().instances.includes(u));
      setSetting('instances', [...settings().instances, ...added]);
      toast(ok.length ? `${ok.length} working server(s), ${added.length} new` : 'No working public servers found right now');
      route();
    } catch (err) { log.textContent = `Couldn’t fetch the server list: ${err.message}`; }
  };
  $('#export').onclick = exportBackup;
  $('#import').onclick = importBackup;
  $('#clear-cache').onclick = async () => { await db.clear('cache'); toast('Cleared'); };
}

async function exportBackup() {
  const data = { app: 'tube', version: 1, exportedAt: new Date().toISOString(), settings: settings() };
  for (const s of ['lists', 'remote', 'subs', 'history', 'folders']) data[s] = await db.all(s);
  data.downloads = (await db.all('downloads')).map((d) => ({ id: d.id, meta: d.meta, audioOnly: d.audioOnly, folderId: d.folderId }));
  saveFile(`tube-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data));
}
async function importBackup() {
  const f = await pickFile('.json,application/json');
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'tube') throw new Error('Not a Tube backup');
    for (const s of ['lists', 'remote', 'subs', 'history', 'folders']) for (const row of data[s] || []) await db.put(s, row);
    if (data.settings) for (const [k, v] of Object.entries(data.settings)) setSetting(k, v);
    const missing = (data.downloads || []).filter((d) => !downloadsMap.has(d.id) && dl.isYouTubeId(d.id));
    await loadState();
    toast('Backup imported');
    if (missing.length && confirm(`Re-download ${missing.length} video(s) that were downloaded in the backup?`)) {
      for (const d of missing) await dl.enqueue(d.meta, { audioOnly: d.audioOnly, folderId: d.folderId });
    }
    route();
  } catch (e) { toast(`Import failed: ${e.message}`); }
}

const ROUTES = {
  feed: viewFeed, search: viewSearch, channel: viewChannel, playlist: viewPlaylist, library: viewLibrary,
  list: viewList, history: viewHistory, subs: viewSubs, queue: viewQueueRoute, downloads: viewDownloads, settings: viewSettings,
};

// ============================================================ "more" menu for a video
async function moreMenu(id, ctx) {
  const m = metas.get(id) || historyMap.get(id)?.meta || downloadsMap.get(id)?.meta;
  if (!m) return;
  const lists = (await db.all('lists')).sort((a, b) => (b.builtin - a.builtin) || a.created - b.created);
  const wl = lists.find((l) => l.id === 'watchlater');
  const inWL = wl.items.some((x) => x.id === id);
  const d = downloadsMap.get(id);
  const actions = [
    { label: '▶ Play', fn: () => playNow(m) },
    { label: '⏭ Play next', fn: () => { P.playNext(m); toast('Playing next'); } },
    { label: '☰ Add to queue', fn: () => { P.enqueue(m); toast('Added to queue'); } },
    { label: inWL ? '✓ Remove from Watch later' : '🕒 Watch later', fn: () => toggleInList('watchlater', m) },
    { label: '＋ Save to list…', fn: () => saveToListMenu(m, lists) },
  ];
  if (d?.status === 'done') {
    actions.push({ label: '📁 Move download to folder…', fn: () => moveToFolderMenu(m) });
    actions.push({ label: '⇪ Save audio to Files', fn: () => saveAudioToFiles(m) });
    if (d.audioOnly) actions.push({ label: '↓ Download video too', fn: () => downloadOne(m, false, d.folderId) });
    actions.push({ label: '🗑 Delete download', danger: true, fn: async () => { await dl.remove(id); downloadsMap.delete(id); toast('Download deleted'); if (ctx === 'dl') route(); } });
  } else if (d) {
    actions.push({ label: '✕ Cancel download', danger: true, fn: async () => { await dl.remove(id); downloadsMap.delete(id); } });
  } else {
    actions.push({ label: '↓ Download video', fn: () => downloadOne(m, false) });
    actions.push({ label: '♪ Download audio only', fn: () => downloadOne(m, true) });
  }
  if (m.authorId) actions.push({ label: `👤 ${m.author || 'Channel'}`, fn: () => { location.hash = `#/channel/${m.authorId}`; } });
  actions.push({ label: '🔗 Share link', fn: () => shareLink(m) });
  if (ctx.startsWith('list:')) {
    const lid = ctx.slice(5);
    actions.push('This list');
    actions.push({ label: '↑ Move up', fn: () => moveInList(lid, id, -1) });
    actions.push({ label: '↓ Move down', fn: () => moveInList(lid, id, 1) });
    actions.push({ label: 'Remove from list', danger: true, fn: async () => { const l = await db.get('lists', lid); l.items = l.items.filter((x) => x.id !== id); await db.put('lists', l); route(); } });
  }
  if (ctx === 'history') actions.push({ label: 'Remove from history', danger: true, fn: async () => { await db.del('history', id); historyMap.delete(id); route(); } });
  if (ctx.startsWith('queue:')) actions.push({ label: 'Remove from queue', danger: true, fn: () => { P.removeAt(+ctx.slice(6)); route(); } });
  sheet(m.title, actions);
}

async function toggleInList(lid, m) {
  const l = await db.get('lists', lid);
  const has = l.items.some((x) => x.id === m.id);
  l.items = has ? l.items.filter((x) => x.id !== m.id) : [...l.items, slimMeta(m)];
  await db.put('lists', l);
  toast(has ? `Removed from ${l.name}` : `Added to ${l.name}`);
}
const slimMeta = (m) => ({ id: m.id, title: m.title, author: m.author, authorId: m.authorId, lengthSeconds: m.lengthSeconds, published: m.published, viewCount: m.viewCount });

function saveToListMenu(m, lists) {
  sheet('Save to…', [
    ...lists.map((l) => ({ label: `${l.items.some((x) => x.id === m.id) ? '✓ ' : ''}${l.name}`, sub: `${l.items.length} videos`, fn: () => toggleInList(l.id, m) })),
    { label: '＋ New list…', fn: async () => { const l = await newList(); if (l) toggleInList(l.id, m); } },
  ]);
}
async function moveToFolderMenu(m) {
  const folders = await db.all('folders');
  sheet('Move to folder', [
    { label: 'Unsorted', fn: () => dl.move(m.id, null) },
    ...folders.map((f) => ({ label: `📁 ${f.name}`, fn: () => dl.move(m.id, f.id) })),
    { label: '＋ New folder…', fn: async () => { const n = prompt('Folder name'); if (!n?.trim()) return; const f = { id: uid(), name: n.trim(), created: Date.now() }; await db.put('folders', f); dl.move(m.id, f.id); } },
  ]);
}
async function moveInList(lid, id, dir) {
  const l = await db.get('lists', lid);
  const i = l.items.findIndex((x) => x.id === id); const j = i + dir;
  if (i < 0 || j < 0 || j >= l.items.length) return;
  [l.items[i], l.items[j]] = [l.items[j], l.items[i]];
  await db.put('lists', l);
  const y = window.scrollY; await route(); window.scrollTo(0, y);
}
function shareLink(m) {
  const url = `https://www.youtube.com/watch?v=${m.id}`;
  if (navigator.share) navigator.share({ title: m.title, url }).catch(() => {});
  else navigator.clipboard?.writeText(url).then(() => toast('Link copied'));
}

// Escape text, then make links and timestamps (e.g. 1:23) clickable.
function richText(text) {
  return esc(text)
    .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])((?:\d{1,2}:)?\d{1,2}:\d{2})(?=[\s).,]|$)/gm, (_, p, t) => `${p}<a href="#" data-seek="${t.split(':').reduce((a, x) => a * 60 + +x, 0)}">${t}</a>`);
}

// ---- comments (lazy: only fetched when the Comments section is opened)
function commentHtml(c) {
  const thumb = typeof c.authorThumbnail === 'string' ? c.authorThumbnail : api.bestAvatar(c.authorThumbnails || []);
  return `<div class="cmt">
    <img class="avatar sm" src="${esc(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
    <div class="cmt-body">
      <div class="cmt-head">${c.isPinned ? '📌 ' : ''}<a href="#/channel/${esc(c.authorId)}" class="${c.authorIsChannelOwner ? 'owner' : ''}">${esc(c.author)}</a> · ${esc(c.publishedText || '')}${c.isEdited ? ' (edited)' : ''}</div>
      <div class="cmt-text">${richText(c.content || '')}</div>
      <div class="cmt-foot">${c.likeCount ? `👍 ${fmtCount(c.likeCount)}` : ''}${c.replies?.replyCount ? ` <button class="link" data-creplies="${esc(c.replies.continuation)}">${c.replies.replyCount} ${c.replies.replyCount === 1 ? 'reply' : 'replies'}</button>` : ''}</div>
      <div class="cmt-replies"></div>
    </div></div>`;
}
async function loadComments(id, sort, cont = '') {
  const body = $('#c-body');
  if (!body) return;
  if (!cont) {
    P.commentSort = sort;
    body.innerHTML = `<div class="chips c-sort">${[['top', 'Top'], ['new', 'Newest']].map(([k, l]) => `<button class="chip ${k === sort ? 'on' : ''}" data-csort="${k}">${l}</button>`).join('')}</div><div id="c-list">${loading}</div>`;
  }
  const list = $('#c-list');
  try {
    const r = await api.comments(id, { sort, continuation: cont });
    if (P.current?.id !== id || P.commentSort !== sort) return;
    if (!cont) {
      list.innerHTML = '';
      $('#comments summary').textContent = `Comments${r.commentCount ? ` (${fmtCount(r.commentCount)})` : ''}`;
    }
    $('#c-more')?.remove();
    list.insertAdjacentHTML('beforeend', (r.comments || []).map(commentHtml).join('')
      + (r.continuation ? `<button class="btn wide" id="c-more" data-ccont="${esc(r.continuation)}">More comments</button>` : ''));
    if (!cont && !(r.comments || []).length) list.innerHTML = '<p class="empty">No comments.</p>';
  } catch (e) {
    if (!cont) list.innerHTML = `<p class="empty">Comments unavailable: ${esc(e.message)}</p>`;
    else toast(e.message);
    $('#c-more')?.removeAttribute('disabled');
  }
}
async function loadReplies(btn) {
  const box = btn.closest('.cmt-body').querySelector(':scope > .cmt-replies');
  const id = P.current?.id;
  btn.disabled = true; btn.textContent = 'Loading…';
  try {
    const r = await api.comments(id, { continuation: btn.dataset.creplies });
    if (P.current?.id !== id) return;
    btn.remove();
    box.insertAdjacentHTML('beforeend', (r.comments || []).map(commentHtml).join('')
      + (r.continuation ? `<button class="link" data-creplies="${esc(r.continuation)}">More replies</button>` : ''));
  } catch (e) {
    toast(e.message); btn.disabled = false; btn.textContent = 'Retry replies';
  }
}

// ============================================================ player UI
const P = {
  engine: new Engine($('#video')),
  queue: [], index: -1,
  info: null, streams: null, local: false, urls: null,
  audioOnly: settings().audioOnly, quality: settings().quality,
  loop: false, segments: [], retried: false, loadToken: 0,
  sleepTimer: null, sleepAtEnd: false, lastHistorySave: 0, dragging: false,

  get current() { return this.queue[this.index]; },

  async start(startAt) {
    const m = this.current;
    if (!m) return;
    const tk = ++this.loadToken;
    this.retried = startAt !== undefined ? this.retried : false;
    this.segments = []; this.info = null; this.streams = null;
    if (this.urls) { Object.values(this.urls).forEach((u) => URL.revokeObjectURL(u)); this.urls = null; }
    showPlayer();
    this.renderMeta(m);
    this.stageMsg('Loading…');
    let src;
    const d = await db.get('downloads', m.id);
    try {
      if (d?.status === 'done') {
        this.local = true;
        this.urls = await dl.getUrls(m.id);
        this.info = { ...d.meta, videoId: m.id };
        src = { audioUrl: this.urls.a, videoUrl: this.urls.v, muxedUrl: this.urls.m };
        if (this.urls.t) $('#poster').src = this.urls.t;
      } else {
        this.local = false;
        const info = await api.video(m.id);
        if (tk !== this.loadToken) return;
        if (info.liveNow || info.isUpcoming) throw new Error('Live streams and premieres aren’t supported');
        this.info = info;
        Object.assign(m, remember({ ...api.toMeta(info) }));
        this.streams = api.pickStreams(info, this.quality);
        src = { audioUrl: this.streams.audio?.url, videoUrl: this.streams.video?.url, muxedUrl: this.streams.muxed?.url };
      }
    } catch (e) {
      if (tk !== this.loadToken) return;
      this.stageMsg(`⚠ ${e.message}`);
      toast(e.message);
      return;
    }
    if (tk !== this.loadToken) return;
    this.renderMeta(m);
    const h = historyMap.get(m.id);
    let start = startAt;
    if (start === undefined) start = h && h.position > 10 && h.duration && h.position < h.duration - 15 ? h.position : 0;
    this.stageMsg('');
    this.updateStage(src);
    try {
      await this.engine.load({ ...src, start, audioOnly: this.audioOnly });
    } catch (e) {
      this.stageMsg(`⚠ ${e.message}`);
    }
    this.renderInfo();
    this.updateMediaSession();
    this.saveHistory(true);
    if (navigator.onLine) api.sponsorSegments(m.id, settings().sponsorblock).then((s) => { if (tk === this.loadToken) this.segments = s; });
  },

  updateStage(src) {
    const hasVideo = !this.audioOnly && !!(src?.videoUrl || src?.muxedUrl);
    $('#stage').classList.toggle('audio', !hasVideo);
    $('#c-audio').classList.toggle('on', this.audioOnly);
    const q = this.local ? (downloadsMap.get(this.current?.id)?.videoHeight ? `${downloadsMap.get(this.current.id).videoHeight}p` : 'Offline')
      : this.streams?.video ? `${this.streams.video.height}p` : (this.streams?.muxed ? `${this.streams.muxed.height}p` : '—');
    $('#c-quality').textContent = this.local ? `⤓ ${q}` : q;
    $('#full-source').textContent = this.local ? 'Playing from downloads' : '';
  },

  stageMsg(t) { $('#stage-msg').textContent = t; $('#stage-msg').hidden = !t; },

  renderMeta(m) {
    $('#mini-title').textContent = m.title || '';
    $('#mini-author').textContent = m.author || '';
    $('#mini-thumb').src = this.local && this.urls?.t ? this.urls.t : api.thumb(m.id);
    if (!this.local) $('#poster').src = `https://i.ytimg.com/vi/${m.id}/hqdefault.jpg`;
  },

  renderInfo() {
    const m = this.current;
    if (!m) { $('#info').innerHTML = ''; return; }
    const info = this.info || {};
    const followed = subsSet.has(m.authorId);
    const desc = richText(info.description || '');
    const related = (info.recommendedVideos || []).map(api.toMeta);
    this.related = related;
    const upNext = this.queue.slice(this.index + 1, this.index + 21);
    $('#info').innerHTML = `
      <h2 class="v-title">${esc(m.title)}</h2>
      <div class="s">${[m.viewCount ? `${fmtCount(m.viewCount)} views` : '', fmtAgo(m.published)].filter(Boolean).join(' · ')}</div>
      <div class="chan-row">
        ${info.authorThumbnails ? `<img class="avatar" src="${esc(api.bestAvatar(info.authorThumbnails))}" alt="">` : ''}
        <a href="#/channel/${esc(m.authorId)}" class="t">${esc(m.author)}</a>
        <span class="s">${esc(info.subCountText || '')}</span>
        ${m.authorId ? `<button class="btn small ${followed ? '' : 'primary'}" data-follow="${esc(m.authorId)}" data-name="${esc(m.author)}" data-thumb="${esc(api.bestAvatar(info.authorThumbnails || []))}">${followed ? 'Following' : 'Follow'}</button>` : ''}
      </div>
      <div class="act-row">
        <button data-pact="save">＋<span>Save</span></button>
        <button data-pact="wl">🕒<span>Later</span></button>
        <button data-pact="dl">↓<span>Download</span></button>
        <button data-pact="dla">♪<span>Audio</span></button>
        <button data-pact="share">🔗<span>Share</span></button>
        <button data-pact="more">⋯<span>More</span></button>
      </div>
      ${info.description ? `<details class="desc"><summary>Description</summary><div>${desc}</div></details>` : ''}
      ${(this.local && navigator.onLine === false) || !dl.isYouTubeId(m.id) ? '' : '<details class="desc comments" id="comments"><summary>Comments</summary><div id="c-body"></div></details>'}
      ${upNext.length ? `<h3 class="sec">Up next <a class="link" href="#/queue">Queue (${this.queue.length})</a></h3>${upNext.map((x, i) => card(x, `queue:${this.index + 1 + i}`)).join('')}` : ''}
      ${related.length ? `<h3 class="sec">Related</h3>${related.map((x) => card(x, 'related')).join('')}` : ''}`;
    const det = $('#comments');
    if (det) det.addEventListener('toggle', () => { if (det.open && !det.dataset.loaded) { det.dataset.loaded = '1'; loadComments(m.id, 'top'); } });
  },

  updateMediaSession() {
    if (!('mediaSession' in navigator) || !this.current) return;
    const m = this.current;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: m.title, artist: m.author, album: 'Tube',
      artwork: [{ src: `https://i.ytimg.com/vi/${m.id}/hqdefault.jpg`, sizes: '480x360', type: 'image/jpeg' }],
    });
  },

  saveHistory(force = false) {
    const m = this.current;
    if (!m || !settings().history) return;
    if (!force && Date.now() - this.lastHistorySave < 5000) return;
    this.lastHistorySave = Date.now();
    const row = { id: m.id, meta: slimMeta(m), watchedAt: Date.now(), position: this.engine.currentTime, duration: this.engine.duration || m.lengthSeconds };
    if (force && historyMap.get(m.id)) row.position = historyMap.get(m.id).position;
    historyMap.set(m.id, row);
    db.put('history', row);
  },

  next(auto = false) {
    if (this.index < this.queue.length - 1) { this.index++; this.start(); return; }
    if ((auto ? settings().autoRelated : true) && this.related?.length) {
      const r = this.related.find((x) => !historyMap.has(x.id)) || this.related[0];
      this.queue.push(r); this.index++; this.start(); return;
    }
    if (!auto) toast('End of queue');
  },
  prev() {
    if (this.engine.currentTime > 5 || this.index <= 0) { this.engine.seek(0); return; }
    this.index--; this.start(0);
  },
  playNext(m) {
    if (!this.current) { playNow(m); return; }
    this.queue.splice(this.index + 1, 0, m);
    this.renderInfo();
  },
  enqueue(m) {
    if (!this.current) { playNow(m); return; }
    this.queue.push(m);
    this.renderInfo();
  },
  removeAt(i) {
    if (i === this.index) { toast('That’s playing now'); return; }
    this.queue.splice(i, 1);
    if (i < this.index) this.index--;
    this.renderInfo();
  },
};

function playQueue(list, i) {
  if (!list.length) return;
  P.queue = list.map((m) => ({ ...m }));
  P.index = i;
  P.start();
  expandPlayer();
}
function playNow(m) { playQueue([m], 0); }

function showPlayer() {
  $('#player').classList.remove('hidden');
  document.body.classList.add('has-player');
}
function expandPlayer() {
  showPlayer();
  $('#player').classList.add('expanded');
  document.body.classList.add('player-open');
}
function minimizePlayer() {
  exitFs();
  $('#player').classList.remove('expanded');
  document.body.classList.remove('player-open');
}

// engine → UI
const E = P.engine;
function syncPlayButtons() {
  const icon = E.paused ? '▶' : '❚❚';
  $('#c-play').textContent = icon; $('#mini-play').textContent = icon; $('#fs-play').textContent = icon;
  if (E.paused && isFs()) showFsUi();
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = E.paused ? 'paused' : 'playing';
}
E.addEventListener('state', () => { syncPlayButtons(); if (E.paused) P.saveHistory(true); });
E.addEventListener('buffering', (e) => P.stageMsg(e.detail ? 'Buffering…' : ''));
E.addEventListener('waiting', () => P.stageMsg('Buffering…'));
E.addEventListener('playing', () => P.stageMsg(''));
E.addEventListener('needsTap', () => P.stageMsg('Tap ▶ to start'));
// Keep the screen awake while video is playing (Screen Wake Lock API).
let wakeLock = null;
let wakeBusy = false;
async function updateWakeLock() {
  if (wakeBusy || !('wakeLock' in navigator)) return;
  const want = settings().keepAwake && !E.paused && E.hasVideo && !!P.current && document.visibilityState === 'visible';
  wakeBusy = true;
  try {
    if (want && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!want && wakeLock) {
      const l = wakeLock; wakeLock = null;
      await l.release();
    }
  } catch { wakeLock = null; } finally { wakeBusy = false; }
}
E.addEventListener('state', updateWakeLock);
E.addEventListener('playing', updateWakeLock);
document.addEventListener('visibilitychange', updateWakeLock);
setInterval(updateWakeLock, 5000); // catches audio-only toggles, settings changes, etc.
E.addEventListener('videoswitch', () => P.updateStage({ videoUrl: P.streams?.video?.url }));
E.addEventListener('switchfail', () => {
  if (P.prevStreams) P.streams = P.prevStreams;
  P.updateStage({ videoUrl: P.streams?.video?.url });
  toast('Couldn’t load that quality');
});
E.addEventListener('meta', () => { $('#t-dur').textContent = fmtTime(E.duration); });
// Seek bars show played (accent), loaded-ahead (light) and the rest (dim), like YouTube.
function paintBars() {
  const d = E.duration;
  const buf = d ? Math.min(100, (E.bufferedEnd() / d) * 100) : 0;
  for (const el of [$('#seek'), $('#fs-seek')]) {
    const played = el.value / 10;
    el.style.setProperty('--played', `${played}%`);
    el.style.setProperty('--buffered', `${Math.max(played, buf)}%`);
  }
}
setInterval(() => { if (P.current && document.visibilityState === 'visible') paintBars(); }, 1000);
E.addEventListener('time', () => {
  const t = E.currentTime; const d = E.duration;
  if (!P.dragging) {
    $('#seek').value = d ? Math.round((t / d) * 1000) : 0;
    $('#t-cur').textContent = fmtTime(t);
  }
  $('#t-dur').textContent = fmtTime(d);
  if (isFs() && !P.dragging) {
    $('#fs-seek').value = d ? Math.round((t / d) * 1000) : 0;
    $('#fs-cur').textContent = fmtTime(t);
    $('#fs-dur').textContent = fmtTime(d);
  }
  paintBars();
  $('#mini-progress div').style.width = d ? `${(t / d) * 100}%` : '0';
  P.saveHistory();
  for (const s of P.segments) {
    if (t >= s.start && t < s.end - 0.5 && !s.skipped) {
      s.skipped = true;
      E.seek(s.end);
      toast(`Skipped ${s.category.replace('_', ' ')}`);
    }
  }
  if ('mediaSession' in navigator && d && navigator.mediaSession.setPositionState) {
    try { navigator.mediaSession.setPositionState({ duration: d, position: Math.min(t, d), playbackRate: E.rate }); } catch { /* ignore */ }
  }
});
E.addEventListener('ended', () => {
  P.saveHistory(true);
  if (P.loop) { E.seek(0); E.play(); return; }
  if (P.sleepAtEnd) { P.sleepAtEnd = false; $('#c-sleep').classList.remove('on'); $('#c-sleep').textContent = 'Sleep'; return; }
  if (settings().autoplay) P.next(true);
});
E.addEventListener('error', () => {
  if (!P.current) return;
  if (!P.local && !P.retried) {
    // Stream URLs expire after a few hours; re-resolve once and resume where we were.
    P.retried = true;
    const t = E.currentTime;
    P.stageMsg('Reconnecting…');
    P.start(t);
  } else {
    P.stageMsg('⚠ Playback failed. Try another server in Settings.');
  }
});

if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  const set = (a, f) => { try { ms.setActionHandler(a, f); } catch { /* unsupported */ } };
  set('play', () => E.play());
  set('pause', () => E.pause());
  set('seekbackward', (d) => E.seek(E.currentTime - (d.seekOffset || 10)));
  set('seekforward', (d) => E.seek(E.currentTime + (d.seekOffset || 10)));
  set('seekto', (d) => E.seek(d.seekTime));
  set('previoustrack', () => P.prev());
  set('nexttrack', () => P.next());
}

// controls
$('#c-play').onclick = () => E.toggle();
$('#mini-play').onclick = (e) => { e.stopPropagation(); E.toggle(); };
$('#mini-next').onclick = (e) => { e.stopPropagation(); P.next(); };
$('#mini').onclick = () => expandPlayer();
$('#minimize').onclick = minimizePlayer;
$('#close-player').onclick = () => {
  P.saveHistory(true);
  E.stop(); P.loadToken++;
  P.queue = []; P.index = -1;
  $('#player').classList.add('hidden');
  minimizePlayer();
  document.body.classList.remove('has-player');
};
$('#c-back').onclick = () => E.seek(E.currentTime - 10);
$('#c-fwd').onclick = () => E.seek(E.currentTime + 10);
$('#c-prev').onclick = () => P.prev();
$('#c-next').onclick = () => P.next();
// ---- fullscreen
// iPhone Safari has no Fullscreen API for anything but a bare <video> (whose native player
// would only control the muted video track), so fullscreen is done in CSS: the stage covers
// the screen, and if the phone is held upright it's rotated 90° so you don't need to turn
// off rotation lock. Where the real Fullscreen API exists (iPad, Android, desktop) we use it too.
const playerEl = $('#player');
const stage = $('#stage');
const landscape = matchMedia('(orientation: landscape)');
let fsAuto = false;
let fsHideTimer;
function isFs() { return playerEl.classList.contains('fs'); }
function showFsUi() {
  playerEl.classList.add('ui');
  clearTimeout(fsHideTimer);
  fsHideTimer = setTimeout(() => { if (!E.paused && !P.dragging) playerEl.classList.remove('ui'); }, 3500);
}
function enterFs(auto = false) {
  if (!P.current || isFs()) return;
  if (!E.hasVideo) { if (!auto) toast('Turn off “Audio only” to watch fullscreen'); return; }
  fsAuto = auto;
  const v = E.v;
  const portraitVideo = v.videoWidth > 0 && v.videoHeight > v.videoWidth;
  playerEl.classList.add('fs');
  playerEl.classList.toggle('rotate', !portraitVideo);
  $('#fs-title').textContent = P.current.title || '';
  $('#fs-dur').textContent = fmtTime(E.duration);
  if (!auto && document.fullscreenEnabled && stage.requestFullscreen) {
    stage.requestFullscreen()
      .then(() => screen.orientation?.lock?.(portraitVideo ? 'portrait' : 'landscape'))
      .then(() => playerEl.classList.remove('rotate'))
      .catch(() => {});
  }
  showFsUi();
}
function exitFs() {
  if (!isFs()) return;
  playerEl.classList.remove('fs', 'rotate', 'ui');
  fsAuto = false;
  try { screen.orientation?.unlock?.(); } catch { /* ignore */ }
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && isFs() && !fsAuto) exitFs(); });
// Turning the phone sideways while the player is open goes fullscreen (and back), like YouTube.
landscape.addEventListener('change', () => {
  if (landscape.matches) {
    if (playerEl.classList.contains('expanded') && !isFs()) enterFs(true);
  } else if (fsAuto) {
    exitFs();
  }
});
stage.onclick = () => {
  if (isFs()) {
    if (playerEl.classList.contains('ui')) playerEl.classList.remove('ui'); else showFsUi();
    return;
  }
  if (E.mode !== 'none') E.toggle();
};
const fsBtn = (id, fn) => { $(id).onclick = (e) => { e.stopPropagation(); fn(); showFsUi(); }; };
$('#fs-btn').onclick = (e) => { e.stopPropagation(); enterFs(); };
$('#c-fs').onclick = () => enterFs();
$('#fs-exit').onclick = (e) => { e.stopPropagation(); exitFs(); };
fsBtn('#fs-play', () => E.toggle());
fsBtn('#fs-back', () => E.seek(E.currentTime - 10));
fsBtn('#fs-fwd', () => E.seek(E.currentTime + 10));
fsBtn('#fs-rotate', () => playerEl.classList.toggle('rotate'));
const fsSeek = $('#fs-seek');
fsSeek.onclick = (e) => e.stopPropagation();
fsSeek.oninput = () => { P.dragging = true; paintBars(); showFsUi(); $('#fs-cur').textContent = fmtTime((fsSeek.value / 1000) * E.duration); };
fsSeek.onchange = () => { E.seek((fsSeek.value / 1000) * E.duration); P.dragging = false; showFsUi(); };
const seek = $('#seek');
seek.oninput = () => { P.dragging = true; paintBars(); $('#t-cur').textContent = fmtTime((seek.value / 1000) * E.duration); };
seek.onchange = () => { E.seek((seek.value / 1000) * E.duration); P.dragging = false; };

const vol = $('#vol');
function setVol(pct) {
  vol.value = pct; $('#vol-val').textContent = `${pct}%`;
  E.setVolume(pct / 100); setSetting('volume', pct / 100);
  vol.style.setProperty('--p', `${pct / 2}%`);
}
vol.oninput = () => setVol(+vol.value);
$('#vol-val').onclick = () => setVol(100);
setVol(Math.round(settings().volume * 100));

function setSpeed(r) { E.setRate(r); setSetting('speed', r); $('#c-speed').textContent = `${r}×`; }
$('#c-speed').onclick = () => sheet('Playback speed', [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5].map((r) => ({ label: `${r === E.rate ? '✓ ' : ''}${r}×`, fn: () => setSpeed(r) })));
setSpeed(settings().speed);

$('#c-quality').onclick = () => {
  if (P.local) { toast('Playing a download (quality fixed)'); return; }
  const hs = P.streams?.heights || [];
  if (!hs.length) { toast('Only one quality available'); return; }
  sheet('Quality', hs.slice().reverse().map((h) => ({
    label: `${P.streams.video?.height === h ? '✓ ' : ''}${h}p`,
    fn: () => {
      P.quality = h; setSetting('quality', h);
      P.prevStreams = P.streams;
      P.streams = api.pickStreams(P.info, h);
      if (E.mode !== 'dual') { P.start(E.currentTime); return; }
      if (P.audioOnly) { P.updateStage({ videoUrl: P.streams.video?.url }); return; }
      // Keep playing the current quality until the new one has caught up (see Engine.switchVideo).
      E.switchVideo(P.streams.video?.url);
      $('#c-quality').textContent = `${P.streams.video?.height}p…`;
    },
  })));
};
$('#c-audio').onclick = () => {
  P.audioOnly = !P.audioOnly;
  const url = P.local ? P.urls?.v : P.streams?.video?.url;
  if (E.mode === 'dual') E.setVideo(P.audioOnly ? null : url);
  P.updateStage({ videoUrl: url, muxedUrl: E.mode === 'muxed' ? 'x' : null });
};
$('#c-loop').onclick = () => { P.loop = !P.loop; $('#c-loop').classList.toggle('on', P.loop); };
$('#c-sleep').onclick = () => {
  const setTimer = (min) => {
    clearTimeout(P.sleepTimer); P.sleepAtEnd = false;
    const b = $('#c-sleep');
    if (!min) { b.classList.remove('on'); b.textContent = 'Sleep'; return; }
    if (min === 'end') { P.sleepAtEnd = true; b.classList.add('on'); b.textContent = 'Sleep: end'; return; }
    b.classList.add('on'); b.textContent = `Sleep ${min}m`;
    P.sleepTimer = setTimeout(() => { E.pause(); b.classList.remove('on'); b.textContent = 'Sleep'; }, min * 60000);
  };
  sheet('Sleep timer', [[15, '15 minutes'], [30, '30 minutes'], [45, '45 minutes'], [60, '1 hour'], ['end', 'End of this video'], [0, 'Off']].map(([v, l]) => ({ label: l, fn: () => setTimer(v) })));
};

$('#info').addEventListener('click', async (e) => {
  const cs = e.target.closest('[data-csort]');
  if (cs) { if (P.current && cs.dataset.csort !== P.commentSort) loadComments(P.current.id, cs.dataset.csort); return; }
  const cm = e.target.closest('[data-ccont]');
  if (cm) { cm.disabled = true; cm.textContent = 'Loading…'; loadComments(P.current.id, P.commentSort, cm.dataset.ccont); return; }
  const cr = e.target.closest('[data-creplies]');
  if (cr) { loadReplies(cr); return; }
  const s = e.target.closest('[data-seek]');
  if (s) { e.preventDefault(); E.seek(+s.dataset.seek); return; }
  if (e.target.closest('a[href^="#/"]')) { minimizePlayer(); return; }
  const a = e.target.closest('[data-pact]');
  if (!a || !P.current) return;
  const m = P.current;
  const act = a.dataset.pact;
  if (act === 'save') saveToListMenu(m, (await db.all('lists')).sort((x, y) => (y.builtin - x.builtin) || x.created - y.created));
  if (act === 'wl') toggleInList('watchlater', m);
  if (act === 'dl') downloadOne(m, false);
  if (act === 'dla') downloadOne(m, true);
  if (act === 'share') shareLink(m);
  if (act === 'more') moreMenu(m.id, '');
});

// ============================================================ global event delegation
document.addEventListener('click', () => E.unlock(), { capture: true });
document.addEventListener('touchend', () => E.unlock(), { capture: true, passive: true });

document.addEventListener('click', async (e) => {
  const more = e.target.closest('[data-more]');
  if (more) { e.stopPropagation(); moreMenu(more.dataset.more, more.dataset.ctx || ''); return; }
  const follow = e.target.closest('[data-follow]');
  if (follow) {
    e.stopPropagation();
    const { follow: id, name, thumb } = follow.dataset;
    if (await toggleFollow(id, name, thumb)) {
      document.querySelectorAll(`[data-follow="${CSS.escape(id)}"]`).forEach((b) => {
        b.textContent = subsSet.has(id) ? 'Following' : 'Follow';
        b.classList.toggle('primary', !subsSet.has(id));
      });
    }
    return;
  }
  const play = e.target.closest('[data-play]');
  if (play) {
    const id = play.dataset.play; const ctx = play.dataset.ctx || '';
    if (ctx.startsWith('queue:')) { P.index = +ctx.slice(6); P.start(); expandPlayer(); return; }
    if (ctx === 'related' && P.current) { P.queue.splice(P.index + 1, 0, metas.get(id)); P.next(); return; }
    const vq = viewQueue && play.closest('#view') ? viewQueue : null;
    const idx = vq ? vq.findIndex((m) => m.id === id) : -1;
    if (vq && idx >= 0) playQueue(vq, idx); else playNow(metas.get(id) || { id, title: '' });
    return;
  }
  const href = e.target.closest('[data-href]');
  if (href) { location.hash = href.dataset.href; }
});

$('#back').onclick = () => history.back();
window.addEventListener('hashchange', route);
window.addEventListener('online', () => toast('Back online'));
window.addEventListener('offline', () => toast('Offline: downloads still play'));
window.addEventListener('pagehide', () => P.saveHistory(true));

// ============================================================ boot
(async () => {
  await loadState();
  if (!location.hash) history.replaceState(null, '', navigator.onLine ? '#/feed' : '#/downloads');
  route();
  dl.resume();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();

// Playback engine.
//
// YouTube serves audio and video as separate streams, and iOS can't change an <audio>/<video>
// element's volume from script. So:
//   * audio plays in an <audio> element (the "master" clock), routed through a Web Audio
//     GainNode — that's what makes the custom volume slider (0–200%) work on iOS;
//   * video plays muted in the <video> element and is kept in sync with the audio;
//   * navigator.audioSession.type = "ambient" (iOS 16.4+) lets our audio mix with Spotify
//     instead of pausing it.
// If a server only offers a muxed (audio+video) stream, the <video> element becomes the master.
import { settings } from './api.js';

// 0.1 s of silence, used to "unlock" the audio element during the first user gesture so later
// programmatic play() calls (after network awaits) aren't blocked by iOS autoplay rules.
function silentWav() {
  const rate = 8000; const n = 800;
  const buf = new ArrayBuffer(44 + n); const d = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => d.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); d.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
  d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true);
  d.setUint32(24, rate, true); d.setUint32(28, rate, true); d.setUint16(32, 1, true);
  d.setUint16(34, 8, true); w(36, 'data'); d.setUint32(40, n, true);
  for (let i = 0; i < n; i++) d.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

export class Engine extends EventTarget {
  constructor(videoEl) {
    super();
    // Two <video> elements: the visible one (this.v) and a hidden standby used to load a new
    // quality in the background so the switch is seamless.
    const standby = videoEl.cloneNode(false);
    standby.removeAttribute('id');
    standby.classList.add('standby');
    videoEl.after(standby);
    this.vids = [videoEl, standby];
    for (const v of this.vids) { v.muted = true; v.crossOrigin = 'anonymous'; }
    this.v = videoEl;
    this.pending = null;         // in-progress quality switch
    this.a = new Audio();
    this.a.crossOrigin = 'anonymous';
    this.a.preload = 'auto';
    this.a.setAttribute('playsinline', '');
    this.mode = 'none';          // 'dual' | 'muxed' | 'none'
    this.ctx = null;
    this.gain = null;
    this.volume = settings().volume;
    this.rate = settings().speed;
    this.buffering = false;      // audio paused by us because video stalled
    this.unlocked = false;
    this.silent = silentWav();
    this.hasVideo = false;

    for (const el of [this.a, ...this.vids]) {
      el.addEventListener('play', () => this.onMaster(el, 'play'));
      el.addEventListener('pause', () => this.onMaster(el, 'pause'));
      el.addEventListener('timeupdate', () => this.onMaster(el, 'time'));
      el.addEventListener('ended', () => this.onMaster(el, 'ended'));
      el.addEventListener('error', () => this.onMaster(el, 'error'));
      el.addEventListener('waiting', () => this.onMaster(el, 'waiting'));
      el.addEventListener('playing', () => this.onMaster(el, 'playing'));
      el.addEventListener('loadedmetadata', () => this.onMaster(el, 'meta'));
    }
    this.a.addEventListener('seeking', () => {
      if (this.mode === 'dual' && this.hasVideo) this.v.currentTime = this.a.currentTime;
    });
    // Video stalls → hold the audio so they stay together (only while visible; iOS pauses
    // background video on its own and we don't want that to stop the audio).
    for (const v of this.vids) {
      v.addEventListener('waiting', () => {
        if (v !== this.v) return;
        if (this.mode === 'dual' && this.hasVideo && !this.a.paused && document.visibilityState === 'visible') {
          this.buffering = true;
          this.a.pause();
          this.emit('buffering', true);
        }
      });
      const resume = () => { if (v === this.v) this.resumeFromBuffer(); };
      v.addEventListener('canplay', resume);
      v.addEventListener('playing', resume);
    }
    setInterval(() => this.sync(), 800);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
        this.sync(true);
      }
    });
  }

  resumeFromBuffer() {
    if (!this.buffering) return;
    this.buffering = false;
    this.a.play().catch(() => {});
    this.emit('buffering', false);
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  get master() { return this.mode === 'muxed' ? this.v : this.a; }
  get currentTime() { return this.master.currentTime || 0; }
  get duration() { const d = this.master.duration; return Number.isFinite(d) ? d : 0; }
  // How far ahead playback can go without stalling: the end of the buffered range around the
  // playhead (for separate audio/video, whichever of the two has less).
  bufferedEnd() {
    const t = this.currentTime;
    const end = (el) => {
      const b = el.buffered;
      for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.5 && b.end(i) >= t) return b.end(i);
      return t;
    };
    let e = end(this.master);
    if (this.mode === 'dual' && this.hasVideo) e = Math.min(e, end(this.v));
    return e;
  }

  get paused() { return this.master.paused && !this.buffering; }

  onMaster(el, type) {
    if (el !== this.master) return;
    if (type === 'play' || type === 'pause') {
      if (this.mode === 'dual' && this.hasVideo) {
        if (type === 'play') this.v.play().catch(() => {});
        else if (!this.buffering) this.v.pause();
      }
      this.emit('state');
    } else if (type === 'meta') {
      if (this.pendingStart) {
        const t = this.pendingStart; this.pendingStart = 0;
        el.currentTime = t;
        if (this.mode === 'dual' && this.hasVideo) this.v.currentTime = t;
      }
      this.applyRate();
      this.emit('meta');
    } else {
      this.emit(type);
    }
  }

  // Keep the muted video locked to the audio clock.
  sync(hard = false) {
    if (this.mode !== 'dual' || !this.hasVideo || this.v.readyState < 1) return;
    if (this.a.paused) return;
    if (document.visibilityState !== 'visible') return;
    const drift = this.v.currentTime - this.a.currentTime;
    if (hard || Math.abs(drift) > 0.35) this.v.currentTime = this.a.currentTime + 0.05;
    if (this.v.paused && !this.v.ended) this.v.play().catch(() => {});
  }

  applySession() {
    try {
      if (navigator.audioSession) navigator.audioSession.type = settings().mix ? 'ambient' : 'playback';
    } catch { /* not supported */ }
  }

  ensureCtx() {
    if (this.ctx || !settings().webAudio) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      this.ctx = new AC();
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ctx.destination);
      this.ctx.createMediaElementSource(this.a).connect(this.gain);
      for (const v of this.vids) this.ctx.createMediaElementSource(v).connect(this.gain);
    } catch (e) {
      console.warn('Web Audio unavailable, volume slider limited', e);
      this.ctx = null; this.gain = null;
    }
  }

  // Call synchronously inside every user gesture.
  unlock() {
    this.applySession();
    this.ensureCtx();
    if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    if (!this.unlocked) {
      this.unlocked = true;
      if (!this.a.src) {
        this.a.src = this.silent;
        this.a.play().then(() => { if (this.a.src === this.silent) this.a.pause(); }).catch(() => {});
      }
    }
  }

  clearEl(el) {
    el.pause();
    el.removeAttribute('src');
    el.load();
  }

  // src: { audioUrl, videoUrl, muxedUrl, start, audioOnly }
  async load(src) {
    this.buffering = false;
    this.cancelSwitch();
    this.src = src;
    this.pendingStart = src.start > 0 ? src.start : 0;
    this.a.pause(); this.v.pause();
    if (src.audioUrl) {
      this.mode = 'dual';
      this.v.muted = true;
      this.a.src = src.audioUrl;
      this.hasVideo = !!(src.videoUrl && !src.audioOnly);
      if (this.hasVideo) this.v.src = src.videoUrl; else this.clearEl(this.v);
    } else if (src.muxedUrl) {
      this.mode = 'muxed';
      this.clearEl(this.a);
      this.v.muted = false;
      this.v.src = src.muxedUrl;
      this.hasVideo = true;
    } else {
      throw new Error('No playable stream');
    }
    this.setVolume(this.volume);
    return this.play();
  }

  async play() {
    this.applySession();
    if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    try {
      await this.master.play();
    } catch (e) {
      if (e.name === 'NotAllowedError') this.emit('needsTap');
      else if (e.name !== 'AbortError') throw e;
    }
  }

  pause() {
    this.buffering = false;
    this.master.pause();
    if (this.mode === 'dual') this.v.pause();
  }

  toggle() { if (this.paused) this.play(); else this.pause(); }

  seek(t) {
    const d = this.duration;
    t = Math.max(0, d ? Math.min(t, d - 0.25) : t);
    this.master.currentTime = t;
    if (this.mode === 'dual' && this.hasVideo) this.v.currentTime = t;
  }

  setVolume(g) {
    this.volume = g;
    if (this.gain) this.gain.gain.value = g;
    else this.master.volume = Math.min(1, g);
  }

  setRate(r) { this.rate = r; this.applyRate(); }
  applyRate() {
    for (const el of [this.a, ...this.vids]) {
      el.playbackRate = this.rate;
      el.preservesPitch = true;
    }
  }

  // Switch video on/off, or hard-switch its source (dual mode only).
  setVideo(url) {
    if (this.mode !== 'dual') return;
    this.cancelSwitch();
    if (!url) {
      this.hasVideo = false;
      this.clearEl(this.v);
      return;
    }
    this.hasVideo = true;
    this.v.src = url;
    const t = this.a.currentTime;
    this.v.addEventListener('loadedmetadata', () => {
      this.v.currentTime = this.a.currentTime || t;
      this.applyRate();
      if (!this.a.paused) this.v.play().catch(() => {});
    }, { once: true });
  }

  // Change video quality without a stall: the current element keeps playing whatever it has
  // buffered while the standby element loads the new stream a little ahead of the playhead.
  // When the playhead reaches that point they swap. If the old stream's buffer runs dry first,
  // playback holds (as for any stall) and the swap happens as soon as the new one is ready.
  switchVideo(url) {
    if (this.mode !== 'dual' || !this.hasVideo || this.v.readyState < 2) { this.setVideo(url); return; }
    this.cancelSwitch();
    const next = this.vids.find((x) => x !== this.v);
    const sw = { next, url, ready: false, target: 0 };
    this.pending = sw;
    const seekAhead = () => {
      const idle = this.a.paused || this.buffering;
      const end = Number.isFinite(this.a.duration) ? this.a.duration - 0.3 : Infinity;
      sw.ready = false;
      sw.target = Math.min(this.a.currentTime + (idle ? 0 : 2.5 * this.rate), end);
      next.currentTime = sw.target;
    };
    const onMeta = () => { next.playbackRate = this.rate; next.preservesPitch = true; seekAhead(); };
    const onSeeked = () => { if (Math.abs(next.currentTime - sw.target) < 0.5) sw.ready = true; };
    const onError = () => { this.cancelSwitch(); this.emit('switchfail'); };
    next.addEventListener('loadedmetadata', onMeta);
    next.addEventListener('seeked', onSeeked);
    next.addEventListener('error', onError);
    sw.cleanup = () => {
      next.removeEventListener('loadedmetadata', onMeta);
      next.removeEventListener('seeked', onSeeked);
      next.removeEventListener('error', onError);
      clearInterval(sw.timer);
      clearTimeout(sw.giveUp);
    };
    next.muted = true;
    next.src = url;
    sw.timer = setInterval(() => {
      if (!sw.ready || next.readyState < 2) return;
      const t = this.a.currentTime;
      if (this.a.paused || this.buffering) {
        // Not advancing: line the new stream up with the playhead and swap right away.
        if (Math.abs(t - sw.target) > 0.15) seekAhead(); else this.commitSwitch(sw);
        return;
      }
      if (t > sw.target + 0.6 || t < sw.target - 4 * this.rate - 1) { seekAhead(); return; } // user seeked
      if (t >= sw.target - 0.03) this.commitSwitch(sw);
    }, 40);
    // Safety net: if the new stream never gets ready, fall back to a plain switch.
    sw.giveUp = setTimeout(() => { if (this.pending === sw) this.setVideo(url); }, 30000);
  }

  commitSwitch(sw) {
    sw.cleanup();
    this.pending = null;
    const old = this.v;
    const next = sw.next;
    this.v = next;
    next.classList.remove('standby');
    old.classList.add('standby');
    if (Math.abs(next.currentTime - this.a.currentTime) > 0.3) next.currentTime = this.a.currentTime;
    if (!this.a.paused) next.play().catch(() => {});
    this.clearEl(old);
    this.resumeFromBuffer();
    this.emit('videoswitch');
  }

  cancelSwitch() {
    const sw = this.pending;
    if (!sw) return;
    sw.cleanup();
    this.pending = null;
    this.clearEl(sw.next);
  }

  stop() {
    this.buffering = false;
    this.cancelSwitch();
    this.clearEl(this.a);
    this.clearEl(this.v);
    this.mode = 'none';
    this.hasVideo = false;
    this.emit('state');
  }
}

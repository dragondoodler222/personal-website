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
    this.v = videoEl;
    this.v.muted = true;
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

    for (const el of [this.a, this.v]) {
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
    this.v.addEventListener('waiting', () => {
      if (this.mode === 'dual' && this.hasVideo && !this.a.paused && document.visibilityState === 'visible') {
        this.buffering = true;
        this.a.pause();
        this.emit('buffering', true);
      }
    });
    const resumeFromBuffer = () => {
      if (this.buffering) {
        this.buffering = false;
        this.a.play().catch(() => {});
        this.emit('buffering', false);
      }
    };
    this.v.addEventListener('canplay', resumeFromBuffer);
    this.v.addEventListener('playing', resumeFromBuffer);
    setInterval(() => this.sync(), 800);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (this.ctx && this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
        this.sync(true);
      }
    });
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  get master() { return this.mode === 'muxed' ? this.v : this.a; }
  get currentTime() { return this.master.currentTime || 0; }
  get duration() { const d = this.master.duration; return Number.isFinite(d) ? d : 0; }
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
      this.ctx.createMediaElementSource(this.v).connect(this.gain);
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
    for (const el of [this.a, this.v]) {
      el.playbackRate = this.rate;
      el.preservesPitch = true;
    }
  }

  // Switch video on/off or change its quality without interrupting audio (dual mode only).
  setVideo(url) {
    if (this.mode !== 'dual') return;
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

  stop() {
    this.buffering = false;
    this.clearEl(this.a);
    this.clearEl(this.v);
    this.mode = 'none';
    this.hasVideo = false;
    this.emit('state');
  }
}

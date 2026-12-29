// 미리보기 재생기. 필요한 클립의 <video>만 열어 캔버스에 합성하고, 소리는 WebAudio로 조절한다.

import {
  audioEnd, audioGain, clipGain, clipsAt, fpsExact, layout, mediaById, sourceTime, totalDuration,
} from '../shared/timeline.js';
import { drawSubtitle } from '../shared/subtitles.js';
import { BACKDROP, cssFilter, dipWeights } from '../shared/visual.js';
import { library, mediaInfo } from './library.js';
import { store } from './store.js';
import { $ } from './util.js';

const PREVIEW_LONG_SIDE = 1280;
const PRELOAD_SECONDS = 2;
const MAX_IDLE_PLAYERS = 4;

const canvas = $('canvas');
const ctx = canvas.getContext('2d', { alpha: false });
const layers = [0, 1].map(() => document.createElement('canvas').getContext('2d', { alpha: false }));
const backdrop = document.createElement('canvas').getContext('2d', { alpha: false });

const audio = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
const master = audio.createGain();
master.connect(audio.destination);

/** 클립이나 오디오 항목 하나를 재생하는 미디어 요소 */
class Player {
  constructor(url, kind) {
    this.url = url;
    this.el = document.createElement(kind === 'audio' ? 'audio' : 'video');
    this.el.crossOrigin = 'anonymous';
    this.el.preload = 'auto';
    this.el.playsInline = true;
    this.el.src = url;
    this.gain = audio.createGain();
    this.gain.gain.value = 0;
    this.node = audio.createMediaElementSource(this.el);
    this.node.connect(this.gain).connect(master);
    this.want = null;
    this.usedAt = 0;
    this.el.addEventListener('seeked', () => {
      this.flushSeek();
      invalidate();
    });
    this.el.addEventListener('loadeddata', invalidate);
    this.el.addEventListener('loadedmetadata', () => this.flushSeek());
  }

  get ready() {
    return this.el.readyState >= 2;
  }

  /** 드래그로 빠르게 훑을 때 탐색 요청이 쌓이지 않도록 마지막 위치만 기억한다. */
  seek(t) {
    this.want = t;
    this.flushSeek();
  }

  flushSeek() {
    if (this.want === null || this.el.seeking || this.el.readyState < 1) return;
    const t = Math.min(this.want, Math.max(0, this.el.duration - 0.01));
    this.want = null;
    if (Math.abs(this.el.currentTime - t) > 0.0005) this.el.currentTime = t;
  }

  follow(t, speed) {
    const { el } = this;
    if (el.paused) {
      this.seek(t);
      el.playbackRate = speed;
      el.play().catch(() => {});
      return;
    }
    if (el.seeking || el.readyState < 3) return;
    const drift = t - el.currentTime;
    if (Math.abs(drift) > 0.25 * Math.max(1, speed)) this.seek(t + 0.05 * speed);
    else {
      const rate = Math.abs(drift) > 0.03 * speed ? speed * (1 + Math.max(-0.08, Math.min(0.08, drift))) : speed;
      if (Math.abs(el.playbackRate - rate) > 0.004) el.playbackRate = rate;
    }
  }

  setGain(v, instant) {
    if (instant) {
      this.gain.gain.cancelScheduledValues(0);
      this.gain.gain.value = v;
    } else this.gain.gain.setTargetAtTime(v, audio.currentTime, 0.01);
  }

  dispose() {
    this.el.pause();
    this.node.disconnect();
    this.gain.disconnect();
    this.el.removeAttribute('src');
    this.el.load();
  }
}

const players = new Map();

function playerFor(id, mediaId, kind) {
  const info = mediaInfo(mediaId);
  if (info.status !== 'ready' || !info.url) return null;
  let p = players.get(id);
  if (p && p.url !== info.url) {
    p.dispose();
    p = null;
  }
  if (!p) players.set(id, (p = new Player(info.url, kind)));
  p.usedAt = performance.now();
  return p;
}

let playing = false;
let dirty = true;
let anchorTime = 0;
let anchorClock = 0;
let waitingSince = 0;
let staleSince = 0;

export const isPlaying = () => playing;
export const setMonitorVolume = (v) => master.gain.setTargetAtTime(v, audio.currentTime, 0.01);
export function invalidate() {
  dirty = true;
}

export async function play() {
  if (playing || !totalDuration(store.project)) return;
  if (store.time >= totalDuration(store.project) - 1 / fpsExact(store.project.fps)) store.setTime(0);
  await audio.resume();
  playing = true;
  anchorTime = store.time;
  anchorClock = audio.currentTime;
  document.body.classList.add('playing');
}

export function pause() {
  if (!playing) return;
  playing = false;
  document.body.classList.remove('playing');
  $('buffering').hidden = true;
  for (const p of players.values()) {
    p.el.pause();
    p.setGain(0, true);
  }
  const fps = fpsExact(store.project.fps);
  store.setTime(Math.floor(store.time * fps + 1e-4) / fps);
  invalidate();
}

export const togglePlay = () => (playing ? pause() : play());

export function seek(time) {
  const fps = fpsExact(store.project.fps);
  store.setTime(Math.round(time * fps) / fps);
  if (playing) {
    anchorTime = store.time;
    anchorClock = audio.currentTime;
    for (const p of players.values()) p.el.pause();
  }
  invalidate();
}

// ---------------------------------------------------------------- 매 프레임 처리

function tick() {
  requestAnimationFrame(tick);
  const { project } = store;
  if (playing) {
    const total = totalDuration(project);
    const time = anchorTime + (audio.currentTime - anchorClock);
    if (time >= total) {
      store.setTime(total);
      pause();
      return;
    }
    if (syncPlayers(project, time)) {
      store.setTime(time);
      waitingSince = 0;
      $('buffering').hidden = true;
    } else {
      // 영상이 준비될 때까지 시계를 멈춰 화면과 소리를 맞춘다.
      waitingSince ||= performance.now();
      $('buffering').hidden = performance.now() - waitingSince < 300;
      anchorTime = store.time;
      anchorClock = audio.currentTime;
    }
    draw(project);
  } else if (dirty) {
    dirty = false;
    syncPaused(project);
    if (!draw(project)) dirty = true;
  }
  collectIdle();
}

function syncPlayers(project, time) {
  const fps = fpsExact(project.fps);
  const total = totalDuration(project);
  let ready = true;
  for (const item of layout(project)) {
    if (item.end <= time || item.start > time + PRELOAD_SECONDS) continue;
    const media = mediaById(project, item.clip.mediaId);
    if (media.kind !== 'video') continue;
    const p = playerFor(item.clip.id, media.id, 'video');
    if (!p) continue;
    if (item.start > time) {
      // 곧 나올 클립은 시작 위치에 미리 맞춰 둔다.
      if (p.el.paused) p.seek(item.clip.in + 0.001);
      p.setGain(0, true);
      continue;
    }
    if (!p.ready && !p.el.error) ready = false;
    p.follow(sourceTime(item, time), item.clip.speed);
    p.setGain(clipGain(item, time, fps));
  }
  for (const a of project.audios) {
    if (audioEnd(a) <= time || a.start > time + PRELOAD_SECONDS) continue;
    const p = playerFor(a.id, a.mediaId, 'audio');
    if (!p) continue;
    if (a.start > time) {
      if (p.el.paused) p.seek(a.in);
      p.setGain(0, true);
      continue;
    }
    p.follow(a.in + time - a.start, 1);
    p.setGain(audioGain(a, time, total));
  }
  for (const [id, p] of players) {
    if (p.el.paused || isActive(project, id, time)) continue;
    p.el.pause();
    p.setGain(0, true);
  }
  return ready;
}

function isActive(project, id, time) {
  const item = layout(project).find((it) => it.clip.id === id);
  if (item) return time >= item.start && time < item.end;
  const a = project.audios.find((x) => x.id === id);
  return Boolean(a && time >= a.start && time < audioEnd(a));
}

function visibleItems(project) {
  const items = clipsAt(project, store.time);
  if (items.length) return items;
  // 맨 끝에서는 마지막 장면을 보여준다.
  const all = layout(project);
  const last = all[all.length - 1];
  return last && store.time >= last.end - 1e-6 ? [last] : [];
}

function syncPaused(project) {
  const frame = 1 / fpsExact(project.fps);
  for (const item of visibleItems(project)) {
    const media = mediaById(project, item.clip.mediaId);
    if (media.kind !== 'video') continue;
    const t = Math.min(store.time, item.end - frame);
    playerFor(item.clip.id, media.id, 'video')?.seek(sourceTime(item, t) + 0.001);
  }
}

/** 멈춘 화면에 보일 장면이 모두 제 위치까지 읽혔는지 */
function settled(project) {
  const frame = 1 / fpsExact(project.fps);
  return visibleItems(project).every((item) => {
    const media = mediaById(project, item.clip.mediaId);
    const { status } = mediaInfo(media.id);
    if (status === 'loading' || status === 'proxy') return false;
    if (media.kind !== 'video' || status !== 'ready') return true;
    const p = players.get(item.clip.id);
    if (!p) return false;
    if (p.el.error) return true;
    const want = sourceTime(item, Math.min(store.time, item.end - frame));
    return p.ready && !p.el.seeking && p.want === null && (Math.abs(p.el.currentTime - want) < 0.1 || p.el.duration - want < 0.1);
  });
}

/** 여러 시점의 완성된 화면을 JPEG로 담는다. 끝나면 재생 위치를 되돌린다. */
export async function capture(times, longSide, quality) {
  pause();
  const before = store.time;
  const k = Math.min(1, longSide / Math.max(canvas.width, canvas.height));
  const shot = document.createElement('canvas');
  shot.width = Math.round(canvas.width * k);
  shot.height = Math.round(canvas.height * k);
  const g = shot.getContext('2d', { alpha: false });
  const result = [];
  try {
    for (const t of times) {
      seek(t);
      const { project } = store;
      const deadline = performance.now() + 10000;
      syncPaused(project);
      while (!settled(project)) {
        if (performance.now() > deadline) throw new Error('장면을 읽지 못했어요. 미리보기 파일을 만드는 중이면 잠시 뒤에 다시 시도해 주세요.');
        await new Promise((r) => { setTimeout(r, 15); });
        if (playing || Math.abs(store.time - t) > 1 / fpsExact(project.fps) + 1e-6 || store.project !== project) {
          throw new Error('장면을 보는 동안 사용자가 편집기를 조작했어요. 다시 시도해 주세요.');
        }
        syncPaused(project);
      }
      draw(project);
      g.drawImage(canvas, 0, 0, shot.width, shot.height);
      result.push({ time: store.time, data: shot.toDataURL('image/jpeg', quality).split(',')[1] });
    }
  } finally {
    if (!playing) seek(before);
  }
  return result;
}

function collectIdle() {
  if (players.size <= MAX_IDLE_PLAYERS) return;
  const now = performance.now();
  const idle = [...players].filter(([, p]) => now - p.usedAt > 1000).sort((a, b) => a[1].usedAt - b[1].usedAt);
  for (const [id, p] of idle.slice(0, players.size - MAX_IDLE_PLAYERS)) {
    p.dispose();
    players.delete(id);
  }
}

// ---------------------------------------------------------------- 그리기

function drawContent(target, source, media, frame, W, H, fit) {
  const turned = frame.rotation % 180 !== 0;
  const sw = turned ? media.height : media.width;
  const sh = turned ? media.width : media.height;
  const base = fit === 'cover' ? Math.max(W / sw, H / sh) : Math.min(W / sw, H / sh);
  const scale = (base * frame.zoom) / 100;
  target.save();
  target.translate(W / 2 + (frame.x / 100) * W, H / 2 + (frame.y / 100) * H);
  target.rotate((frame.rotation * Math.PI) / 180);
  const w = media.width * scale;
  const h = media.height * scale;
  target.drawImage(source, -w / 2, -h / 2, w, h);
  target.restore();
}

function drawClip(target, item, media, source, W, H) {
  const { frame, effects } = item.clip;
  target.filter = 'none';
  target.globalAlpha = 1;
  target.fillStyle = '#000';
  target.fillRect(0, 0, W, H);
  if (frame.fit === 'blur') {
    const bw = Math.ceil(W / BACKDROP.divisor);
    const bh = Math.ceil(H / BACKDROP.divisor);
    backdrop.canvas.width = bw;
    backdrop.canvas.height = bh;
    const plain = { ...frame, zoom: 100, x: 0, y: 0 };
    backdrop.filter = cssFilter(effects, H, false);
    drawContent(backdrop, source, media, plain, bw, bh, 'cover');
    backdrop.filter = `blur(${(bh * BACKDROP.sigma).toFixed(2)}px)`;
    backdrop.drawImage(backdrop.canvas, 0, 0);
    backdrop.filter = 'none';
    backdrop.fillStyle = `rgba(0,0,0,${1 - BACKDROP.dim})`;
    backdrop.fillRect(0, 0, bw, bh);
    target.drawImage(backdrop.canvas, 0, 0, W, H);
  }
  if (effects.blur > 0) {
    // 흐림은 가장자리를 투명하게 만들므로 원래 그림을 먼저 깔아 둔다.
    target.filter = cssFilter(effects, H, false);
    drawContent(target, source, media, frame, W, H, frame.fit);
  }
  target.filter = cssFilter(effects, H);
  drawContent(target, source, media, frame, W, H, frame.fit);
  target.filter = 'none';

  const t = store.time - item.start;
  const length = item.end - item.start;
  let shown = 1;
  if (item.clip.fadeIn > 0 && !item.overlapF) shown = Math.min(shown, t / item.clip.fadeIn);
  if (item.clip.fadeOut > 0 && !item.nextOverlapF) shown = Math.min(shown, (length - t) / item.clip.fadeOut);
  if (shown < 1) {
    target.fillStyle = `rgba(0,0,0,${1 - Math.max(0, shown)})`;
    target.fillRect(0, 0, W, H);
  }
}

function drawTransition(type, t, a, b, W, H) {
  ctx.globalAlpha = 1;
  if (type === 'wipeleft' || type === 'slideleft') {
    const edge = Math.round(W * (1 - t));
    if (type === 'slideleft') {
      ctx.drawImage(a, edge - W, 0);
      ctx.drawImage(b, edge, 0);
    } else {
      ctx.drawImage(a, 0, 0);
      if (edge < W) ctx.drawImage(b, edge, 0, W - edge, H, edge, 0, W - edge, H);
    }
    return;
  }
  const w = type === 'fade' ? { from: 1 - t, to: t } : dipWeights(t);
  const rest = Math.round(255 * Math.max(0, 1 - w.from - w.to));
  ctx.fillStyle = type === 'fadewhite' ? `rgb(${rest},${rest},${rest})` : '#000';
  ctx.fillRect(0, 0, W, H);
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = w.from;
  ctx.drawImage(a, 0, 0);
  ctx.globalAlpha = w.to;
  ctx.drawImage(b, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

/** 화면을 그린다. 아직 준비되지 않은 영상이 있으면 이전 화면을 두고 false를 돌려준다. */
function draw(project) {
  const { width: W, height: H } = canvas;
  const items = visibleItems(project).slice(-2);
  const sources = items.map((item) => {
    const media = mediaById(project, item.clip.mediaId);
    const info = mediaInfo(media.id);
    if (media.kind === 'image') return { item, media, source: info.image };
    const p = players.get(item.clip.id);
    return { item, media, source: p?.ready ? p.el : null, pending: Boolean(p) && !p.el.error };
  });
  if (sources.some((s) => !s.source && s.pending)) {
    staleSince ||= performance.now();
    if (performance.now() - staleSince < 3000) return false;
  }
  staleSince = 0;

  const paint = (target, s) => {
    if (s.source) return drawClip(target, s.item, s.media, s.source, W, H);
    target.fillStyle = '#000';
    target.fillRect(0, 0, W, H);
    const { status } = mediaInfo(s.media.id);
    const text = { proxy: '미리보기 파일을 만드는 중이에요', missing: '원본 파일을 찾을 수 없어요', error: '미리보기를 할 수 없는 파일이에요' }[status];
    if (text) {
      target.fillStyle = '#9ba1ad';
      target.font = `${Math.round(Math.min(W, H) / 24)}px Pretendard`;
      target.textAlign = 'center';
      target.fillText(text, W / 2, H / 2);
    }
    return undefined;
  };

  if (!sources.length) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
  } else if (sources.length === 1) paint(ctx, sources[0]);
  else {
    sources.forEach((s, i) => {
      if (layers[i].canvas.width !== W || layers[i].canvas.height !== H) {
        layers[i].canvas.width = W;
        layers[i].canvas.height = H;
      }
      paint(layers[i], s);
    });
    const { item } = sources[1];
    const t = (store.time - item.start) / (item.overlapF / fpsExact(project.fps));
    drawTransition(item.clip.transition.type, Math.min(1, Math.max(0, t)), layers[0].canvas, layers[1].canvas, W, H);
  }
  for (const sub of activeSubtitles(project)) drawSubtitle(ctx, sub, W, H);
  return true;
}

export function activeSubtitles(project) {
  const half = 0.5 / fpsExact(project.fps);
  return project.subtitles.filter((s) => store.time >= s.start - half && store.time < s.end - half);
}

// ---------------------------------------------------------------- 화면 크기

export function fitCanvas() {
  const { width, height } = store.project;
  const scale = Math.min(1, PREVIEW_LONG_SIDE / Math.max(width, height));
  const w = Math.round((width * scale) / 2) * 2;
  const hh = Math.round((height * scale) / 2) * 2;
  if (canvas.width !== w || canvas.height !== hh) {
    canvas.width = w;
    canvas.height = hh;
  }
  const stage = $('stage');
  const pad = 16;
  const view = Math.min((stage.clientWidth - pad * 2) / width, (stage.clientHeight - pad * 2) / height);
  const cw = Math.max(1, width * view);
  const ch = Math.max(1, height * view);
  Object.assign(canvas.style, {
    width: `${cw}px`, height: `${ch}px`,
    left: `${(stage.clientWidth - cw) / 2}px`, top: `${(stage.clientHeight - ch) / 2}px`,
  });
  invalidate();
}

export function initPreview() {
  new ResizeObserver(fitCanvas).observe($('stage'));
  store.on('project', () => {
    const p = store.project;
    if (store.time > totalDuration(p)) store.setTime(totalDuration(p));
    fitCanvas();
    // 재생 중에 편집하면 현재 위치에서 이어서 재생한다.
    if (playing) {
      anchorTime = store.time;
      anchorClock = audio.currentTime;
    }
  });
  store.on('load', () => {
    pause();
    for (const p of players.values()) p.dispose();
    players.clear();
  });
  library.addEventListener('change', invalidate);
  document.fonts.load('700 40px Pretendard', '가').then(invalidate);
  requestAnimationFrame(tick);
}

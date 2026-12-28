// 타임라인 화면과 마우스 조작

import * as T from '../shared/timeline.js';
import { library, mediaInfo } from './library.js';
import { seek } from './preview.js';
import { store } from './store.js';
import { $, h, shortTime, toast } from './util.js';

const RULER_H = 26;
const SUB_LANE = 34;
const VIDEO_H = 68;
const AUDIO_LANE = 46;
const MIN_PPS = 0.5;
const MAX_PPS = 400;
const SNAP_PX = 8;

const scroll = $('timeline-scroll');
const content = $('timeline-content');
const tracksEl = $('tracks');
const ruler = $('ruler');
const playhead = $('playhead');
const snapline = $('snapline');

let pps = 60; // 1초당 픽셀
let drag = null;
let tracks = {};

const snapOn = () => $('chk-snap').checked;
const contentEnd = (p) =>
  Math.max(T.totalDuration(p), ...p.subtitles.map((s) => s.end), ...p.audios.map(T.audioEnd), 0);

// ---------------------------------------------------------------- 그리기

let queued = false;
export function renderTimeline() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    renderNow();
  });
}

function renderNow() {
  const p = drag?.preview ?? store.project;
  const total = T.totalDuration(p);
  const width = Math.max(scroll.clientWidth, contentEnd(p) * pps + scroll.clientWidth * 0.4);
  content.style.width = `${width}px`;

  const subLanes = T.assignLanes(p.subtitles);
  const audioItems = p.audios.map((a) => ({ id: a.id, start: a.start, end: T.audioEnd(a) }));
  const audioLanes = T.assignLanes(audioItems);
  const heights = {
    subtitle: Math.max(1, subLanes.count) * SUB_LANE,
    video: VIDEO_H,
    audio: Math.max(1, audioLanes.count) * AUDIO_LANE,
  };
  $('track-labels').replaceChildren(
    ...[['subtitle', '자막'], ['video', '영상'], ['audio', '오디오']].map(([k, label]) =>
      h('div', { style: { height: `${heights[k]}px` } }, label)),
  );
  $('track-labels').scrollTop = scroll.scrollTop;

  tracks = Object.fromEntries(
    Object.entries(heights).map(([k, v]) => [k, h('div', { className: 'track', dataset: { track: k }, style: { height: `${v}px` } })]),
  );

  for (const s of p.subtitles) {
    const lane = subLanes.lanes.get(s.id);
    tracks.subtitle.append(
      itemEl('subtitle', s.id, s.start, s.end, s.text.replace(/\n/g, ' ') || '(빈 자막)', {
        top: `${lane * SUB_LANE + 3}px`, bottom: 'auto', height: `${SUB_LANE - 7}px`,
      }),
    );
  }

  const items = T.layout(p);
  for (const it of items) {
    const media = T.mediaById(p, it.clip.mediaId);
    const tags = [
      it.clip.speed !== 1 && `${it.clip.speed}배속`,
      it.clip.muted && '음소거',
    ].filter(Boolean);
    const el = itemEl('video', it.clip.id, it.start, it.end, [media.name, ...tags].join(' · '));
    paintClip(el, media, it.clip, it.start, it.end, it.clip.speed, true);
    tracks.video.append(el);
    if (it.index > 0) {
      const active = Boolean(it.clip.transition);
      tracks.video.append(
        h('button', {
          className: `joint ${active ? 'active' : ''} ${store.selection.type === 'transition' && store.isSelected(it.clip.id) ? 'selected' : ''}`,
          title: active ? '장면 전환 바꾸기' : '장면 전환 넣기',
          'aria-label': '장면 전환',
          style: { left: `${((it.start + it.overlapF / T.fpsExact(p.fps) / 2) * pps)}px` },
          onpointerdown: (e) => e.stopPropagation(),
          onclick: () => store.select('transition', [it.clip.id]),
        }, active ? '⋈' : '+'),
      );
    }
  }
  if (!items.length) tracks.video.append(h('div', { className: 'track-empty' }, '영상을 불러와 여기에 끌어다 놓으세요'));

  for (const a of p.audios) {
    const media = T.mediaById(p, a.mediaId);
    const lane = audioLanes.lanes.get(a.id);
    const el = itemEl('audio', a.id, a.start, T.audioEnd(a), media.name + (a.muted ? ' · 음소거' : ''), {
      top: `${lane * AUDIO_LANE + 3}px`, bottom: 'auto', height: `${AUDIO_LANE - 7}px`,
    });
    paintClip(el, media, a, a.start, T.audioEnd(a), 1, false);
    tracks.audio.append(el);
  }
  if (items.length) {
    for (const t of [tracks.subtitle, tracks.audio]) t.append(h('div', { className: 'beyond', style: { left: `${total * pps}px` } }));
  }
  tracksEl.replaceChildren(tracks.subtitle, tracks.video, tracks.audio);
  drawRuler();
  placePlayhead();
}

function itemEl(kind, id, start, end, label, style = {}) {
  const el = h('div', {
    className: `item ${kind} ${store.isSelected(id) && store.selection.type !== 'transition' ? 'selected' : ''} ${drag?.id === id && drag.moved ? 'dragging' : ''}`,
    dataset: { id, kind },
    style: { left: `${start * pps}px`, width: `${Math.max(3, (end - start) * pps)}px`, ...style },
  });
  el.append(h('div', { className: 'handle left', dataset: { edge: 'left' } }), h('span', { className: 'label' }, label), h('div', { className: 'handle right', dataset: { edge: 'right' } }));
  return el;
}

/** 보이는 부분만 썸네일과 파형을 그린다. */
function paintClip(el, media, clip, start, end, speed, withThumbs) {
  const viewL = scroll.scrollLeft - 100;
  const viewR = scroll.scrollLeft + scroll.clientWidth + 100;
  const left = Math.max(0, viewL - start * pps);
  const right = Math.min((end - start) * pps, viewR - start * pps);
  if (right <= left) return;
  const height = withThumbs ? VIDEO_H - 7 : AUDIO_LANE - 7;
  const dpr = devicePixelRatio;
  const width = right - left;
  const c = h('canvas', { width: Math.ceil(width * dpr), height: Math.ceil(height * dpr), style: { left: `${left}px`, width: `${width}px`, height: `${height}px` } });
  const g = c.getContext('2d');
  g.scale(dpr, dpr);
  const info = mediaInfo(media.id);
  const srcAt = (x) => clip.in + ((x + left) / pps) * speed;

  if (withThumbs && info.thumbs) {
    const { image, count, interval, width: tw, height: th } = info.thumbs;
    const w = (tw * height) / th;
    const sw = (image.naturalWidth || image.width) / count;
    const sh = image.naturalHeight || image.height;
    for (let x = -(left % w); x < width; x += w) {
      const i = Math.min(count - 1, Math.max(0, Math.floor(srcAt(x + w / 2) / interval)));
      g.drawImage(image, i * sw, 0, sw, sh, x, 0, w, height);
    }
  }
  if (info.peaks?.length && !clip.muted) {
    const waveH = withThumbs ? 20 : height - 16;
    const base = height;
    if (withThumbs) {
      g.fillStyle = '#0b1522b0';
      g.fillRect(0, height - waveH, width, waveH);
    }
    g.fillStyle = withThumbs ? '#a9c8ee' : '#a5e0c6';
    for (let x = 0; x < width; x++) {
      const a = Math.floor(srcAt(x) * 50);
      const b = Math.max(a + 1, Math.floor(srcAt(x + 1) * 50));
      let max = 0;
      for (let i = a; i < b && i < info.peaks.length; i++) max = Math.max(max, info.peaks[i]);
      const v = Math.min(1, (max / 255) * clip.volume) ** 0.6 * (waveH - 2);
      if (v > 0.3) g.fillRect(x, base - v, 1, v);
    }
  }
  el.prepend(c);
}

function drawRuler() {
  const w = scroll.clientWidth;
  const dpr = devicePixelRatio;
  ruler.width = w * dpr;
  ruler.height = RULER_H * dpr;
  ruler.style.width = `${w}px`;
  ruler.style.height = `${RULER_H}px`;
  const g = ruler.getContext('2d');
  g.scale(dpr, dpr);
  const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].find((s) => s * pps >= 72) ?? 7200;
  const x0 = scroll.scrollLeft;
  g.fillStyle = '#9ba1ad';
  g.strokeStyle = '#474d59';
  g.font = '11px Pretendard';
  g.beginPath();
  const minor = step / 5;
  for (let i = Math.floor(x0 / pps / minor); i * minor * pps < x0 + w; i++) {
    const x = Math.round(i * minor * pps - x0) + 0.5;
    const major = i % 5 === 0;
    g.moveTo(x, major ? 14 : 20);
    g.lineTo(x, RULER_H);
    if (major) {
      const t = i * minor;
      g.fillText(step < 1 ? `${shortTime(Math.floor(t + 1e-6))}.${Math.round((t % 1) * 10) % 10}` : shortTime(t), x + 3, 12);
    }
  }
  g.stroke();
}

function placePlayhead() {
  playhead.style.left = `${store.time * pps}px`;
}

function followPlayhead() {
  placePlayhead();
  if (drag || !document.body.classList.contains('playing')) return;
  const x = store.time * pps;
  if (x > scroll.scrollLeft + scroll.clientWidth - 40 || x < scroll.scrollLeft) {
    scroll.scrollLeft = Math.max(0, x - 80);
  }
}

// ---------------------------------------------------------------- 확대

const toSlider = (v) => (Math.log(v / MIN_PPS) / Math.log(MAX_PPS / MIN_PPS)) * 100;
const fromSlider = (v) => MIN_PPS * (MAX_PPS / MIN_PPS) ** (v / 100);

function setZoom(value, anchorX) {
  const next = T.clamp(value, MIN_PPS, MAX_PPS);
  const x = anchorX ?? T.clamp(store.time * pps - scroll.scrollLeft, 0, scroll.clientWidth);
  const t = (scroll.scrollLeft + x) / pps;
  pps = next;
  $('zoom').value = toSlider(pps);
  renderNow();
  scroll.scrollLeft = t * pps - x;
}

export function zoomToFit() {
  const end = T.totalDuration(store.project);
  if (end) setZoom((scroll.clientWidth - 60) / end);
  scroll.scrollLeft = 0;
}
export const zoomBy = (f) => setZoom(pps * f);

// ---------------------------------------------------------------- 마우스 조작

const timeAt = (clientX) => Math.max(0, (clientX - content.getBoundingClientRect().left) / pps);
const frameSnap = (t) => {
  const fps = T.fpsExact(store.project.fps);
  return Math.round(t * fps) / fps;
};

function snapTargets(p, excludeId) {
  const out = [0, store.time];
  for (const it of T.layout(p)) out.push(it.start, it.end);
  for (const s of p.subtitles) if (s.id !== excludeId) out.push(s.start, s.end);
  for (const a of p.audios) if (a.id !== excludeId) out.push(a.start, T.audioEnd(a));
  return out;
}

/** edges 중 하나가 달라붙을 곳이 있으면 이동량을 보정한다. */
function snapDelta(delta, edges, targets) {
  let best = null;
  if (snapOn()) {
    for (const e of edges) for (const t of targets) {
      const d = t - (e + delta);
      if (Math.abs(d) * pps <= SNAP_PX && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, t };
    }
  }
  snapline.hidden = !best;
  if (best) snapline.style.left = `${best.t * pps}px`;
  return best ? delta + best.d : delta;
}

function onPointerDown(e) {
  if (e.button !== 0) return;
  if (e.target === ruler) {
    ruler.setPointerCapture(e.pointerId);
    seek(timeAt(e.clientX));
    const move = (ev) => seek(timeAt(ev.clientX));
    ruler.addEventListener('pointermove', move);
    const up = () => ruler.removeEventListener('pointermove', move);
    ruler.addEventListener('pointerup', up, { once: true });
    ruler.addEventListener('pointercancel', up, { once: true });
    return;
  }
  const el = e.target.closest('.item');
  if (!el) {
    if (e.target.closest('.timeline-content')) {
      store.select(null);
      seek(timeAt(e.clientX));
    }
    return;
  }
  const { id, kind } = el.dataset;
  const type = kind === 'video' ? 'clip' : kind;
  if (e.ctrlKey || e.metaKey) {
    const same = store.selection.type === type ? store.selection.ids : [];
    store.select(type, same.includes(id) ? same.filter((x) => x !== id) : [...same, id]);
    return;
  }
  if (e.shiftKey && type === 'clip' && store.selection.type === 'clip') {
    const ids = store.project.clips.map((c) => c.id);
    const [a, b] = [ids.indexOf(store.selection.ids[0]), ids.indexOf(id)].sort((x, y) => x - y);
    store.select('clip', ids.slice(a, b + 1));
    return;
  }
  if (!store.isSelected(id) || store.selection.type !== type) store.select(type, [id]);
  drag = {
    id, type, edge: e.target.dataset.edge ?? null, x: e.clientX, scrollX: scroll.scrollLeft, base: store.project, preview: null, moved: false, index: null,
  };
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', cancelDrag);
}

function onPointerMove(e) {
  if (!drag) return;
  const dx = e.clientX - drag.x + (scroll.scrollLeft - drag.scrollX);
  if (!drag.moved && Math.abs(dx) < 4) return;
  drag.moved = true;
  autoScroll(e.clientX);
  const { base, id, type, edge } = drag;
  const raw = dx / pps;
  const targets = snapTargets(base, id);

  if (type === 'clip') {
    if (edge) {
      const it = T.layout(base).find((x) => x.clip.id === id);
      const at = edge === 'left' ? it.start : it.end;
      const others = targets.filter((t) => Math.abs(t - at) > 1e-6);
      const delta = frameSnap(at + snapDelta(raw, [at], others)) - at;
      drag.preview = T.trimClip(base, id, edge, delta);
    } else {
      drag.index = insertionIndex(e.clientX, base);
      showInsertMark(base, drag.index);
      return;
    }
  } else if (type === 'subtitle') {
    const s = base.subtitles.find((x) => x.id === id);
    if (edge) {
      const at = edge === 'left' ? s.start : s.end;
      drag.preview = T.trimSubtitle(base, id, edge, frameSnap(at + snapDelta(raw, [at], targets)) - at);
    } else {
      const start = Math.max(0, frameSnap(s.start + snapDelta(raw, [s.start, s.end], targets)));
      drag.preview = T.updateSubtitle(base, id, { start, end: start + s.end - s.start });
    }
  } else {
    const a = base.audios.find((x) => x.id === id);
    if (edge) {
      const at = edge === 'left' ? a.start : T.audioEnd(a);
      drag.preview = T.trimAudio(base, id, edge, frameSnap(at + snapDelta(raw, [at], targets)) - at);
    } else {
      const start = Math.max(0, frameSnap(a.start + snapDelta(raw, [a.start, T.audioEnd(a)], targets)));
      drag.preview = T.updateAudio(base, id, { start });
    }
  }
  renderTimeline();
}

function autoScroll(clientX) {
  const r = scroll.getBoundingClientRect();
  if (clientX > r.right - 30) scroll.scrollLeft += 14;
  else if (clientX < r.left + 30) scroll.scrollLeft -= 14;
}

function stopDrag() {
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', cancelDrag);
  snapline.hidden = true;
  document.querySelector('.insert-mark')?.remove();
  const done = drag;
  drag = null;
  return done;
}

function onPointerUp() {
  const d = stopDrag();
  if (d.moved) {
    if (d.index !== null) commitEdit(T.moveClip(d.base, d.id, d.index));
    else if (d.preview) commitEdit(d.preview);
  }
  renderTimeline();
}

export function cancelDrag() {
  if (!drag) return false;
  stopDrag();
  renderTimeline();
  return true;
}

/** 편집 결과를 반영하고, 함께 지워진 자막이 있으면 알려준다. */
export function commitEdit(next, options) {
  const before = store.project;
  const removed = before.subtitles.length - next.subtitles.length;
  const direct = options?.removedSubtitles ?? 0;
  store.commit(next, options);
  if (removed > direct) toast(`잘려 나간 장면의 자막 ${removed - direct}개도 함께 지웠어요. Ctrl+Z로 되돌릴 수 있어요.`);
}

function insertionIndex(clientX, p) {
  const t = timeAt(clientX);
  const items = T.layout(p);
  const i = items.findIndex((it) => t < (it.start + it.end) / 2);
  return i < 0 ? items.length : i;
}

function showInsertMark(p, index) {
  const items = T.layout(p);
  const t = index < items.length ? items[index].start : (items[items.length - 1]?.end ?? 0);
  let mark = document.querySelector('.insert-mark');
  if (!mark) mark = h('div', { className: 'insert-mark' });
  mark.style.left = `${Math.max(0, t * pps - 1.5)}px`;
  tracks.video.append(mark);
}

// ---------------------------------------------------------------- 미디어 끌어다 놓기

const MEDIA_TYPE = 'application/x-efai-media';
export function startMediaDrag(e, media) {
  e.dataTransfer.setData(MEDIA_TYPE, media.id);
  e.dataTransfer.effectAllowed = 'copy';
}

export function placeMedia(media, { index, start, asAudio = false } = {}) {
  const p = store.project;
  if (media.kind === 'audio' || asAudio) {
    const a = T.createAudio(media, start ?? (p.audios.length ? store.time : 0));
    store.commit({ ...p, audios: [...p.audios, a] }, { select: { type: 'audio', ids: [a.id] } });
    return;
  }
  const clip = T.createClip(media);
  const first = !p.clips.length;
  store.commit(T.insertClip(p, clip, index ?? p.clips.length), { select: { type: 'clip', ids: [clip.id] } });
  if (first) requestAnimationFrame(zoomToFit);
}

function initDrop() {
  const has = (e) => e.dataTransfer.types.includes(MEDIA_TYPE);
  scroll.addEventListener('dragover', (e) => {
    if (!has(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    showInsertMark(store.project, insertionIndex(e.clientX, store.project));
  });
  scroll.addEventListener('dragleave', (e) => {
    if (!scroll.contains(e.relatedTarget)) document.querySelector('.insert-mark')?.remove();
  });
  scroll.addEventListener('drop', (e) => {
    if (!has(e)) return;
    e.preventDefault();
    document.querySelector('.insert-mark')?.remove();
    const media = T.mediaById(store.project, e.dataTransfer.getData(MEDIA_TYPE));
    if (!media) return;
    const onAudio = e.target.closest?.('.track')?.dataset.track === 'audio' && media.hasAudio;
    placeMedia(media, {
      index: insertionIndex(e.clientX, store.project), start: frameSnap(timeAt(e.clientX)), asAudio: onAudio,
    });
  });
}

export function initTimeline() {
  content.addEventListener('pointerdown', onPointerDown);
  scroll.addEventListener('scroll', renderTimeline);
  scroll.addEventListener('wheel', (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      setZoom(pps * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX - scroll.getBoundingClientRect().left);
    } else if (!e.shiftKey && scroll.scrollHeight <= scroll.clientHeight + 1) {
      e.preventDefault();
      scroll.scrollLeft += e.deltaY + e.deltaX;
    }
  }, { passive: false });
  $('zoom').value = toSlider(pps);
  $('zoom').addEventListener('input', (e) => setZoom(fromSlider(Number(e.target.value))));
  $('btn-fit').addEventListener('click', zoomToFit);
  new ResizeObserver(renderTimeline).observe(scroll);
  store.on('project selection', renderTimeline);
  store.on('time', followPlayhead);
  library.addEventListener('change', renderTimeline);
  initDrop();
}

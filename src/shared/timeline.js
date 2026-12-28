// 프로젝트 모델과 편집 연산. 모든 연산은 원본을 바꾸지 않고 새 프로젝트를 돌려준다.
//
// 메인 트랙(clips)은 빈틈 없이 이어 붙는 순서 목록이고, 자막(subtitles)과
// 오디오(audios)는 초 단위 시작 시간을 갖는 자유 배치 항목이다.

import { DEFAULT_SUBTITLE_STYLE } from './subtitles.js';

export const PROJECT_VERSION = 1;
export const MIN_SPEED = 0.25;
export const MAX_SPEED = 4;
export const MAX_VOLUME = 3;
export const DEFAULT_IMAGE_SECONDS = 4;

export const FPS_OPTIONS = [
  { value: 23.976, num: 24000, den: 1001 },
  { value: 24, num: 24, den: 1 },
  { value: 25, num: 25, den: 1 },
  { value: 29.97, num: 30000, den: 1001 },
  { value: 30, num: 30, den: 1 },
  { value: 50, num: 50, den: 1 },
  { value: 59.94, num: 60000, den: 1001 },
  { value: 60, num: 60, den: 1 },
];

export const ASPECTS = [
  { id: '16:9', label: '가로 16:9', w: 16, h: 9 },
  { id: '9:16', label: '세로 9:16', w: 9, h: 16 },
  { id: '1:1', label: '정사각 1:1', w: 1, h: 1 },
  { id: '4:5', label: '세로 4:5', w: 4, h: 5 },
];

export const TRANSITIONS = [
  { id: 'fade', label: '디졸브' },
  { id: 'fadeblack', label: '검은 화면 거쳐 전환' },
  { id: 'fadewhite', label: '흰 화면 거쳐 전환' },
  { id: 'wipeleft', label: '왼쪽으로 닦아내기' },
  { id: 'slideleft', label: '왼쪽으로 밀기' },
];

export const DEFAULT_EFFECTS = Object.freeze({
  brightness: 100,
  contrast: 100,
  saturation: 100,
  grayscale: false,
  blur: 0,
});

export const DEFAULT_FRAME = Object.freeze({
  fit: 'contain', // contain | cover | blur
  zoom: 100,
  x: 0, // 화면 너비 대비 %
  y: 0,
  rotation: 0, // 0 | 90 | 180 | 270
});

export const uid = () => globalThis.crypto.randomUUID();
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function fpsRational(fps) {
  const known = FPS_OPTIONS.find((o) => Math.abs(o.value - fps) < 0.004);
  return known ?? { value: fps, num: Math.round(fps * 1000), den: 1000 };
}

export function fpsExact(fps) {
  const r = fpsRational(fps);
  return r.num / r.den;
}

export function canvasSize(aspectId, shortSide) {
  const a = ASPECTS.find((x) => x.id === aspectId) ?? ASPECTS[0];
  const even = (n) => Math.round(n / 2) * 2;
  return a.w >= a.h
    ? { width: even((shortSide * a.w) / a.h), height: even(shortSide) }
    : { width: even(shortSide), height: even((shortSide * a.h) / a.w) };
}

export function createProject() {
  return {
    version: PROJECT_VERSION,
    aspect: '16:9',
    ...canvasSize('16:9', 1080),
    fps: 30,
    canvasAuto: true, // 첫 영상에 맞춰 화면 비율을 자동으로 정할지
    linkSubtitles: true, // 컷편집을 하면 자막도 같이 움직일지
    media: [],
    clips: [],
    subtitles: [],
    audios: [],
  };
}

export const mediaById = (project, id) => project.media.find((m) => m.id === id);

export function createClip(media, range = {}) {
  const length = media.kind === 'image' ? DEFAULT_IMAGE_SECONDS : media.duration;
  return {
    id: uid(),
    mediaId: media.id,
    in: range.in ?? 0,
    out: range.out ?? length,
    speed: 1,
    volume: 1,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
    audioFadeIn: 0,
    audioFadeOut: 0,
    transition: null,
    effects: { ...DEFAULT_EFFECTS },
    frame: { ...DEFAULT_FRAME },
  };
}

// ---------------------------------------------------------------- 배치 계산

const layoutCache = new WeakMap();

/** 메인 트랙의 각 클립이 몇 번째 프레임에 놓이는지 계산한다. */
export function layout(project) {
  let byFps = layoutCache.get(project.clips);
  if (!byFps) layoutCache.set(project.clips, (byFps = new Map()));
  if (byFps.has(project.fps)) return byFps.get(project.fps);

  const fps = fpsExact(project.fps);
  const lengths = project.clips.map((c) =>
    Math.max(1, Math.round(((c.out - c.in) / c.speed) * fps)),
  );
  const result = [];
  let cursor = 0;
  project.clips.forEach((clip, i) => {
    let overlap = 0;
    if (i > 0 && clip.transition) {
      const limit = Math.floor(Math.min(lengths[i - 1], lengths[i]) / 2);
      overlap = clamp(Math.round(clip.transition.duration * fps), 0, limit);
    }
    const startF = cursor - overlap;
    const endF = startF + lengths[i];
    result.push({
      clip,
      index: i,
      startF,
      endF,
      overlapF: overlap,
      nextOverlapF: 0,
      start: startF / fps,
      end: endF / fps,
    });
    if (i > 0) result[i - 1].nextOverlapF = overlap;
    cursor = endF;
  });
  byFps.set(project.fps, result);
  return result;
}

/** 영상이 있으면 영상 끝까지, 없으면 가장 늦게 끝나는 항목까지가 전체 길이다. */
export function totalFrames(project) {
  const items = layout(project);
  if (items.length) return items[items.length - 1].endF;
  const fps = fpsExact(project.fps);
  const ends = [
    ...project.subtitles.map((s) => s.end),
    ...project.audios.map((a) => a.start + (a.out - a.in)),
  ];
  return ends.length ? Math.ceil(Math.max(...ends) * fps - 1e-6) : 0;
}

export const totalDuration = (project) => totalFrames(project) / fpsExact(project.fps);

/** 해당 시점에 보이는 클립들. 전환 구간이면 두 개다. */
export function clipsAt(project, time) {
  const fps = fpsExact(project.fps);
  const f = Math.floor(time * fps + 1e-4);
  return layout(project).filter((it) => f >= it.startF && f < it.endF);
}

/** 타임라인 시간을 원본 영상의 시간으로 바꾼다. */
export function sourceTime(item, time) {
  return item.clip.in + (time - item.start) * item.clip.speed;
}

export const audioEnd = (a) => a.start + (a.out - a.in);

// ---------------------------------------------------------------- 음량 곡선

function fadeGain(t, length, fadeIn, fadeOut) {
  let g = 1;
  if (fadeIn > 0 && t < fadeIn) g *= t / fadeIn;
  if (fadeOut > 0 && t > length - fadeOut) g *= (length - t) / fadeOut;
  return clamp(g, 0, 1);
}

/** 클립 소리의 음량(배율). 미리보기와 내보내기가 같은 함수를 쓴다. */
export function clipGain(item, time, fps) {
  const { clip } = item;
  if (clip.muted || time < item.start || time > item.end) return 0;
  const t = time - item.start;
  const length = item.end - item.start;
  let g = clip.volume * fadeGain(t, length, clip.audioFadeIn, clip.audioFadeOut);
  const inLen = item.overlapF / fps;
  const outLen = item.nextOverlapF / fps;
  if (inLen > 0 && t < inLen) g *= Math.sin((t / inLen) * (Math.PI / 2));
  if (outLen > 0 && t > length - outLen) {
    g *= Math.sin((Math.max(0, length - t) / outLen) * (Math.PI / 2));
  }
  return g;
}

/** 오디오 항목의 음량. 영상보다 길면 영상 끝에 맞춰 페이드아웃한다. */
export function audioGain(audio, time, total) {
  const end = Math.min(audioEnd(audio), total);
  if (audio.muted || time < audio.start || time > end) return 0;
  return (
    audio.volume * fadeGain(time - audio.start, end - audio.start, audio.fadeIn, audio.fadeOut)
  );
}

// ---------------------------------------------------------------- 자막 연동

/**
 * 컷편집 전후를 비교해 자막을 옮긴다. 자막은 시작 시점에 놓여 있던 클립의
 * 원본 장면을 따라가고, 그 장면이 잘려 나갔으면 함께 지워진다.
 */
export function followSubtitles(before, after) {
  if (!before.linkSubtitles || !before.subtitles.length || before.clips === after.clips) {
    return after;
  }
  const oldItems = layout(before);
  const newItems = new Map(layout(after).map((it) => [it.clip.id, it]));
  const oldEnd = totalDuration({ ...before, subtitles: [], audios: [] });
  const newEnd = totalDuration({ ...after, subtitles: [], audios: [] });

  const subtitles = [];
  for (const sub of after.subtitles) {
    const covering = oldItems.filter((it) => sub.start >= it.start - 1e-6 && sub.start < it.end - 1e-6);
    const anchor = covering[covering.length - 1];
    if (!anchor) {
      // 영상 끝보다 뒤에 있는 자막은 영상 길이가 변한 만큼 옮긴다.
      const shift = oldItems.length && sub.start >= oldEnd - 1e-6 ? newEnd - oldEnd : 0;
      subtitles.push(shift ? moveSub(sub, Math.max(0, sub.start + shift), sub.end - sub.start) : sub);
      continue;
    }
    const now = newItems.get(anchor.clip.id);
    if (!now) continue;
    const ratio = anchor.clip.speed / now.clip.speed;
    const src = sourceTime(anchor, sub.start);
    const start = now.start + (src - now.clip.in) / now.clip.speed;
    const length = (sub.end - sub.start) * ratio;
    if (start >= now.end - 1e-6 || start + length <= now.start + 1e-6) continue;
    const s = Math.max(start, now.start);
    subtitles.push(moveSub(sub, s, start + length - s));
  }
  return { ...after, subtitles };
}

const moveSub = (sub, start, length) => ({ ...sub, start, end: start + length });

const withClips = (project, clips) => followSubtitles(project, { ...project, clips });

// ---------------------------------------------------------------- 편집 연산

export function addMedia(project, media) {
  return { ...project, media: [...project.media, media] };
}

export function removeMedia(project, mediaId) {
  const next = withClips(project, project.clips.filter((c) => c.mediaId !== mediaId));
  return {
    ...next,
    media: next.media.filter((m) => m.id !== mediaId),
    audios: next.audios.filter((a) => a.mediaId !== mediaId),
  };
}

/** 첫 영상을 넣을 때 화면 비율, 해상도, 프레임을 영상에 맞춘다. */
export function fitCanvasToMedia(project, media) {
  if (!project.canvasAuto || project.clips.length || !media.width) return project;
  const ratio = media.width / media.height;
  const aspect = ASPECTS.reduce((best, a) =>
    Math.abs(Math.log(a.w / a.h / ratio)) < Math.abs(Math.log(best.w / best.h / ratio)) ? a : best,
  );
  const short = Math.min(media.width, media.height);
  const side = [720, 1080, 1440, 2160].find((s) => s >= short * 0.95) ?? 2160;
  let fps = project.fps;
  if (media.kind === 'video' && media.fps) {
    fps = FPS_OPTIONS.reduce((b, o) =>
      Math.abs(o.value - media.fps) < Math.abs(b.value - media.fps) ? o : b,
    ).value;
  }
  return {
    ...project,
    aspect: aspect.id,
    ...canvasSize(aspect.id, side),
    fps,
    canvasAuto: media.kind !== 'video',
  };
}

export function insertClip(project, clip, index = project.clips.length) {
  const base = fitCanvasToMedia(project, mediaById(project, clip.mediaId));
  const clips = [...base.clips];
  clips.splice(clamp(index, 0, clips.length), 0, clip);
  return withClips(base, clips);
}

export function updateClip(project, id, patch) {
  return withClips(
    project,
    project.clips.map((c) => (c.id === id ? { ...c, ...patch } : c)),
  );
}

export function updateClips(project, ids, fn) {
  const set = new Set(ids);
  return withClips(
    project,
    project.clips.map((c) => (set.has(c.id) ? { ...c, ...fn(c) } : c)),
  );
}

export function moveClip(project, id, index) {
  const from = project.clips.findIndex((c) => c.id === id);
  if (from < 0) return project;
  const clips = [...project.clips];
  const [clip] = clips.splice(from, 1);
  clips.splice(index > from ? index - 1 : index, 0, clip);
  if (clips.every((c, i) => c === project.clips[i])) return project;
  if (clips[0].transition) clips[0] = { ...clips[0], transition: null };
  return withClips(project, clips);
}

/** 재생 위치에서 클립을 둘로 나눈다. 전환 구간이면 뒤쪽 클립을 나눈다. */
export function splitClipAt(project, time) {
  const fps = fpsExact(project.fps);
  const frame = Math.round(time * fps);
  const covering = layout(project).filter((it) => frame > it.startF && frame < it.endF);
  const item = covering[covering.length - 1];
  if (!item) return null;
  const { clip } = item;
  const cut = clip.in + ((frame - item.startF) / fps) * clip.speed;
  if (cut <= clip.in || cut >= clip.out) return null;
  const left = { ...clip, out: cut, fadeOut: 0, audioFadeOut: 0 };
  const right = { ...clip, id: uid(), in: cut, fadeIn: 0, audioFadeIn: 0, transition: null };
  const clips = [...project.clips];
  clips.splice(item.index, 1, left, right);
  // 자르기만으로는 화면 배치가 달라지지 않으므로 자막은 그대로 둔다.
  return { project: { ...project, clips }, rightId: right.id };
}

/** 클립 한쪽 끝을 delta(타임라인 초)만큼 움직인다. */
export function trimClip(project, id, edge, delta) {
  const clip = project.clips.find((c) => c.id === id);
  const media = mediaById(project, clip.mediaId);
  const min = clip.speed / fpsExact(project.fps);
  if (media.kind === 'image') {
    const length = Math.max(min, clip.out - clip.in + (edge === 'left' ? -delta : delta));
    return updateClip(project, id, { in: 0, out: length });
  }
  if (edge === 'left') {
    return updateClip(project, id, { in: clamp(clip.in + delta * clip.speed, 0, clip.out - min) });
  }
  return updateClip(project, id, {
    out: clamp(clip.out + delta * clip.speed, clip.in + min, media.duration),
  });
}

export function splitAudioAt(project, id, time) {
  const a = project.audios.find((x) => x.id === id);
  if (!a || time <= a.start + 0.02 || time >= audioEnd(a) - 0.02) return null;
  const cut = a.in + (time - a.start);
  const right = { ...a, id: uid(), in: cut, start: time, fadeIn: 0 };
  return {
    project: {
      ...project,
      audios: project.audios.flatMap((x) => (x.id === id ? [{ ...a, out: cut, fadeOut: 0 }, right] : [x])),
    },
    rightId: right.id,
  };
}

export function createAudio(media, start) {
  return {
    id: uid(),
    mediaId: media.id,
    start,
    in: 0,
    out: media.duration,
    volume: 1,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
  };
}

export function updateAudio(project, id, patch) {
  return { ...project, audios: project.audios.map((a) => (a.id === id ? { ...a, ...patch } : a)) };
}

export function trimAudio(project, id, edge, delta) {
  const a = project.audios.find((x) => x.id === id);
  const media = mediaById(project, a.mediaId);
  if (edge === 'left') {
    const d = clamp(delta, Math.max(-a.in, -a.start), a.out - a.in - 0.05);
    return updateAudio(project, id, { in: a.in + d, start: a.start + d });
  }
  return updateAudio(project, id, { out: clamp(a.out + delta, a.in + 0.05, media.duration) });
}

export function createSubtitle(start, end, text, style = {}) {
  return { id: uid(), start, end, text, style: { ...DEFAULT_SUBTITLE_STYLE, ...style } };
}

export function updateSubtitle(project, id, patch) {
  return {
    ...project,
    subtitles: project.subtitles.map((s) => (s.id === id ? { ...s, ...patch } : s)),
  };
}

export function trimSubtitle(project, id, edge, delta) {
  const s = project.subtitles.find((x) => x.id === id);
  return edge === 'left'
    ? updateSubtitle(project, id, { start: clamp(s.start + delta, 0, s.end - 0.1) })
    : updateSubtitle(project, id, { end: Math.max(s.start + 0.1, s.end + delta) });
}

export function deleteItems(project, ids) {
  const set = new Set(ids);
  const base = {
    ...project,
    subtitles: project.subtitles.filter((s) => !set.has(s.id)),
    audios: project.audios.filter((a) => !set.has(a.id)),
  };
  if (!project.clips.some((c) => set.has(c.id))) return base;
  const clips = project.clips.filter((c) => !set.has(c.id));
  if (clips[0]?.transition) clips[0] = { ...clips[0], transition: null };
  return withClips(base, clips);
}

/** 겹치는 항목을 서로 다른 줄에 배치한다. */
export function assignLanes(items) {
  const lanes = [];
  const result = new Map();
  for (const it of [...items].sort((a, b) => a.start - b.start)) {
    let lane = lanes.findIndex((end) => end <= it.start + 1e-6);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = it.end;
    result.set(it.id, lane);
  }
  return { lanes: result, count: lanes.length };
}

/** 저장 파일을 읽을 때 빠진 값을 채우고 형식을 확인한다. */
export function normalizeProject(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.clips) || !Array.isArray(raw.media)) {
    throw new Error('EditorFromAI 프로젝트 파일이 아니에요.');
  }
  if (raw.version > PROJECT_VERSION) {
    throw new Error('더 새로운 버전에서 만든 프로젝트예요. 프로그램을 업데이트해 주세요.');
  }
  const known = new Set(raw.media.map((m) => m.id));
  return {
    ...createProject(),
    ...raw,
    version: PROJECT_VERSION,
    clips: raw.clips
      .filter((c) => known.has(c.mediaId))
      .map((c) => ({
        ...c,
        effects: { ...DEFAULT_EFFECTS, ...c.effects },
        frame: { ...DEFAULT_FRAME, ...c.frame },
      })),
    audios: (raw.audios ?? []).filter((a) => known.has(a.mediaId)),
    subtitles: (raw.subtitles ?? []).map((s) => ({
      ...s,
      style: { ...DEFAULT_SUBTITLE_STYLE, ...s.style },
    })),
  };
}

// AI가 쓰는 편집 계산. 화면이 필요 없는 순수 함수만 둔다.

import { DEFAULT_SUBTITLE_STYLE } from './subtitles.js';
import {
  DEFAULT_EFFECTS, DEFAULT_FRAME, audioEnd, clamp, deleteItems, fpsExact, layout, mediaById, splitClipAt, totalDuration,
} from './timeline.js';

export const PEAK_RATE = 50; // 파형은 1초에 50칸이다
const SHORT_ID = 8;

export const shortId = (id) => id.slice(0, SHORT_ID);
const round = (v, digits = 3) => Number(v.toFixed(digits));

/** 줄인 id로 항목을 찾는다. */
export function findById(items, id, what = '항목') {
  const key = String(id ?? '');
  const hits = key.length >= 4 ? items.filter((x) => x.id.startsWith(key)) : [];
  if (hits.length !== 1) throw new Error(`${what}을(를) 찾을 수 없어요: ${key}. get_project로 지금 id를 확인해 주세요.`);
  return hits[0];
}

/** 겹치거나 맞닿은 구간을 합치고 프레임 경계에 맞춘다. */
export function cleanRanges(ranges, total, fps) {
  const sorted = ranges
    .map((r) => ({
      start: Math.round(clamp(r.start, 0, total) * fps),
      end: Math.round(clamp(r.end, 0, total) * fps),
    }))
    .filter((r) => r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged.map((r) => ({ start: r.start / fps, end: r.end / fps }));
}

/**
 * 타임라인 구간들을 잘라내고 뒤를 당긴다. 자막은 남은 장면에 걸친 만큼 남긴다.
 * 배경음악 같은 오디오 트랙은 건드리지 않는다.
 */
export function cutRanges(project, ranges) {
  const fps = fpsExact(project.fps);
  const clean = cleanRanges(ranges, totalDuration({ ...project, subtitles: [], audios: [] }), fps);
  if (!project.clips.length || !clean.length) return { project, removed: [] };

  let split = project;
  for (const t of clean.flatMap((r) => [r.start, r.end])) split = splitClipAt(split, t)?.project ?? split;
  const items = layout(split);
  const doomed = new Set(
    items.filter((it) => {
      const middle = (it.start + it.end) / 2;
      return clean.some((r) => middle > r.start && middle < r.end);
    }).map((it) => it.clip.id),
  );
  if (!doomed.size) return { project, removed: [] };
  const cut = deleteItems({ ...split, linkSubtitles: false }, doomed);
  const next = { ...cut, linkSubtitles: project.linkSubtitles };
  if (project.linkSubtitles) next.subtitles = carrySubtitles(split, next);
  return { project: next, removed: clean };
}

function carrySubtitles(before, after) {
  const now = new Map(layout(after).map((it) => [it.clip.id, it]));
  const items = layout(before);
  const kept = items.filter((it) => now.has(it.clip.id));
  const oldEnd = items[items.length - 1].end;
  const newEnd = now.size ? Math.max(...[...now.values()].map((it) => it.end)) : 0;
  const result = [];
  for (const sub of before.subtitles) {
    if (sub.start >= oldEnd - 1e-6) {
      const shift = newEnd - oldEnd;
      result.push({ ...sub, start: Math.max(0, sub.start + shift), end: Math.max(0.1, sub.end + shift) });
      continue;
    }
    const under = kept.filter((it) => Math.min(it.end, sub.end) - Math.max(it.start, sub.start) > 1e-3);
    if (!under.length) continue;
    const first = under[0];
    const last = under[under.length - 1];
    const start = now.get(first.clip.id).start + Math.max(0, sub.start - first.start);
    // 영상 끝을 넘어가는 자막은 넘어간 길이를 그대로 둔다.
    const beyond = last === items[items.length - 1] ? sub.end : Math.min(sub.end, last.end);
    const end = now.get(last.clip.id).start + beyond - last.start;
    if (end - start >= 0.1) result.push({ ...sub, start, end });
  }
  return result;
}

// ---------------------------------------------------------------- 무음 찾기

const toDb = (v) => 20 * Math.log10(Math.max(v, 0.5) / 255);

/**
 * 타임라인에서 말이나 소리가 없는 구간을 찾는다. 영상 클립의 원래 소리만 보고 배경음악은 무시한다.
 * @param {(mediaId:string)=>Uint8Array|undefined} peaksOf
 */
export function findSilence(project, peaksOf, { minSilence = 0.7, padding = 0.15, thresholdDb } = {}) {
  const total = totalDuration({ ...project, subtitles: [], audios: [] });
  const count = Math.ceil(total * PEAK_RATE);
  const levels = new Float32Array(count);
  const known = new Uint8Array(count); // 소리를 알 수 있는 칸
  for (const it of layout(project)) {
    const media = mediaById(project, it.clip.mediaId);
    const peaks = media.hasAudio && !it.clip.muted ? peaksOf(media.id) : null;
    if (!peaks?.length) continue;
    const to = Math.min(count, Math.ceil(it.end * PEAK_RATE));
    for (let i = Math.max(0, Math.floor(it.start * PEAK_RATE)); i < to; i++) {
      const a = Math.floor((it.clip.in + (i / PEAK_RATE - it.start) * it.clip.speed) * PEAK_RATE);
      const b = Math.max(a + 1, Math.ceil(a + it.clip.speed));
      for (let k = Math.max(0, a); k < b && k < peaks.length; k++) levels[i] = Math.max(levels[i], peaks[k]);
      known[i] = 1;
    }
  }
  const heard = [...levels].filter((_, i) => known[i]).sort((a, b) => a - b);
  if (!heard.length) return { ranges: [], thresholdDb: null, reason: '타임라인의 영상에 소리가 없어요.' };
  const at = (q) => toDb(heard[Math.floor((heard.length - 1) * q)]);
  const floor = at(0.1);
  const loud = at(0.95);
  const limit = thresholdDb ?? clamp(floor + (loud - floor) * 0.35, -48, -20);
  if (thresholdDb === undefined && loud - floor < 10) {
    return { ranges: [], thresholdDb: null, reason: '소리 크기가 내내 비슷해서 조용한 구간을 가려낼 수 없어요. threshold_db를 직접 정해 보세요.' };
  }

  // 아주 짧은 잡음은 조용한 구간을 끊지 않는다.
  const quiet = Array.from(levels, (v, i) => Boolean(known[i]) && toDb(v) < limit);
  for (let i = 0; i < count;) {
    if (quiet[i] || !known[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < count && !quiet[j] && known[j]) j++;
    if (j - i < 3 && i > 0 && j < count) quiet.fill(true, i, j);
    i = j;
  }
  const ranges = [];
  for (let i = 0; i < count;) {
    if (!quiet[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < count && quiet[j]) j++;
    const start = i / PEAK_RATE;
    const end = Math.min(total, j / PEAK_RATE);
    if (end - start >= minSilence) {
      const range = { start: i === 0 ? 0 : start + padding, end: j === count ? total : end - padding };
      if (range.end - range.start >= 0.1) ranges.push(range);
    }
    i = j;
  }
  if (ranges.length === 1 && ranges[0].end - ranges[0].start >= total - 0.05) {
    return { ranges: [], thresholdDb: round(limit, 1), reason: '전체가 조용해서 자를 구간을 고르지 못했어요.' };
  }
  return { ranges, thresholdDb: round(limit, 1), reason: null };
}

// ---------------------------------------------------------------- 음성 인식 결과를 자막으로

/** 음성 인식이 필요한 원본 구간. 타임라인에 쓰인 부분만 고른다. */
export function speechSpans(project, { audioIds = null, start = 0, end = Infinity } = {}) {
  const spans = new Map();
  const add = (mediaId, from, to) => {
    const s = spans.get(mediaId);
    spans.set(mediaId, s ? { from: Math.min(s.from, from), to: Math.max(s.to, to) } : { from, to });
  };
  for (const it of speechItems(project, audioIds)) {
    if (it.end <= start || it.start >= end) continue;
    add(it.mediaId, it.in, it.out);
  }
  return [...spans].map(([mediaId, s]) => ({ mediaId, ...s }));
}

function speechItems(project, audioIds) {
  const hasAudio = (id) => mediaById(project, id)?.hasAudio;
  if (audioIds) {
    return project.audios.filter((a) => audioIds.includes(a.id))
      .map((a) => ({ mediaId: a.mediaId, start: a.start, end: audioEnd(a), in: a.in, out: a.out, speed: 1 }));
  }
  return layout(project).filter((it) => !it.clip.muted && hasAudio(it.clip.mediaId))
    .map((it) => ({ mediaId: it.clip.mediaId, start: it.start, end: it.end, in: it.clip.in, out: it.clip.out, speed: it.clip.speed }));
}

/** 원본 시간의 낱말을 타임라인 시간으로 옮긴다. 잘려 나간 낱말은 빠진다. */
export function wordsOnTimeline(project, wordsOf, audioIds = null) {
  const out = [];
  for (const it of speechItems(project, audioIds)) {
    for (const w of wordsOf(it.mediaId) ?? []) {
      const middle = (w.start + w.end) / 2;
      if (middle < it.in || middle >= it.out) continue;
      const at = (t) => it.start + (clamp(t, it.in, it.out) - it.in) / it.speed;
      out.push({ start: at(w.start), end: at(w.end), text: w.text });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** 낱말을 읽기 좋은 길이의 자막으로 묶는다. */
export function wordsToCues(words, { maxChars = 24, maxSeconds = 6, gap = 0.6 } = {}) {
  const cues = [];
  let current = null;
  for (const w of words) {
    const joined = current ? current.text + w.text : w.text.trimStart();
    const breaks = current && (
      w.start - current.end > gap
      || joined.trim().length > maxChars
      || w.end - current.start > maxSeconds
      || /[.?!。？！…]["'”’)]?\s*$/.test(current.text)
    );
    if (!current || breaks) {
      current = { start: w.start, end: w.end, text: w.text.trimStart() };
      cues.push(current);
    } else {
      current.text = joined;
      current.end = Math.max(current.end, w.end);
    }
  }
  const result = cues.map((c) => ({ ...c, text: c.text.trim() })).filter((c) => c.text);
  // 바로 이어지는 자막 사이의 짧은 빈틈을 메워 깜빡이지 않게 하고, 겹치지 않게 한다.
  result.forEach((c, i) => {
    const next = result[i + 1]?.start ?? Infinity;
    const wanted = Math.max(c.end + 0.2, c.start + 0.5);
    c.end = next - wanted < 0.3 ? next : wanted;
  });
  return result.filter((c) => c.end - c.start > 0.05);
}

// ---------------------------------------------------------------- 프로젝트 설명

const changed = (value, base) => {
  const diff = Object.fromEntries(Object.entries(value).filter(([k, v]) => k in base && v !== base[k]));
  return Object.keys(diff).length ? diff : undefined;
};
const nonZero = (v) => (v ? round(v) : undefined);

/** AI에게 보여줄 프로젝트 요약. 기본값과 같은 설정은 뺀다. */
export function describeProject(project, { subtitles = true } = {}) {
  const name = (id) => mediaById(project, id)?.name;
  return {
    canvas: { aspect: project.aspect, width: project.width, height: project.height, fps: project.fps },
    duration: round(totalDuration(project)),
    subtitles_follow_cuts: project.linkSubtitles,
    media: project.media.map((m) => ({
      id: shortId(m.id), name: m.name, path: m.path, kind: m.kind,
      duration: m.duration ? round(m.duration) : undefined, width: m.width, height: m.height, has_audio: m.hasAudio,
    })),
    clips: layout(project).map((it) => ({
      id: shortId(it.clip.id), media: shortId(it.clip.mediaId), name: name(it.clip.mediaId),
      start: round(it.start), end: round(it.end), source_in: round(it.clip.in), source_out: round(it.clip.out),
      speed: it.clip.speed !== 1 ? it.clip.speed : undefined,
      volume: it.clip.volume !== 1 ? round(it.clip.volume * 100, 1) : undefined,
      muted: it.clip.muted || undefined,
      fade_in: nonZero(it.clip.fadeIn), fade_out: nonZero(it.clip.fadeOut),
      audio_fade_in: nonZero(it.clip.audioFadeIn), audio_fade_out: nonZero(it.clip.audioFadeOut),
      transition_before: it.clip.transition ?? undefined,
      effects: changed(it.clip.effects, DEFAULT_EFFECTS), frame: changed(it.clip.frame, DEFAULT_FRAME),
    })),
    audios: project.audios.map((a) => ({
      id: shortId(a.id), media: shortId(a.mediaId), name: name(a.mediaId), start: round(a.start), end: round(audioEnd(a)),
      source_in: round(a.in), source_out: round(a.out), volume: round(a.volume * 100, 1), muted: a.muted || undefined,
      fade_in: nonZero(a.fadeIn), fade_out: nonZero(a.fadeOut),
    })),
    subtitle_count: project.subtitles.length,
    subtitles: subtitles
      ? [...project.subtitles].sort((a, b) => a.start - b.start).map((s) => ({
          id: shortId(s.id), start: round(s.start), end: round(s.end), text: s.text, style: changed(s.style, DEFAULT_SUBTITLE_STYLE),
        }))
      : undefined,
  };
}

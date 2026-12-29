// AI 도구의 실제 동작. 사람이 하는 편집과 같은 저장소를 바꾸므로 화면에 바로 보이고 되돌릴 수 있다.

import {
  cutRanges, describeProject, findById, findSilence, shortId, speechSpans, wordsOnTimeline, wordsToCues,
} from '../shared/aiEdits.js';
import * as T from '../shared/timeline.js';
import { chooseBackend, loadSettings, outputName, outputProject, runExport, toEncoderSettings } from './exportJob.js';
import { importFiles, mediaInfo } from './library.js';
import { capture, seek } from './preview.js';
import { saveProject } from './projectFile.js';
import { store } from './store.js';
import { zoomToFit } from './timelineView.js';
import { call, fileSize, shortTime, toast } from './util.js';

const START_WAIT = 20000;
const CHECK_WAIT = 25000;
const MAX_LINES = 400;

let hooks = null;
const r3 = (v) => Number(v.toFixed(3));
const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }];
const fail = (message) => {
  throw new Error(message);
};
const given = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** 편집이 이어질 때 알림이 쌓이지 않게 마지막 하나만 보여준다. */
let lastToast = null;
function notify(message) {
  lastToast?.remove();
  lastToast = toast(`AI: ${message}`);
}

function edit(label, next, extra = {}) {
  if (next === store.project) return text({ changed: false, message: '바뀐 것이 없어요.', ...extra });
  store.endGroup();
  store.commit(next);
  store.endGroup();
  notify(`${label}`);
  return text({
    changed: true, message: label, duration: r3(T.totalDuration(next)),
    clips: next.clips.length, subtitles: next.subtitles.length, ...extra,
  });
}

const targets = (items, ids, what) => {
  if (!items.length) fail(`${what}이(가) 하나도 없어요.`);
  return ids ? ids.map((id) => findById(items, id, what)) : items;
};
const media = (id) => findById(store.project.media, id, '미디어');

/** 원본 구간을 파일 길이 안으로 맞춘다. */
function sourceRange(m, from, to) {
  const start = m.kind === 'image' ? 0 : from ?? 0;
  const longest = m.kind === 'image' ? Infinity : m.duration;
  const end = Math.min(to ?? (m.kind === 'image' ? T.DEFAULT_IMAGE_SECONDS : m.duration), longest);
  if (end - start < 0.04) fail(`"${m.name}"의 구간이 잘못됐어요: ${start}~${end}초 (전체 ${m.duration}초)`);
  return { in: start, out: end };
}

function subtitleRange(start, end) {
  if (!(end - start >= 0.1)) fail(`자막 시간이 잘못됐어요: ${start}~${end}초`);
  return { start, end };
}

// ---------------------------------------------------------------- 오래 걸리는 작업

let choosing = false; // 저장 위치를 고르는 창이 떠 있는지
const jobs = new Map();
let jobSerial = 0;

function startJob(kind, label, run) {
  const running = [...jobs.values()].find((j) => j.kind === kind && j.status === 'running');
  if (running) fail(`이미 ${label} 작업을 하고 있어요. job_id: ${running.id}`);
  const job = { id: `${kind}-${++jobSerial}`, kind, status: 'running', progress: '준비 중', controller: new AbortController() };
  job.update = (progress) => {
    job.progress = progress;
    hooks.onActivity(`AI ${label} ${progress}`);
  };
  job.update('준비 중');
  job.finished = run(job).then(
    (result) => Object.assign(job, { status: 'done', result }),
    (e) => Object.assign(job, e.cancelled || job.controller.signal.aborted
      ? { status: 'cancelled', result: '취소했어요.' }
      : { status: 'failed', result: e.message }),
  ).finally(() => hooks.onActivity(''));
  jobs.set(job.id, job);
  return waitJob(job, START_WAIT);
}

async function waitJob(job, ms) {
  await Promise.race([job.finished, new Promise((r) => { setTimeout(r, ms); })]);
  if (job.status === 'running') {
    return text({ job_id: job.id, status: 'running', progress: job.progress, next: 'check_job을 다시 불러 끝날 때까지 확인하세요.' });
  }
  if (job.status === 'failed') fail(job.result);
  return text({ job_id: job.id, status: job.status, result: job.result });
}

let speechProgress = null;
window.native.on('speech-progress', (p) => speechProgress?.(p));

async function runTranscribe(job, args, audioIds) {
  const language = args.language ?? 'ko';
  const spans = speechSpans(store.project, { audioIds, start: args.start, end: args.end });
  if (!spans.length) fail('말을 인식할 소리가 없어요. 영상에 소리가 있는지, 음소거돼 있지 않은지 확인해 주세요.');
  const words = new Map();
  let device = null;
  const stop = () => call('speech:cancel');
  job.controller.signal.addEventListener('abort', stop);
  try {
    for (const [i, span] of spans.entries()) {
      job.controller.signal.throwIfAborted();
      const m = T.mediaById(store.project, span.mediaId);
      const part = spans.length > 1 ? ` (${i + 1}/${spans.length})` : '';
      speechProgress = (p) => {
        device = p.device ?? device;
        job.update(`${p.stage === 'model' ? '모델 받는 중 ' : ''}${Math.floor(p.ratio * 100)}%${part}${p.device ? `, ${p.device}` : ''}`);
      };
      words.set(span.mediaId, await call('speech:run', m, { from: span.from, to: span.to, language }));
    }
  } finally {
    speechProgress = null;
    job.controller.signal.removeEventListener('abort', stop);
  }

  // 인식하는 동안 편집했을 수 있으니 지금 타임라인에 맞춘다.
  const p = store.project;
  const from = args.start ?? 0;
  const to = args.end ?? Infinity;
  const timeline = wordsOnTimeline(p, (id) => words.get(id), audioIds).filter((w) => w.start >= from && w.start < to);
  const cues = wordsToCues(timeline, { maxChars: args.max_chars ?? (p.width >= p.height ? 24 : 14) });
  let added = 0;
  if (args.add_subtitles && cues.length) {
    const keep = args.replace_existing ? [] : p.subtitles;
    const style = { ...p.subtitles[0]?.style, ...args.style };
    const subs = cues.map((c) => T.createSubtitle(c.start, c.end, c.text, style));
    edit(`음성 인식 자막 ${subs.length}개 추가`, { ...p, subtitles: [...keep, ...subs] });
    added = subs.length;
  }
  const lines = cues.slice(0, MAX_LINES).map((c) => `[${r3(c.start)}-${r3(c.end)}] ${c.text}`);
  return {
    added_subtitles: added, count: cues.length, ...(device && { processed_by: device }), transcript: lines.join('\n') || '알아들은 말이 없어요.',
    ...(cues.length > MAX_LINES && { more: `뒤에 ${cues.length - MAX_LINES}줄이 더 있어요. start를 ${r3(cues[MAX_LINES].start)}로 해서 add_subtitles 없이 다시 부르면 이어서 볼 수 있어요.` }),
  };
}

async function runAiExport(job, args) {
  const saved = loadSettings();
  const s = {
    ...saved,
    ...(args.short_side && { shortSide: args.short_side }),
    ...(args.codec && { codec: args.codec }),
    ...(args.quality && { quality: args.quality, rateMode: 'quality' }),
  };
  if (s.rateMode === 'bitrate' && !(s.bitrate > 0)) s.rateMode = 'quality';
  const project = outputProject(s);
  const backend = chooseBackend(await call('encoders:list', false), s) ?? fail('쓸 수 있는 인코더가 없어요.');
  const output = await call('ai:free-path', args.path, 'mp4', outputName());
  const result = await runExport({
    project, settings: toEncoderSettings(s, backend), output, signal: job.controller.signal,
    onProgress: (m) => job.update(m.stage === 'video' ? `${Math.floor(m.ratio * 100)}%` : m.stage === 'audio' ? '소리 처리 중' : '마무리 중'),
  });
  notify(`내보내기를 마쳤어요. ${output}`);
  return {
    path: output, size: fileSize(result.size), took: shortTime(result.seconds),
    width: project.width, height: project.height, fps: project.fps, codec: s.codec, encoder: backend,
  };
}

// ---------------------------------------------------------------- 도구

const HANDLERS = {
  get_project: ({ include_subtitles = true }) => text({
    file: store.file, unsaved_changes: store.dirty, playhead: r3(store.time),
    selected: store.selection.ids.length ? { type: store.selection.type, ids: store.selection.ids.map(shortId) } : undefined,
    ...describeProject(store.project, { subtitles: include_subtitles }),
  }),

  find_media_files: async ({ folder, query }) => text(await call('ai:find-files', folder, query)),

  async import_media({ paths, add_to_timeline = true }) {
    const before = new Set(store.project.media.map((m) => m.id));
    const added = await importFiles(paths);
    const failed = paths.filter((p) => !added.some((m) => m.path === p));
    if (!added.length) fail(`파일을 불러오지 못했어요. 경로와 형식을 확인해 주세요: ${failed.join(', ')}`);
    const first = !store.project.clips.length;
    let next = store.project;
    if (add_to_timeline) {
      for (const m of added) {
        next = m.kind === 'audio'
          ? { ...next, audios: [...next.audios, T.createAudio(m, 0)] }
          : T.insertClip(next, T.createClip(m));
      }
    }
    const result = edit(`파일 ${added.length}개 불러오기`, next, {
      media: added.map((m) => ({ id: shortId(m.id), name: m.name, kind: m.kind, duration: r3(m.duration ?? 0), already_loaded: before.has(m.id) || undefined })),
      failed: failed.length ? failed : undefined,
    });
    if (first && add_to_timeline) requestAnimationFrame(zoomToFit);
    return result;
  },

  async view_frames({ times, count = 8, media_id: id }) {
    const m = id && media(id);
    if (m?.kind === 'audio') fail('소리 파일이라 볼 장면이 없어요.');
    const total = m ? m.duration : T.totalDuration(store.project);
    if (!m && !total) fail('타임라인이 비어 있어요. import_media나 add_clip으로 영상을 먼저 넣어 주세요.');
    const wanted = m?.kind === 'image' ? [0]
      : (times ?? Array.from({ length: count }, (_, i) => (total * (i + 0.5)) / count)).map((t) => Math.min(t, total));
    // 결과가 AI 앱의 크기 제한(1MB)을 넘지 않게 장면이 많으면 작게 줄인다.
    const side = wanted.length <= 2 ? 960 : wanted.length <= 6 ? 640 : 480;
    const shots = m
      ? (await call('ai:frames', m, wanted, side)).map((data, i) => ({ time: wanted[i], data }))
      : await capture(wanted, side, 0.72);
    return shots.flatMap((s) => [
      { type: 'text', text: `${m ? `${m.name} 원본` : '타임라인'} ${r3(s.time)}초` },
      { type: 'image', data: s.data, mimeType: 'image/jpeg' },
    ]);
  },

  cut_ranges({ ranges }) {
    const bad = ranges.find((r) => r.end <= r.start);
    if (bad) fail(`끝이 시작보다 빨라요: ${bad.start}~${bad.end}`);
    const { project, removed } = cutRanges(store.project, ranges);
    const seconds = removed.reduce((n, r) => n + r.end - r.start, 0);
    return edit(`구간 ${removed.length}개, ${seconds.toFixed(1)}초 잘라내기`, project, { removed_seconds: r3(seconds) });
  },

  async remove_silence({ min_silence: minSilence, padding, threshold_db: thresholdDb, preview_only: preview }) {
    if (!store.project.clips.length) fail('타임라인에 영상이 없어요.');
    const peaks = new Map();
    for (const id of new Set(store.project.clips.map((c) => c.mediaId))) {
      const m = T.mediaById(store.project, id);
      if (m.hasAudio) peaks.set(id, mediaInfo(id).peaks ?? await call('media:peaks', m));
    }
    const found = findSilence(store.project, (id) => peaks.get(id), given({ minSilence, padding, thresholdDb }));
    const ranges = found.ranges.map((r) => ({ start: r3(r.start), end: r3(r.end) }));
    const seconds = found.ranges.reduce((n, r) => n + r.end - r.start, 0);
    const info = { threshold_db: found.thresholdDb, count: ranges.length, silent_seconds: r3(seconds), ranges: ranges.slice(0, 200) };
    if (preview || !ranges.length) return text({ changed: false, message: found.reason ?? (ranges.length ? '자르지 않고 찾기만 했어요.' : '조건에 맞는 무음 구간이 없어요.'), ...info });
    return edit(`무음 ${ranges.length}곳, ${seconds.toFixed(1)}초 잘라내기`, cutRanges(store.project, found.ranges).project, info);
  },

  transcribe(args) {
    const audioIds = args.audio_ids ? targets(store.project.audios, args.audio_ids, '오디오').map((a) => a.id) : null;
    return startJob('speech', '음성 인식', (job) => runTranscribe(job, args, audioIds));
  },

  add_subtitles({ items, style }) {
    const p = store.project;
    const look = { ...p.subtitles[0]?.style, ...style };
    const subs = items.map((s) => {
      const { start, end } = subtitleRange(s.start, s.end);
      return T.createSubtitle(start, end, s.text, look);
    });
    return edit(`자막 ${subs.length}개 추가`, { ...p, subtitles: [...p.subtitles, ...subs] }, { ids: subs.map((s) => shortId(s.id)) });
  },

  update_subtitles({ items = [], style, ids }) {
    const p = store.project;
    if (!items.length && !style) fail('items나 style 중 하나는 있어야 해요.');
    const patches = new Map(items.map(({ id, ...patch }) => [findById(p.subtitles, id, '자막').id, given(patch)]));
    const styled = new Set(style ? targets(p.subtitles, ids, '자막').map((s) => s.id) : []);
    const subtitles = p.subtitles.map((s) => {
      if (!patches.has(s.id) && !styled.has(s.id)) return s;
      const next = { ...s, ...patches.get(s.id), ...(styled.has(s.id) && { style: { ...s.style, ...style } }) };
      subtitleRange(next.start, next.end);
      return next;
    });
    return edit(`자막 ${new Set([...patches.keys(), ...styled]).size}개 고치기`, { ...p, subtitles });
  },

  add_clip({ media_id: id, index, source_in: from, source_out: to }) {
    const m = media(id);
    if (m.kind === 'audio') fail('소리 파일은 add_audio로 넣어 주세요.');
    const clip = T.createClip(m, sourceRange(m, from, to));
    return edit(`"${m.name}" 넣기`, T.insertClip(store.project, clip, index), { id: shortId(clip.id) });
  },

  split_clip({ times }) {
    let next = store.project;
    let done = 0;
    for (const t of times) {
      const split = T.splitClipAt(next, t);
      if (!split) continue;
      next = split.project;
      done++;
    }
    return edit(`${done}곳 나누기`, next, { clips_now: describeProject(next, { subtitles: false }).clips.map(({ id, start, end }) => ({ id, start, end })) });
  },

  update_clips({ ids, source_in: from, source_out: to, volume, effects, frame, fade_in: fadeIn, fade_out: fadeOut, audio_fade_in: audioFadeIn, audio_fade_out: audioFadeOut, speed, muted }) {
    const p = store.project;
    const chosen = targets(p.clips, ids, '클립');
    if ((from !== undefined || to !== undefined) && chosen.length > 1) fail('원본 구간은 클립 하나씩 바꿔 주세요.');
    const patch = given({ fadeIn, fadeOut, audioFadeIn, audioFadeOut, speed, muted, volume: volume === undefined ? undefined : volume / 100 });
    const next = T.updateClips(p, chosen.map((c) => c.id), (c) => {
      const m = T.mediaById(p, c.mediaId);
      const own = { ...patch };
      if (m.kind === 'image') delete own.speed;
      return {
        ...own,
        ...((from !== undefined || to !== undefined) && sourceRange(m, from ?? c.in, to ?? c.out)),
        ...(effects && { effects: { ...c.effects, ...effects } }),
        ...(frame && { frame: { ...c.frame, ...frame } }),
      };
    });
    return edit(`클립 ${chosen.length}개 설정 바꾸기`, next);
  },

  move_clip({ id, index }) {
    const p = store.project;
    const clip = findById(p.clips, id, '클립');
    const from = p.clips.indexOf(clip);
    const to = Math.min(index, p.clips.length - 1);
    return edit('클립 순서 바꾸기', to === from ? p : T.moveClip(p, clip.id, to > from ? to + 1 : to));
  },

  set_transition({ ids, type, duration = 0.5 }) {
    const p = store.project;
    const chosen = targets(p.clips, ids, '클립').filter((c) => c !== p.clips[0]);
    if (!chosen.length) fail('맨 앞 클립에는 전환을 넣을 수 없어요. 뒤쪽 클립을 골라 주세요.');
    const transition = type === 'none' ? null : { type, duration };
    return edit(`장면 전환 ${chosen.length}곳 ${transition ? '넣기' : '없애기'}`, T.updateClips(p, chosen.map((c) => c.id), () => ({ transition: transition && { ...transition } })));
  },

  add_audio({ media_id: id, start = 0, source_in: from, source_out: to, volume = 100, fade_in: fadeIn = 0, fade_out: fadeOut = 0 }) {
    const m = media(id);
    if (!m.hasAudio) fail(`"${m.name}"에는 소리가 없어요.`);
    const a = { ...T.createAudio(m, start), ...sourceRange(m, from, to), volume: volume / 100, fadeIn, fadeOut };
    return edit(`"${m.name}" 소리 넣기`, { ...store.project, audios: [...store.project.audios, a] }, { id: shortId(a.id) });
  },

  update_audios({ ids, start, source_in: from, source_out: to, volume, muted, fade_in: fadeIn, fade_out: fadeOut }) {
    const p = store.project;
    const chosen = new Set(targets(p.audios, ids, '오디오'));
    const patch = given({ start, muted, fadeIn, fadeOut, volume: volume === undefined ? undefined : volume / 100 });
    const audios = p.audios.map((a) => (chosen.has(a)
      ? { ...a, ...patch, ...sourceRange(T.mediaById(p, a.mediaId), from ?? a.in, to ?? a.out) } : a));
    return edit(`오디오 ${chosen.size}개 설정 바꾸기`, { ...p, audios });
  },

  delete_items({ ids }) {
    const p = store.project;
    const all = [...p.clips, ...p.audios, ...p.subtitles];
    const found = [...new Set(ids.map((id) => findById(all, id).id))];
    return edit(`항목 ${found.length}개 지우기`, T.deleteItems(p, found));
  },

  set_canvas({ aspect, short_side: side, fps, subtitles_follow_cuts: linkSubtitles }) {
    const p = store.project;
    const size = aspect || side ? T.canvasSize(aspect ?? p.aspect, side ?? Math.min(p.width, p.height)) : {};
    const next = { ...p, ...given({ aspect, fps, linkSubtitles }), ...size, ...((aspect || side || fps) && { canvasAuto: false }) };
    return edit('화면 설정 바꾸기', next, { width: next.width, height: next.height, fps: next.fps });
  },

  history({ action, steps = 1 }) {
    let done = 0;
    while (done < steps && (action === 'undo' ? store.canUndo : store.canRedo)) {
      store[action]();
      done++;
    }
    if (done) notify(`${action === 'undo' ? '실행 취소' : '다시 실행'} ${done}번`);
    return text({ done, duration: r3(T.totalDuration(store.project)), clips: store.project.clips.length, subtitles: store.project.subtitles.length });
  },

  seek({ time }) {
    seek(time);
    return text({ playhead: r3(store.time) });
  },

  async save_project({ path }) {
    const waiting = { status: 'waiting', message: '편집기에 저장 위치를 고르는 창이 떠 있어요. 사용자에게 위치를 골라 달라고 한 뒤 get_project의 file로 저장됐는지 확인하세요.' };
    if (choosing) return text(waiting);
    const file = path ? await call('ai:free-path', path, 'efai') : store.file;
    choosing = !file;
    const saving = saveProject({ file, front: true }).finally(() => {
      choosing = false;
    });
    saving.then((saved) => saved && notify(`저장했어요. ${saved}`), () => {});
    // 사람이 위치를 고르는 동안 AI 앱의 제한 시간을 넘기지 않게 한다.
    const saved = await Promise.race([saving, new Promise((r) => { setTimeout(r, START_WAIT, waiting); })]);
    if (!saved) fail('사용자가 저장을 취소했어요.');
    return text(saved === waiting ? waiting : { saved });
  },

  async open_project({ path }) {
    if (!path.toLowerCase().endsWith('.efai')) fail('.efai 파일만 열 수 있어요. 영상은 import_media로 불러와 주세요.');
    if (store.dirty) fail('지금 프로젝트에 저장하지 않은 내용이 있어요. 사용자에게 저장할지 물어보고 save_project를 먼저 불러 주세요.');
    const { data, file } = await call('project:open', path);
    await hooks.loadProject(data, file);
    notify(`프로젝트를 열었어요. ${file}`);
    return HANDLERS.get_project({});
  },

  export_video(args) {
    if (!T.totalFrames(store.project)) fail('타임라인이 비어 있어요.');
    return startJob('export', '내보내기', (job) => runAiExport(job, args));
  },

  check_job({ job_id: id, cancel }) {
    const job = jobs.get(id) ?? fail(`작업을 찾을 수 없어요: ${id}`);
    if (cancel) job.controller.abort();
    return waitJob(job, CHECK_WAIT);
  },
};

export function initAiTools(options) {
  hooks = options;
  window.native.on('ai-request', async ({ id, tool, args }) => {
    let result;
    try {
      if (!Object.hasOwn(HANDLERS, tool)) fail('편집기가 모르는 도구예요. 편집기의 AI 연결 창에서 Claude 앱에 다시 연결해 주세요.');
      result = { ok: true, content: await HANDLERS[tool](args) };
    } catch (e) {
      console.warn(tool, e);
      result = { ok: false, message: e.message };
    }
    await call('ai:reply', id, result).catch(console.warn);
  });
}

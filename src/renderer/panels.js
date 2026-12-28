// 왼쪽 패널: 미디어 목록과 자막 목록

import { removeMedia } from '../shared/timeline.js';
import { formatSrt, parseSrt } from '../shared/subtitles.js';
import { createSubtitle, fpsExact, totalDuration } from '../shared/timeline.js';
import { importFiles, library, mediaInfo, optimize, relink } from './library.js';
import { seek } from './preview.js';
import { store } from './store.js';
import { commitEdit, placeMedia, startMediaDrag } from './timelineView.js';
import { $, call, guard, h, shortTime, timecode, toast } from './util.js';

const DEFAULT_SUBTITLE_SECONDS = 3;

export function showTab(name) {
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const b of document.querySelectorAll('[data-body]')) b.hidden = b.dataset.body !== name;
}

// ---------------------------------------------------------------- 미디어

function describe(m) {
  if (m.kind === 'image') return `사진 · ${m.width}×${m.height}`;
  if (m.kind === 'audio') return `소리 · ${shortTime(m.duration)}`;
  return `${shortTime(m.duration)} · ${m.width}×${m.height} · ${Number(m.fps.toFixed(2))}fps`;
}

function thumbStyle(m, info) {
  if (m.kind === 'image' && info.url) return { backgroundImage: `url("${info.url}")` };
  if (!info.thumbs) return {};
  const { count, url } = info.thumbs;
  return { backgroundImage: `url("${url}")`, backgroundSize: `${count * 100}% auto`, backgroundPosition: '0 center' };
}

function mediaCard(m) {
  const info = mediaInfo(m.id);
  const used = store.project.clips.some((c) => c.mediaId === m.id) || store.project.audios.some((a) => a.mediaId === m.id);
  const missing = info.status === 'missing';
  const card = h('div', { className: `media-card ${missing ? 'missing' : ''}`, draggable: !missing, title: m.path, dataset: { media: m.id } },
    h('div', { className: 'media-thumb', style: thumbStyle(m, info) }, m.kind === 'audio' ? '음악' : ''),
    h('div', { style: { minWidth: 0 } },
      h('div', { className: 'media-name' }, m.name),
      h('div', { className: 'media-meta' }, missing ? '파일을 찾을 수 없어요' : info.status === 'proxy' ? `미리보기 준비 중 ${Math.round((info.progress ?? 0) * 100)}%` : describe(m))),
    info.status === 'proxy' && h('div', { className: 'media-progress' }, h('i', { style: { width: `${(info.progress ?? 0) * 100}%` } })),
    h('div', { className: 'media-actions' },
      missing
        ? h('button', { onclick: guard(() => relink(m)) }, '다시 연결')
        : h('button', { onclick: () => placeMedia(m) }, '타임라인에 추가'),
      !missing && m.kind === 'video' && m.hasAudio && h('button', { title: '이 영상의 소리만 오디오 트랙에 넣어요', onclick: () => placeMedia(m, { asAudio: true, start: store.time }) }, '소리만'),
      !missing && m.kind === 'video' && info.status === 'ready' && !info.usesProxy && Math.min(m.width, m.height) > 1080
        && h('button', { title: '미리보기가 끊길 때 가벼운 파일을 만들어 써요. 내보내기에는 원본을 써요.', onclick: () => optimize(m) }, '가볍게'),
      h('button', { onclick: guard(() => removeWithConfirm(m, used)) }, '제거')));
  card.addEventListener('dragstart', (e) => startMediaDrag(e, m));
  card.addEventListener('dblclick', (e) => {
    if (!missing && !e.target.closest('button')) placeMedia(m);
  });
  return card;
}

async function removeWithConfirm(m, used) {
  if (used) {
    const r = await call('dialog:confirm', {
      message: `"${m.name}"을(를) 목록에서 제거할까요?`,
      detail: '타임라인에 넣은 클립도 함께 지워져요. 원본 파일은 그대로 남아요.',
      buttons: ['제거', '취소'], cancelId: 1,
    });
    if (r !== 0) return;
  }
  commitEdit(removeMedia(store.project, m.id));
}

let mediaKey = null;
function renderMedia() {
  const list = store.project.media;
  $('media-list').replaceChildren(
    ...(list.length ? list.map(mediaCard) : [h('div', { className: 'empty' }, '파일을 불러오거나 창에 끌어다 놓으세요.')]),
  );
}

// ---------------------------------------------------------------- 자막

export function addSubtitleHere() {
  const p = store.project;
  const fps = fpsExact(p.fps);
  const start = Math.round(store.time * fps) / fps;
  // 다음 자막과 겹치지 않는 길이로 넣고, 모양은 바로 앞 자막을 따른다.
  const next = Math.min(...p.subtitles.filter((s) => s.start > start + 0.3).map((s) => s.start), Infinity);
  let end = Math.min(start + DEFAULT_SUBTITLE_SECONDS, next);
  const total = totalDuration(p);
  if (p.clips.length && start < total) end = Math.min(end, Math.max(total, start + 0.5));
  const previous = [...p.subtitles].filter((s) => s.start <= start).sort((a, b) => b.start - a.start)[0] ?? p.subtitles[0];
  const sub = createSubtitle(start, end, '자막을 입력하세요', previous?.style);
  store.commit({ ...p, subtitles: [...p.subtitles, sub] }, { select: { type: 'subtitle', ids: [sub.id] } });
  showTab('subtitles');
  const text = $('subtitle-text');
  text?.focus();
  text?.select();
}

function renderSubtitles() {
  const subs = [...store.project.subtitles].sort((a, b) => a.start - b.start);
  $('subtitle-list').replaceChildren(
    ...(subs.length
      ? subs.map((s) =>
          h('button', {
            className: `subtitle-item ${store.isSelected(s.id) ? 'selected' : ''}`,
            onclick: (e) => {
              if (e.ctrlKey && store.selection.type === 'subtitle') {
                store.select('subtitle', store.isSelected(s.id) ? store.selection.ids.filter((x) => x !== s.id) : [...store.selection.ids, s.id]);
                return;
              }
              store.select('subtitle', [s.id]);
              seek(s.start);
            },
          }, h('time', {}, `${timecode(s.start, 1)} ~ ${timecode(s.end, 1)}`), s.text || '(빈 자막)'))
      : [h('div', { className: 'empty' }, '재생 위치에 자막을 추가하거나 SRT 파일을 불러오세요.')]),
  );
  $('btn-srt-save').disabled = !subs.length;
}

async function openSrt() {
  const text = await call('srt:open');
  if (text === null) return;
  const cues = parseSrt(text);
  if (!cues.length) throw new Error('자막을 찾지 못했어요. SRT 형식인지 확인해 주세요.');
  const p = store.project;
  let keep = p.subtitles;
  if (keep.length) {
    const r = await call('dialog:confirm', {
      message: '지금 있는 자막은 어떻게 할까요?', detail: `불러온 자막은 ${cues.length}개예요.`,
      buttons: ['남겨 두고 추가', '모두 바꾸기', '취소'], cancelId: 2,
    });
    if (r === 2) return;
    if (r === 1) keep = [];
  }
  const style = p.subtitles[0]?.style;
  store.commit({ ...p, subtitles: [...keep, ...cues.map((c) => createSubtitle(c.start, c.end, c.text, style))] });
  toast(`자막 ${cues.length}개를 불러왔어요.`);
}

export async function importAndPlace(paths) {
  const wasEmpty = !store.project.clips.length && !store.project.media.length;
  const added = await importFiles(paths);
  // 처음 불러온 파일은 바로 편집할 수 있게 타임라인에도 넣는다.
  if (wasEmpty) added.forEach((m) => placeMedia(m));
}

export function initPanels() {
  for (const b of document.querySelectorAll('[data-tab]')) b.addEventListener('click', () => showTab(b.dataset.tab));
  $('btn-import').addEventListener('click', guard(async () => importAndPlace(await call('dialog:import'))));
  $('btn-add-sub').addEventListener('click', addSubtitleHere);
  $('btn-srt-open').addEventListener('click', guard(openSrt));
  $('btn-srt-save').addEventListener('click', guard(async () => {
    if (await call('srt:save', formatSrt(store.project.subtitles))) toast('자막 파일을 저장했어요.');
  }));
  store.on('project', () => {
    const p = store.project;
    const key = [p.media, p.clips, p.audios];
    if (!mediaKey || key.some((k, i) => k !== mediaKey[i])) renderMedia();
    mediaKey = key;
    renderSubtitles();
  });
  store.on('selection', renderSubtitles);
  library.addEventListener('change', renderMedia);
  renderMedia();
  renderSubtitles();
}

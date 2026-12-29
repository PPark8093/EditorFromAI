// 화면 전체를 연결하는 시작점: 단축키, 파일 열기와 저장, 자막 끌기

import * as T from '../shared/timeline.js';
import { measureSubtitle } from '../shared/subtitles.js';
import { initAi } from './aiPanel.js';
import { openExport } from './exportDialog.js';
import { isExporting } from './exportJob.js';
import { initInspector, loadFonts } from './inspector.js';
import { attachAll } from './library.js';
import { addSubtitleHere, importAndPlace, initPanels, showTab } from './panels.js';
import { activeSubtitles, initPreview, isPlaying, pause, seek, setMonitorVolume, togglePlay } from './preview.js';
import { store } from './store.js';
import { cancelDrag, commitEdit, initTimeline, zoomBy, zoomToFit } from './timelineView.js';
import { $, call, guard, h, timecode, toast } from './util.js';

const frame = () => 1 / T.fpsExact(store.project.fps);

// ---------------------------------------------------------------- 편집 명령

function split() {
  const { type, ids } = store.selection;
  if (type === 'audio') {
    const r = T.splitAudioAt(store.project, ids[0], store.time);
    if (r) store.commit(r.project, { select: { type: 'audio', ids: [r.rightId] } });
    else toast('재생 위치를 자르려는 오디오 위에 놓아 주세요.');
    return;
  }
  const r = T.splitClipAt(store.project, store.time);
  if (r) store.commit(r.project, { select: { type: 'clip', ids: [r.rightId] } });
  else toast('재생 위치를 자르려는 클립 가운데에 놓아 주세요.');
}

/** 재생 위치를 기준으로 클립의 앞이나 뒤를 버린다. */
function trimToPlayhead(edge) {
  const item = T.clipsAt(store.project, store.time).pop();
  if (!item) return;
  const next = edge === 'left'
    ? T.trimClip(store.project, item.clip.id, 'left', store.time - item.start)
    : T.trimClip(store.project, item.clip.id, 'right', store.time - item.end);
  const start = item.start + (item.overlapF ? item.overlapF * frame() : 0);
  if (edge === 'right' && store.time <= start) return;
  commitEdit(next);
  if (edge === 'left') seek(item.start);
}

function remove() {
  const { type, ids } = store.selection;
  if (!ids.length) return;
  if (type === 'transition') commitEdit(T.updateClip(store.project, ids[0], { transition: null }));
  else commitEdit(T.deleteItems(store.project, ids), { removedSubtitles: type === 'subtitle' ? ids.length : 0 });
}

function duplicate() {
  const { type, ids } = store.selection;
  const p = store.project;
  if (type === 'clip') {
    const index = Math.max(...ids.map((id) => p.clips.findIndex((c) => c.id === id))) + 1;
    const copies = p.clips.filter((c) => ids.includes(c.id)).map((c) => ({ ...c, id: T.uid(), transition: null }));
    let next = p;
    copies.forEach((c, i) => {
      next = T.insertClip(next, c, index + i);
    });
    store.commit(next, { select: { type, ids: copies.map((c) => c.id) } });
  } else if (type === 'subtitle') {
    const copies = p.subtitles.filter((s) => ids.includes(s.id)).map((s) => ({ ...s, id: T.uid(), start: s.end, end: s.end * 2 - s.start }));
    store.commit({ ...p, subtitles: [...p.subtitles, ...copies] }, { select: { type, ids: copies.map((c) => c.id) } });
  } else if (type === 'audio') {
    const copies = p.audios.filter((a) => ids.includes(a.id)).map((a) => ({ ...a, id: T.uid(), start: T.audioEnd(a) }));
    store.commit({ ...p, audios: [...p.audios, ...copies] }, { select: { type, ids: copies.map((c) => c.id) } });
  }
}

// ---------------------------------------------------------------- 프로젝트 파일

const projectName = () => (store.file ? store.file.split(/[\\/]/).pop().replace(/\.efai$/i, '') : '새 프로젝트');

async function save() {
  const { project } = store;
  const file = await call('project:save', project, store.file, projectName());
  if (!file) return false;
  store.markSaved(project, file);
  await call('project:autosave', store.dirty ? { project: store.project, file } : null);
  toast('저장했어요.');
  return true;
}

/** 저장하지 않은 내용이 있으면 물어본다. 계속해도 되면 true. */
async function confirmDiscard() {
  if (!store.dirty) return true;
  const r = await call('dialog:confirm', {
    message: `"${projectName()}"의 바뀐 내용을 저장할까요?`, detail: '저장하지 않으면 바뀐 내용이 사라져요.',
    buttons: ['저장', '저장 안 함', '취소'], cancelId: 2,
  });
  if (r === 2) return false;
  return r === 1 || save();
}

async function openProject(file) {
  pause();
  if (!(await confirmDiscard())) return;
  const r = await call('project:open', file);
  if (r) await loadProject(r.data, r.file);
}

async function loadProject(data, file, options) {
  const project = T.normalizeProject(data);
  store.load(project, file, options);
  await attachAll(project);
  requestAnimationFrame(zoomToFit);
}

async function newProject() {
  pause();
  if (!(await confirmDiscard())) return;
  store.load(T.createProject());
  await call('project:autosave', null);
}

function initAutosave() {
  let last = store.project;
  setInterval(() => {
    if (store.project === last) return;
    last = store.project;
    call('project:autosave', store.dirty ? { project: store.project, file: store.file } : null).catch(console.warn);
  }, 10000);
}

window.native.on('close-request', guard(async () => {
  if (isExporting()) {
    const r = await call('dialog:confirm', { message: '내보내는 중이에요. 그만두고 닫을까요?', buttons: ['계속 내보내기', '그만두고 닫기'], cancelId: 0 });
    if (r === 0) return;
    await call('export:cancel');
    await call('export:end');
  }
  pause();
  if (!(await confirmDiscard())) return;
  await call('project:autosave', null);
  await call('window:close');
}));
window.native.on('open-file', guard((file) => openProject(file)));

// ---------------------------------------------------------------- 단축키

const SHORTCUTS = [
  ['재생/멈춤', 'Space'], ['자르기', 'S'], ['앞부분 버리기', 'Q'], ['뒷부분 버리기', 'W'],
  ['자막 추가', 'T'], ['삭제', 'Delete'], ['복제', 'Ctrl+D'], ['클립 모두 선택', 'Ctrl+A'],
  ['한 프레임 이동', '← →'], ['1초 이동', 'Shift+← →'], ['처음/끝으로', 'Home / End'], ['앞/뒤 컷으로', '↑ ↓'],
  ['실행 취소', 'Ctrl+Z'], ['다시 실행', 'Ctrl+Y'], ['저장', 'Ctrl+S'], ['열기', 'Ctrl+O'],
  ['내보내기', 'Ctrl+E'], ['타임라인 확대', 'Ctrl+휠, + -'], ['전체 보기', 'Shift+Z'], ['단축키 보기', 'F1'],
];

function showHelp() {
  const dialog = h('dialog', {}, h('h2', {}, '단축키'),
    h('div', { className: 'dialog-body' }, h('div', { className: 'shortcuts' }, ...SHORTCUTS.map(([a, b]) => h('div', {}, a, h('kbd', {}, b))))),
    h('div', { className: 'dialog-actions' }, h('button', { className: 'primary', onclick: () => dialog.close() }, '닫기')));
  dialog.addEventListener('close', () => dialog.remove());
  $('dialogs').append(dialog);
  dialog.showModal();
}

function jumpCut(direction) {
  const points = T.layout(store.project).flatMap((it) => [it.start, it.end]).sort((a, b) => a - b);
  const eps = frame() / 2;
  const next = direction > 0 ? points.find((t) => t > store.time + eps) : points.findLast((t) => t < store.time - eps);
  if (next !== undefined) seek(next);
}

function onKeyDown(e) {
  if (document.querySelector('dialog[open]')) return;
  const ctrl = e.ctrlKey || e.metaKey;
  // 한글 입력 상태에서도 단축키가 동작하도록 글자가 아니라 키 위치로 판단한다.
  const key = e.code;
  const typing = e.target.closest?.('textarea, input[type=number], input[type=text], select');
  if (ctrl) {
    const map = {
      KeyS: guard(save), KeyO: guard(() => openProject()), KeyN: guard(newProject), KeyE: openExport,
      ...(typing ? {} : {
        KeyZ: () => (e.shiftKey ? store.redo() : store.undo()), KeyY: () => store.redo(), KeyD: duplicate,
        KeyA: () => store.select('clip', store.project.clips.map((c) => c.id)),
      }),
    };
    if (map[key]) {
      e.preventDefault();
      if (!e.repeat || key === 'KeyZ' || key === 'KeyY') map[key]();
    }
    return;
  }
  if (typing) {
    if (key === 'Escape') e.target.blur();
    return;
  }
  const map = {
    Space: togglePlay, KeyK: togglePlay, KeyS: split, KeyQ: () => trimToPlayhead('left'), KeyW: () => trimToPlayhead('right'),
    KeyT: addSubtitleHere, Delete: remove, Backspace: remove,
    ArrowLeft: () => seek(store.time - (e.shiftKey ? 1 : frame())), ArrowRight: () => seek(store.time + (e.shiftKey ? 1 : frame())),
    ArrowUp: () => jumpCut(-1), ArrowDown: () => jumpCut(1),
    Home: () => seek(0), End: () => seek(T.totalDuration(store.project)),
    Equal: () => zoomBy(1.4), NumpadAdd: () => zoomBy(1.4), Minus: () => zoomBy(1 / 1.4), NumpadSubtract: () => zoomBy(1 / 1.4),
    F1: showHelp, Escape: () => cancelDrag() || store.select(null),
    ...(e.shiftKey ? { KeyZ: zoomToFit } : {}),
  };
  if (!map[key]) return;
  e.preventDefault();
  const repeatable = key.startsWith('Arrow') || key === 'Equal' || key === 'Minus';
  if (!e.repeat || repeatable) map[key]();
}

// ---------------------------------------------------------------- 미리보기에서 자막 끌기

const measureCtx = document.createElement('canvas').getContext('2d');
const measure = (sub) => {
  const { width, height } = $('canvas');
  return measureSubtitle(measureCtx, sub, width, height);
};

function updateOutline() {
  const box = $('sub-outline');
  const sub = store.selection.type === 'subtitle'
    && activeSubtitles(store.project).find((s) => s.id === store.selection.ids[0]);
  box.hidden = !sub || isPlaying();
  if (box.hidden) return;
  const canvas = $('canvas');
  const k = canvas.clientWidth / canvas.width;
  const m = measure(sub).box;
  Object.assign(box.style, {
    left: `${canvas.offsetLeft + m.x * k}px`, top: `${canvas.offsetTop + m.y * k}px`, width: `${m.w * k}px`, height: `${m.h * k}px`,
  });
}

function initSubtitleDrag() {
  const canvas = $('canvas');
  const hit = (e) => {
    const r = canvas.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * canvas.width;
    const y = ((e.clientY - r.top) / r.height) * canvas.height;
    return activeSubtitles(store.project).findLast((s) => {
      const { box } = measure(s);
      return x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h;
    });
  };
  canvas.addEventListener('pointermove', (e) => {
    if (!e.buttons) canvas.style.cursor = hit(e) ? 'move' : 'default';
  });
  canvas.addEventListener('pointerdown', (e) => {
    const sub = hit(e);
    if (!sub || e.button !== 0) return;
    pause();
    store.select('subtitle', [sub.id]);
    canvas.setPointerCapture(e.pointerId);
    const r = canvas.getBoundingClientRect();
    const free = canvas.height - measure(sub).height;
    const move = (ev) => {
      const dx = ((ev.clientX - e.clientX) / r.width) * 100;
      const dy = free > 0 ? (((ev.clientY - e.clientY) / r.height) * canvas.height * 100) / free : 0;
      const round = (v) => Math.round(T.clamp(v, 0, 100) * 10) / 10;
      let x = round(sub.style.x + dx);
      if (Math.abs(x - 50) < 1.2) x = 50; // 가운데에 달라붙는다
      store.commit(T.updateSubtitle(store.project, sub.id, { style: { ...sub.style, x, y: round(sub.style.y + dy) } }), { group: `subdrag:${sub.id}` });
    };
    const up = () => {
      canvas.removeEventListener('pointermove', move);
      store.endGroup();
    };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up, { once: true });
    canvas.addEventListener('pointercancel', up, { once: true });
  });
  canvas.addEventListener('dblclick', (e) => {
    if (hit(e)) $('subtitle-text')?.focus();
  });
}

// ---------------------------------------------------------------- 파일 끌어다 놓기

function initFileDrop() {
  const hint = $('drop-hint');
  const isFile = (e) => e.dataTransfer?.types.includes('Files');
  window.addEventListener('dragover', (e) => {
    if (!isFile(e)) return;
    e.preventDefault();
    hint.hidden = false;
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) hint.hidden = true;
  });
  window.addEventListener('drop', guard(async (e) => {
    if (!isFile(e)) return;
    e.preventDefault();
    hint.hidden = true;
    const paths = [...e.dataTransfer.files].map((f) => window.native.pathOf(f)).filter(Boolean);
    const project = paths.find((p) => p.toLowerCase().endsWith('.efai'));
    if (project) await openProject(project);
    else await importAndPlace(paths);
  }));
}

// ---------------------------------------------------------------- 상태 표시

function updateTop() {
  $('btn-undo').disabled = !store.canUndo;
  $('btn-redo').disabled = !store.canRedo;
  const name = `${projectName()}${store.dirty ? ' (저장 안 됨)' : ''}`;
  if ($('project-name').textContent !== name) {
    $('project-name').textContent = name;
    call('window:title', `${name} - EditorFromAI`);
  }
  $('chk-link').checked = store.project.linkSubtitles;
  updateTools();
}

function updateTools() {
  const { type, ids } = store.selection;
  $('btn-delete').disabled = !ids.length;
  $('btn-duplicate').disabled = !ids.length || type === 'transition';
}

function updateTime() {
  $('timecode').textContent = `${timecode(store.time)} / ${timecode(T.totalDuration(store.project))}`;
  updateOutline();
}

async function start() {
  const on = (id, fn) => $(id).addEventListener('click', (e) => {
    e.currentTarget.blur(); // 스페이스가 버튼을 다시 누르지 않게 한다
    fn();
  });
  on('btn-new', guard(newProject));
  on('btn-open', guard(() => openProject()));
  on('btn-save', guard(save));
  on('btn-undo', () => store.undo());
  on('btn-redo', () => store.redo());
  on('btn-help', showHelp);
  on('btn-export', openExport);
  on('btn-play', togglePlay);
  on('btn-start', () => seek(0));
  on('btn-end', () => seek(T.totalDuration(store.project)));
  on('btn-prev', () => seek(store.time - frame()));
  on('btn-next', () => seek(store.time + frame()));
  on('btn-split', split);
  on('btn-trim-left', () => trimToPlayhead('left'));
  on('btn-trim-right', () => trimToPlayhead('right'));
  on('btn-delete', remove);
  on('btn-duplicate', duplicate);
  $('chk-link').addEventListener('change', (e) => store.commit({ ...store.project, linkSubtitles: e.target.checked }));
  $('monitor').addEventListener('input', (e) => setMonitorVolume(e.target.value / 100));
  window.addEventListener('keydown', onKeyDown);

  initPreview();
  initTimeline();
  initInspector();
  initPanels();
  initSubtitleDrag();
  initFileDrop();
  store.on('project saved load', () => {
    updateTop();
    updateTime();
  });
  store.on('time', updateTime);
  store.on('selection', () => {
    updateTools();
    updateOutline();
    if (store.selection.type === 'subtitle') showTab('subtitles');
  });
  new ResizeObserver(updateOutline).observe($('stage'));
  updateTop();
  updateTime();
  loadFonts();

  const { recovery, openFile } = await call('app:init');
  if (recovery?.project) {
    const r = await call('dialog:confirm', {
      message: '저장하지 않고 닫힌 작업이 있어요. 이어서 할까요?', buttons: ['이어서 하기', '버리기'], cancelId: 0,
    });
    if (r === 0) await loadProject(recovery.project, recovery.file, { dirty: true });
    else await call('project:autosave', null);
  } else if (openFile) await openProject(openFile);
  initAutosave();
  await initAi({ loadProject });
}

const report = (text) => window.native.invoke('log:renderer', text).catch(() => {});
window.addEventListener('error', (e) => report(`${e.message} ${e.error?.stack ?? ''}`));
window.addEventListener('unhandledrejection', (e) => report(`${e.reason?.stack ?? e.reason}`));

start().catch((e) => {
  console.error(e);
  report(e.stack);
  toast(e.message, 'error');
});

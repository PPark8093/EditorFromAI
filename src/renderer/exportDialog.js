// 내보내기 창: 화질 설정, GPU 인코더 선택, 진행 상황

import { BACKENDS, CODECS, QUALITIES, SPEEDS, suggestedBitrate } from '../shared/encoders.js';
import { measureSubtitle, drawSubtitle, subtitleFont, subtitleStates } from '../shared/subtitles.js';
import { FPS_OPTIONS, canvasSize, fpsExact, totalDuration, totalFrames } from '../shared/timeline.js';
import { mediaInfo } from './library.js';
import { pause } from './preview.js';
import { store } from './store.js';
import { $, call, fileSize, h, shortTime, toast } from './util.js';

const KEY = 'export-settings';
const MAX_IMAGE_SIDE = 7680;

const defaults = {
  shortSide: 'project', fps: 'project', codec: 'h264', backend: 'auto', rateMode: 'quality',
  quality: 'high', bitrate: 0, speed: 'balanced', audioBitrate: 192, hwDecode: false,
};

function loadSettings() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY)) };
  } catch {
    return { ...defaults };
  }
}

/** 고른 해상도와 프레임을 적용한 프로젝트 */
function outputProject(s) {
  const p = store.project;
  const size = s.shortSide === 'project' ? {} : canvasSize(p.aspect, Number(s.shortSide));
  return { ...p, ...size, fps: s.fps === 'project' ? p.fps : Number(s.fps) };
}

const toPng = (canvas) =>
  new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? b.arrayBuffer().then((a) => resolve(new Uint8Array(a)), reject) : reject(new Error('그림을 만들지 못했어요.'))), 'image/png');
  });

/** 자막을 미리보기와 같은 함수로 그려 투명 PNG로 보낸다. */
async function sendSubtitles(project) {
  const { width: W, height: H } = project;
  const subs = project.subtitles.filter((s) => s.text.trim());
  const totalF = totalFrames(project);
  const states = subtitleStates(subs, fpsExact(project.fps), totalF);
  if (!states.some((s) => s.ids.length)) return null;
  await Promise.all([...new Set(subs.map((s) => subtitleFont(s.style, 40)))].map((f) => document.fonts.load(f, '가A')));

  const probe = document.createElement('canvas').getContext('2d');
  const box = { x0: W, y0: H, x1: 0, y1: 0 };
  for (const s of subs) {
    const { box: b } = measureSubtitle(probe, s, W, H);
    box.x0 = Math.min(box.x0, b.x);
    box.y0 = Math.min(box.y0, b.y);
    box.x1 = Math.max(box.x1, b.x + b.w);
    box.y1 = Math.max(box.y1, b.y + b.h);
  }
  const x = Math.max(0, Math.floor(box.x0 / 2) * 2);
  const y = Math.max(0, Math.floor(box.y0 / 2) * 2);
  const w = Math.max(2, Math.min(W, Math.ceil(box.x1 / 2) * 2) - x);
  const hh = Math.max(2, Math.min(H, Math.ceil(box.y1 / 2) * 2) - y);
  const canvas = h('canvas', { width: w, height: hh });
  const g = canvas.getContext('2d');
  const byId = new Map(subs.map((s) => [s.id, s]));

  await call('export:asset', 'blank.png', await toPng(canvas));
  const files = new Map();
  const out = [];
  for (const state of states) {
    let file = null;
    if (state.ids.length) {
      const key = state.ids.join();
      file = files.get(key);
      if (!file) {
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.clearRect(0, 0, w, hh);
        g.translate(-x, -y);
        for (const id of state.ids) drawSubtitle(g, byId.get(id), W, H);
        file = `sub-${files.size}.png`;
        await call('export:asset', file, await toPng(canvas));
        files.set(key, file);
      }
    }
    out.push({ startF: state.startF, endF: state.endF, file });
  }
  return { x, y, states: out };
}

/** 사진은 촬영 방향과 투명 배경을 처리한 PNG로 바꿔 보낸다. */
async function sendImages(project) {
  const used = new Set(project.clips.map((c) => c.mediaId));
  const images = {};
  for (const m of project.media.filter((x) => x.kind === 'image' && used.has(x.id))) {
    const { image } = mediaInfo(m.id);
    if (!image) throw new Error(`사진을 찾을 수 없어요: ${m.name}`);
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = h('canvas', { width: Math.round(image.naturalWidth * scale), height: Math.round(image.naturalHeight * scale) });
    const g = canvas.getContext('2d', { alpha: false });
    g.drawImage(image, 0, 0, canvas.width, canvas.height);
    images[m.id] = `img-${m.id}.png`;
    await call('export:asset', images[m.id], await toPng(canvas));
  }
  return images;
}

let open = false;
export const isExportOpen = () => open;

export function openExport() {
  if (open) return;
  if (!totalFrames(store.project)) {
    toast('타임라인에 영상을 먼저 넣어 주세요.');
    return;
  }
  pause();
  open = true;
  const s = loadSettings();
  let encoders = null;
  const dialog = h('dialog', { id: 'export-dialog' });
  dialog.addEventListener('close', () => {
    open = false;
    dialog.remove();
  });

  // ------------------------------------------------------------ 설정 화면
  const pick = (label, key, options, note) => {
    const el = h('select', { id: `ex-${key}` }, ...options.map((o) => h('option', { value: o.id }, o.label)));
    el.value = String(s[key]);
    el.addEventListener('change', () => {
      s[key] = el.value;
      refresh();
    });
    return h('label', { className: 'field' }, h('span', {}, label), el, note);
  };
  const p = store.project;
  const sizes = [2160, 1440, 1080, 720, 480].map((n) => {
    const { width, height } = canvasSize(p.aspect, n);
    return { id: n, label: `${n}p${n === 2160 ? ' (4K)' : ''} · ${width}×${height}` };
  });
  const codecNote = h('span', { className: 'note' });
  const encoderNote = h('span', { className: 'note' });
  const backendEl = h('select', { id: 'ex-backend' });
  backendEl.addEventListener('change', () => {
    s.backend = backendEl.value;
    refresh();
  });
  const recheck = h('button', { type: 'button', title: 'eGPU를 새로 연결했다면 눌러 주세요', onclick: () => detect(true) }, '다시 찾기');
  const bitrate = h('input', { type: 'number', min: 1, max: 300, step: 1, id: 'ex-bitrate' });
  bitrate.addEventListener('input', () => {
    s.bitrate = Number(bitrate.value);
    refresh();
  });
  const qualityRow = pick('화질', 'quality', QUALITIES);
  const bitrateRow = h('label', { className: 'field' }, h('span', {}, '비트레이트'), h('span', { className: 'group' }, bitrate, 'Mbps'));
  const hw = h('input', { type: 'checkbox', checked: s.hwDecode });
  hw.addEventListener('change', () => {
    s.hwDecode = hw.checked;
  });
  const summary = h('div', { className: 'note' });
  const start = h('button', { type: 'button', className: 'primary', id: 'ex-start', onclick: () => run() }, '저장 위치 고르고 시작');
  const settingsView = h('div', {},
    h('h2', {}, '내보내기'),
    h('div', { className: 'dialog-body' },
      pick('해상도', 'shortSide', [{ id: 'project', label: `프로젝트와 같게 · ${p.width}×${p.height}` }, ...sizes]),
      pick('프레임', 'fps', [{ id: 'project', label: `프로젝트와 같게 · ${p.fps} fps` }, ...FPS_OPTIONS.map((o) => ({ id: o.value, label: `${o.value} fps` }))]),
      pick('코덱', 'codec', CODECS, codecNote),
      h('div', { className: 'field' }, h('label', { htmlFor: 'ex-backend' }, '인코딩 장치'), h('span', { className: 'group' }, backendEl, recheck), encoderNote),
      pick('화질 방식', 'rateMode', [{ id: 'quality', label: '화질 기준 (권장)' }, { id: 'bitrate', label: '비트레이트 직접 지정' }]),
      qualityRow,
      bitrateRow,
      pick('인코딩 속도', 'speed', SPEEDS),
      pick('소리 음질', 'audioBitrate', [{ id: 128, label: '128 kbps' }, { id: 192, label: '192 kbps (권장)' }, { id: 320, label: '320 kbps' }]),
      h('label', { className: 'check', title: '원본을 읽는 작업에도 GPU를 써요. 문제가 생기면 CPU로 다시 시도해요.' }, hw, '원본 읽기(디코딩)에도 GPU 쓰기'),
      summary),
    h('div', { className: 'dialog-actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, '닫기'), start));

  function chosenBackend() {
    const ok = (b) => encoders?.find((e) => e.codec === s.codec && e.backend === b)?.ok;
    if (s.backend !== 'auto' && ok(s.backend)) return s.backend;
    return BACKENDS.find((b) => ok(b.id))?.id ?? null;
  }

  function refresh() {
    codecNote.textContent = CODECS.find((c) => c.id === s.codec).hint;
    qualityRow.hidden = s.rateMode !== 'quality';
    bitrateRow.hidden = s.rateMode !== 'bitrate';
    const out = outputProject(s);
    if (s.rateMode === 'bitrate' && !(s.bitrate > 0) && document.activeElement !== bitrate) {
      s.bitrate = suggestedBitrate(out.width, out.height, out.fps, s.codec);
    }
    if (document.activeElement !== bitrate) bitrate.value = s.bitrate || '';
    if (encoders) {
      const backend = chosenBackend();
      backendEl.replaceChildren(...BACKENDS.map((b) => {
        const e = encoders.find((x) => x.codec === s.codec && x.backend === b.id);
        return h('option', { value: b.id, disabled: !e?.ok, title: e?.reason ?? '' }, b.label + (e?.ok ? '' : ' - 사용 불가'));
      }));
      if (backend) backendEl.value = backend;
      const gpu = encoders.filter((e) => e.ok && e.backend !== 'cpu');
      const outdated = encoders.find((e) => /드라이버/.test(e.reason ?? ''));
      encoderNote.textContent = backend && backend !== 'cpu'
        ? 'GPU 가속을 사용해요.'
        : outdated?.reason ?? (gpu.length ? '이 코덱은 GPU로 인코딩할 수 없어요. 다른 코덱을 고르면 GPU를 쓸 수 있어요.' : '쓸 수 있는 GPU 인코더가 없어서 CPU로 인코딩해요.');
      start.disabled = !backend || (s.rateMode === 'bitrate' && !(s.bitrate >= 1));
    } else {
      backendEl.replaceChildren(h('option', {}, 'GPU를 찾는 중...'));
      encoderNote.textContent = '';
      start.disabled = true;
    }
    recheck.disabled = !encoders;
    const seconds = totalDuration(out);
    const size = s.rateMode === 'bitrate' && s.bitrate > 0
      ? ` · 예상 용량 약 ${fileSize(((s.bitrate * 1e6 + s.audioBitrate * 1000) * seconds) / 8)}` : '';
    summary.textContent = `길이 ${shortTime(seconds)} · ${out.width}×${out.height} · ${out.fps} fps${size}`;
  }

  async function detect(again) {
    encoders = null;
    refresh();
    try {
      encoders = await call('encoders:list', again);
    } catch (e) {
      toast(e.message, 'error');
      encoders = [];
    }
    refresh();
  }

  // ------------------------------------------------------------ 진행 화면
  async function run() {
    const project = outputProject(s);
    const settings = {
      codec: s.codec, backend: chosenBackend(), rateMode: s.rateMode, quality: s.quality, bitrate: s.bitrate, speed: s.speed, audioBitrate: Number(s.audioBitrate), hwDecode: s.hwDecode,
    };
    localStorage.setItem(KEY, JSON.stringify({ ...s, bitrate: 0 }));
    let output;
    try {
      const name = store.file ? store.file.split(/[\\/]/).pop().replace(/\.efai$/i, '') : '내 영상';
      output = await call('export:choose', name);
    } catch (e) {
      toast(e.message, 'error');
      return;
    }
    if (!output) return;
    if (project.media.some((m) => m.path === output)) {
      toast('원본 파일과 같은 이름으로는 저장할 수 없어요. 다른 이름을 골라 주세요.', 'error');
      return;
    }

    const bar = h('i');
    const status = h('div', {}, '자막과 사진을 준비하는 중');
    const detail = h('div', { className: 'note' }, ' ');
    const cancel = h('button', {
      type: 'button',
      onclick: () => {
        cancel.disabled = true;
        cancelled = true;
        call('export:cancel');
      },
    }, '취소');
    let cancelled = false;
    dialog.replaceChildren(h('h2', {}, '내보내는 중'),
      h('div', { className: 'dialog-body' }, status, h('div', { className: 'progress' }, bar), detail),
      h('div', { className: 'dialog-actions' }, cancel));
    dialog.oncancel = (e) => e.preventDefault();
    progressHandler = (m) => {
      if (m.stage === 'audio') status.textContent = '소리를 처리하는 중';
      else if (m.stage === 'finish') {
        status.textContent = '파일을 마무리하는 중';
        bar.style.width = '100%';
      } else {
        status.textContent = `${Math.floor(m.ratio * 100)}%`;
        bar.style.width = `${m.ratio * 100}%`;
        detail.textContent = `${m.frames} / ${m.totalFrames} 프레임 · 초당 ${m.fps.toFixed(0)}프레임${m.remaining === null ? '' : ` · 남은 시간 약 ${shortTime(Math.ceil(m.remaining))}`}`;
      }
    };

    try {
      await call('export:begin');
      const overlay = await sendSubtitles(project);
      const images = await sendImages(project);
      if (cancelled) throw Object.assign(new Error('취소'), { cancelled: true });
      const result = await call('export:run', { project, settings, output, overlay, images });
      showDone(output, result);
    } catch (e) {
      if (e.cancelled || cancelled) {
        dialog.close();
        toast('내보내기를 취소했어요.');
      } else showError(e, settings);
    } finally {
      progressHandler = null;
      dialog.oncancel = null;
      await call('export:end').catch(console.warn);
    }
  }

  function showDone(output, r) {
    dialog.replaceChildren(h('h2', {}, '내보내기를 마쳤어요'),
      h('div', { className: 'dialog-body', id: 'ex-done' },
        h('div', { style: { userSelect: 'text', wordBreak: 'break-all' } }, output),
        h('div', { className: 'note' }, `${fileSize(r.size)} · 걸린 시간 ${shortTime(r.seconds)} · 초당 ${(r.frames / Math.max(0.1, r.seconds)).toFixed(0)}프레임`)),
      h('div', { className: 'dialog-actions' },
        h('button', { type: 'button', onclick: () => call('export:reveal', output) }, '폴더 열기'),
        h('button', { type: 'button', onclick: () => call('export:play', output) }, '재생'),
        h('button', { type: 'button', className: 'primary', onclick: () => dialog.close() }, '닫기')));
  }

  function showError(e, settings) {
    const back = () => {
      dialog.replaceChildren(settingsView);
      refresh();
    };
    dialog.replaceChildren(h('h2', {}, '내보내지 못했어요'),
      h('div', { className: 'dialog-body', id: 'ex-error' },
        h('div', {}, e.message),
        settings.backend !== 'cpu' && h('div', { className: 'note' }, '인코딩 장치를 CPU로 바꾸면 해결될 수 있어요.'),
        h('div', { className: 'log' }, (e.detail ?? '').slice(-3000))),
      h('div', { className: 'dialog-actions' },
        h('button', { type: 'button', onclick: () => call('export:log') }, '기록 파일 열기'),
        h('button', { type: 'button', className: 'primary', onclick: back }, '설정으로 돌아가기')));
  }

  dialog.append(settingsView);
  $('dialogs').append(dialog);
  dialog.showModal();
  detect(false);
}

let progressHandler = null;
window.native.on('export-progress', (m) => progressHandler?.(m));

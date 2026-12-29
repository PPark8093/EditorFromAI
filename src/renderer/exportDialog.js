// 내보내기 창: 화질 설정, GPU 인코더 선택, 진행 상황

import { BACKENDS, CODECS, QUALITIES, SPEEDS, suggestedBitrate } from '../shared/encoders.js';
import { FPS_OPTIONS, canvasSize, totalDuration, totalFrames } from '../shared/timeline.js';
import { chooseBackend, loadSettings, outputName, outputProject, runExport, saveSettings, toEncoderSettings } from './exportJob.js';
import { pause } from './preview.js';
import { store } from './store.js';
import { $, call, fileSize, h, shortTime, toast } from './util.js';

let open = false;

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
    return chooseBackend(encoders, s);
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
    const settings = toEncoderSettings(s, chosenBackend());
    saveSettings(s);
    let output;
    try {
      output = await call('export:choose', outputName());
    } catch (e) {
      toast(e.message, 'error');
      return;
    }
    if (!output) return;
    if (project.media.some((m) => m.path === output)) {
      toast('원본 파일과 같은 이름으로는 저장할 수 없어요. 다른 이름을 골라 주세요.', 'error');
      return;
    }

    const controller = new AbortController();
    const bar = h('i');
    const status = h('div', {}, '자막과 사진을 준비하는 중');
    const detail = h('div', { className: 'note' }, ' ');
    const cancel = h('button', {
      type: 'button',
      onclick: () => {
        cancel.disabled = true;
        controller.abort();
      },
    }, '취소');
    dialog.replaceChildren(h('h2', {}, '내보내는 중'),
      h('div', { className: 'dialog-body' }, status, h('div', { className: 'progress' }, bar), detail),
      h('div', { className: 'dialog-actions' }, cancel));
    dialog.oncancel = (e) => e.preventDefault();
    const onProgress = (m) => {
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
      showDone(output, await runExport({ project, settings, output, onProgress, signal: controller.signal }));
    } catch (e) {
      if (e.cancelled) {
        dialog.close();
        toast('내보내기를 취소했어요.');
      } else showError(e, settings);
    } finally {
      dialog.oncancel = null;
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

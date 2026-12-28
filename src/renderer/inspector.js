// 오른쪽 설정 패널. 선택한 항목에 맞는 조절 항목을 보여준다.

import { ASPECTS, DEFAULT_EFFECTS, DEFAULT_FRAME, FPS_OPTIONS, MAX_SPEED, MAX_VOLUME, MIN_SPEED, TRANSITIONS, canvasSize, layout, mediaById, updateAudio, updateClip, updateClips, updateSubtitle } from '../shared/timeline.js';
import { store } from './store.js';
import { commitEdit } from './timelineView.js';
import { $, h, toast } from './util.js';

const panel = $('inspector');
let syncers = [];
let builtFor = '';
let fonts = ['Pretendard', 'Malgun Gothic'];

/** 실제로 설치된 글꼴 목록. 한글 글꼴 이름이 위로 오게 정렬한다. */
export async function loadFonts() {
  try {
    const all = await window.queryLocalFonts();
    const names = [...new Set(all.map((f) => f.family))].filter((n) => n !== 'Pretendard');
    const korean = (n) => /[가-힣]|malgun|nanum|gothic|batang|gulim|dotum|gungsuh|noto sans kr|noto serif kr|cjk kr/i.test(n);
    names.sort((a, b) => korean(b) - korean(a) || a.localeCompare(b, 'ko'));
    fonts = ['Pretendard', ...names];
    builtFor = '';
    render();
  } catch (e) {
    console.warn('글꼴 목록을 읽지 못했어요', e);
  }
}

// ---------------------------------------------------------------- 조절 항목 만들기

const section = (title, ...children) => h('div', { className: 'section' }, title && h('h3', {}, title), ...children);
const watch = (fn) => {
  syncers.push(fn);
  fn();
};

function slider({ label, min, max, step = 1, unit = '', get, set, curve = null }) {
  const id = `f${syncers.length}`;
  const toPos = curve?.toPos ?? ((v) => v);
  const fromPos = curve?.fromPos ?? ((v) => v);
  const range = h('input', { type: 'range', min: toPos(min), max: toPos(max), step: curve ? 0.01 : step, 'aria-label': label });
  const number = h('input', { type: 'number', id, min, max, step });
  const digits = String(step).split('.')[1]?.length ?? 0;
  const round = (v) => Number((Math.round(v / step) * step).toFixed(digits));
  range.addEventListener('input', () => set(round(fromPos(Number(range.value))), label));
  range.addEventListener('change', () => store.endGroup());
  number.addEventListener('change', () => {
    const v = Number(number.value);
    if (number.value !== '' && Number.isFinite(v)) set(Math.min(max, Math.max(min, v)), label);
    store.endGroup();
    sync();
  });
  watch(() => {
    const v = get();
    if (v === undefined) return;
    if (document.activeElement !== range || Number(range.value) !== toPos(v)) range.value = toPos(v);
    if (document.activeElement !== number) number.value = Number(v.toFixed(digits));
  });
  return h('div', { className: 'field' }, h('label', { htmlFor: id }, label), range, h('span', { className: 'number' }, number, unit));
}

function select({ label, options, get, set }) {
  const el = h('select', {}, ...options.map((o) => h('option', { value: o.id }, o.label)));
  el.addEventListener('change', () => set(el.value));
  watch(() => {
    const v = String(get());
    if (![...el.options].some((o) => o.value === v)) el.append(h('option', { value: v }, v));
    el.value = v;
  });
  return h('label', { className: 'field two' }, h('span', {}, label), el);
}

function check({ label, get, set }) {
  const el = h('input', { type: 'checkbox' });
  el.addEventListener('change', () => set(el.checked));
  watch(() => {
    el.checked = Boolean(get());
  });
  return h('label', { className: 'check' }, el, label);
}

function color({ label, get, set }) {
  const el = h('input', { type: 'color' });
  el.addEventListener('input', () => set(el.value, label));
  el.addEventListener('change', () => store.endGroup());
  watch(() => {
    el.value = get();
  });
  return h('label', { className: 'field two' }, h('span', {}, label), el);
}

function segmented({ label, options, get, set }) {
  const buttons = options.map((o) => h('button', { type: 'button', onclick: () => set(o.id) }, o.label));
  watch(() => {
    const v = get();
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i].id === v)));
  });
  return h('div', { className: 'field two' }, h('span', {}, label), h('div', { className: 'segmented' }, ...buttons));
}

const volumeSlider = (get, set) =>
  slider({ label: '음량', min: 0, max: MAX_VOLUME * 100, unit: '%', get: () => get() * 100, set: (v, g) => set(v / 100, g) });

// ---------------------------------------------------------------- 패널 내용

function clipPanel(ids) {
  const first = () => store.project.clips.find((c) => c.id === ids[0]);
  const media = mediaById(store.project, first().mediaId);
  const many = ids.length > 1;
  // 이전 값에 이어서 바꾸므로 여러 클립을 골라도 나머지 설정은 유지된다.
  const patch = (fn, group) =>
    commitEdit(updateClips(store.project, ids, fn), { group: group && `clip:${group}:${ids.join()}` });
  const field = (key) => ({ get: () => first()?.[key], set: (v, g) => patch(() => ({ [key]: v }), g) });
  const fx = (key) => ({
    get: () => first()?.effects[key], set: (v, g) => patch((c) => ({ effects: { ...c.effects, [key]: v } }), g),
  });
  const fr = (key) => ({
    get: () => first()?.frame[key], set: (v, g) => patch((c) => ({ frame: { ...c.frame, [key]: v } }), g),
  });
  const isVideo = media.kind === 'video';
  const applyAll = (key) => {
    const value = first()[key];
    commitEdit(updateClips(store.project, store.project.clips.map((c) => c.id), () => ({ [key]: { ...value } })));
    toast('모든 클립에 적용했어요.');
  };

  return [
    h('div', { className: 'inspector-title' }, many ? `클립 ${ids.length}개 선택` : media.name),
    isVideo && section('속도',
      slider({
        label: '배속', min: MIN_SPEED, max: MAX_SPEED, step: 0.05, unit: 'x', ...field('speed'),
        curve: { toPos: (v) => Math.log2(v), fromPos: (v) => 2 ** v },
      })),
    media.hasAudio && section('소리',
      volumeSlider(() => first()?.volume, (v, g) => patch(() => ({ volume: v }), g)),
      check({ label: '음소거', ...field('muted') }),
      slider({ label: '서서히 커짐', min: 0, max: 10, step: 0.1, unit: '초', ...field('audioFadeIn') }),
      slider({ label: '서서히 작아짐', min: 0, max: 10, step: 0.1, unit: '초', ...field('audioFadeOut') })),
    section('효과',
      slider({ label: '밝기', min: 0, max: 200, unit: '%', ...fx('brightness') }),
      slider({ label: '대비', min: 0, max: 200, unit: '%', ...fx('contrast') }),
      slider({ label: '채도', min: 0, max: 200, unit: '%', ...fx('saturation') }),
      slider({ label: '흐림', min: 0, max: 100, ...fx('blur') }),
      check({ label: '흑백', ...fx('grayscale') }),
      slider({ label: '페이드 인', min: 0, max: 5, step: 0.1, unit: '초', ...field('fadeIn') }),
      slider({ label: '페이드 아웃', min: 0, max: 5, step: 0.1, unit: '초', ...field('fadeOut') }),
      h('div', { className: 'row-buttons' },
        h('button', { onclick: () => patch(() => ({ effects: { ...DEFAULT_EFFECTS }, fadeIn: 0, fadeOut: 0 })) }, '효과 초기화'),
        !many && h('button', { title: '밝기, 대비, 채도, 흐림, 흑백을 모든 클립에 똑같이 적용해요', onclick: () => applyAll('effects') }, '모든 클립에 적용'))),
    section('화면 배치',
      select({
        label: '채우기', ...fr('fit'),
        options: [
          { id: 'contain', label: '전체 보이기 (빈 곳은 검정)' },
          { id: 'blur', label: '전체 보이기 (빈 곳은 흐린 배경)' },
          { id: 'cover', label: '화면 가득 채우기' },
        ],
      }),
      slider({ label: '확대', min: 10, max: 400, unit: '%', ...fr('zoom') }),
      slider({ label: '가로 위치', min: -100, max: 100, unit: '%', ...fr('x') }),
      slider({ label: '세로 위치', min: -100, max: 100, unit: '%', ...fr('y') }),
      segmented({ label: '회전', ...fr('rotation'), options: [0, 90, 180, 270].map((r) => ({ id: r, label: `${r}°` })) }),
      h('div', { className: 'row-buttons' },
        h('button', { onclick: () => patch(() => ({ frame: { ...DEFAULT_FRAME } })) }, '배치 초기화'),
        !many && h('button', { onclick: () => applyAll('frame') }, '모든 클립에 적용'))),
  ];
}

function transitionPanel(id) {
  const clip = () => store.project.clips.find((c) => c.id === id);
  const set = (transition, group) =>
    commitEdit(updateClip(store.project, id, { transition }), { group: group && `transition:${id}` });
  const note = h('div', { className: 'note' });
  watch(() => {
    const item = layout(store.project).find((i) => i.clip.id === id);
    if (!item?.clip.transition) note.textContent = '';
    else {
      const actual = item.overlapF / store.project.fps;
      note.textContent = actual < item.clip.transition.duration - 0.05
        ? `앞뒤 클립이 짧아서 ${actual.toFixed(1)}초로 줄여서 적용돼요.`
        : '전환하는 동안 앞뒤 클립이 겹쳐서 전체 길이가 그만큼 짧아져요.';
    }
  });
  return [
    h('div', { className: 'inspector-title' }, '장면 전환'),
    section(null,
      select({
        label: '종류',
        options: [{ id: '', label: '없음' }, ...TRANSITIONS],
        get: () => clip()?.transition?.type ?? '',
        set: (type) => set(type ? { type, duration: clip().transition?.duration ?? 1 } : null),
      }),
      slider({
        label: '길이', min: 0.1, max: 5, step: 0.1, unit: '초',
        get: () => clip()?.transition?.duration ?? 1,
        set: (duration, g) => set({ type: clip().transition?.type ?? 'fade', duration }, g),
      }),
      note,
      h('button', {
        onclick: () => {
          const transition = clip().transition ?? { type: 'fade', duration: 1 };
          const ids = store.project.clips.slice(1).map((c) => c.id);
          commitEdit(updateClips(store.project, ids, () => ({ transition: { ...transition } })));
        },
      }, '모든 컷에 적용')),
  ];
}

function subtitlePanel(ids) {
  const first = () => store.project.subtitles.find((s) => s.id === ids[0]);
  const many = ids.length > 1;
  const st = (key) => ({
    get: () => first()?.style[key],
    set: (v, g) => {
      const set = new Set(ids);
      store.commit({
        ...store.project,
        subtitles: store.project.subtitles.map((s) => (set.has(s.id) ? { ...s, style: { ...s.style, [key]: v } } : s)),
      }, { group: g && `sub:${key}:${ids.join()}` });
    },
  });
  const text = h('textarea', { id: 'subtitle-text', rows: 3, placeholder: '자막을 입력하세요' });
  if (!many) {
    text.addEventListener('input', () =>
      store.commit(updateSubtitle(store.project, ids[0], { text: text.value }), { group: `subtext:${ids[0]}` }));
    text.addEventListener('blur', () => store.endGroup());
    watch(() => {
      const s = first();
      if (s && text.value !== s.text) text.value = s.text;
    });
  }
  const time = (key) => ({
    get: () => first()?.[key],
    set: (v, g) => {
      const s = first();
      const next = key === 'start' ? { start: Math.min(v, s.end - 0.1) } : { end: Math.max(v, s.start + 0.1) };
      store.commit(updateSubtitle(store.project, ids[0], next), { group: g && `subtime:${key}` });
    },
  });
  const timeField = (label, key) => {
    const { get, set } = time(key);
    const el = h('input', { type: 'number', min: 0, step: 0.1 });
    el.addEventListener('change', () => {
      const v = Number(el.value);
      if (el.value !== '' && v >= 0) set(v);
      el.value = get().toFixed(2);
    });
    watch(() => {
      if (document.activeElement !== el) el.value = get()?.toFixed(2) ?? '';
    });
    return h('label', { className: 'field two' }, h('span', {}, `${label} (초)`), el);
  };

  return [
    h('div', { className: 'inspector-title' }, many ? `자막 ${ids.length}개 선택` : '자막'),
    !many && section(null, text, timeField('시작', 'start'), timeField('끝', 'end')),
    section('글자',
      select({ label: '글꼴', options: fonts.map((f) => ({ id: f, label: f })), ...st('font') }),
      slider({ label: '크기', min: 20, max: 240, ...st('size') }),
      color({ label: '글자 색', ...st('color') }),
      h('div', { className: 'group', style: { gap: '18px' } }, check({ label: '굵게', ...st('bold') }), check({ label: '기울임', ...st('italic') }), check({ label: '그림자', ...st('shadow') })),
      segmented({ label: '정렬', options: [{ id: 'left', label: '왼쪽' }, { id: 'center', label: '가운데' }, { id: 'right', label: '오른쪽' }], ...st('align') })),
    section('테두리와 배경',
      slider({ label: '테두리', min: 0, max: 30, ...st('outline') }),
      color({ label: '테두리 색', ...st('outlineColor') }),
      check({ label: '배경 상자', ...st('background') }),
      color({ label: '배경 색', ...st('backgroundColor') }),
      slider({ label: '배경 진하기', min: 0, max: 100, unit: '%', ...st('backgroundOpacity') })),
    section('위치',
      h('div', { className: 'note' }, '미리보기 화면에서 자막을 끌어서 옮길 수도 있어요.'),
      slider({ label: '가로', min: 0, max: 100, unit: '%', ...st('x') }),
      slider({ label: '세로', min: 0, max: 100, unit: '%', ...st('y') })),
    !many && section(null, h('button', {
      onclick: () => {
        const { style } = first();
        store.commit({ ...store.project, subtitles: store.project.subtitles.map((s) => ({ ...s, style: { ...style } })) });
        toast('모든 자막에 같은 모양을 적용했어요.');
      },
    }, '이 모양을 모든 자막에 적용')),
  ];
}

function audioPanel(ids) {
  const first = () => store.project.audios.find((a) => a.id === ids[0]);
  const patch = (value, group) => {
    let p = store.project;
    for (const id of ids) p = updateAudio(p, id, value);
    store.commit(p, { group: group && `audio:${group}:${ids.join()}` });
  };
  const field = (key) => ({ get: () => first()?.[key], set: (v, g) => patch({ [key]: v }, g) });
  return [
    h('div', { className: 'inspector-title' }, ids.length > 1 ? `오디오 ${ids.length}개 선택` : mediaById(store.project, first().mediaId).name),
    section('소리',
      volumeSlider(() => first()?.volume, (v, g) => patch({ volume: v }, g)),
      check({ label: '음소거', ...field('muted') }),
      slider({ label: '서서히 커짐', min: 0, max: 10, step: 0.1, unit: '초', ...field('fadeIn') }),
      slider({ label: '서서히 작아짐', min: 0, max: 10, step: 0.1, unit: '초', ...field('fadeOut') }),
      h('div', { className: 'note' }, '음악이 영상보다 길면 영상이 끝날 때 함께 끝나요.')),
  ];
}

function projectPanel() {
  const p = () => store.project;
  const shortSide = () => Math.min(p().width, p().height);
  const resize = (aspect, side) => store.commit({ ...p(), aspect, ...canvasSize(aspect, side), canvasAuto: false });
  const info = h('div', { className: 'note' });
  watch(() => {
    info.textContent = `${p().width} × ${p().height}`;
  });
  return [
    h('div', { className: 'inspector-title' }, '프로젝트 설정'),
    section(null,
      select({ label: '화면 비율', options: ASPECTS, get: () => p().aspect, set: (v) => resize(v, shortSide()) }),
      select({
        label: '해상도',
        options: [{ id: 720, label: '720p' }, { id: 1080, label: '1080p (FHD)' }, { id: 1440, label: '1440p (QHD)' }, { id: 2160, label: '2160p (4K)' }],
        get: shortSide,
        set: (v) => resize(p().aspect, Number(v)),
      }),
      select({
        label: '프레임', options: FPS_OPTIONS.map((o) => ({ id: o.value, label: `${o.value} fps` })),
        get: () => p().fps, set: (v) => store.commit({ ...p(), fps: Number(v), canvasAuto: false }),
      }),
      info,
      h('div', { className: 'note' }, '첫 영상을 넣으면 그 영상에 맞춰 자동으로 정해져요. 클립이나 자막을 고르면 여기에 설정이 나와요.')),
  ];
}

// ---------------------------------------------------------------- 갱신

function render() {
  const { type, ids } = store.selection;
  const p = store.project;
  const mediaKind = type === 'clip' ? mediaById(p, p.clips.find((c) => c.id === ids[0])?.mediaId)?.id : '';
  const key = `${type}|${ids.join()}|${mediaKind}|${fonts.length}`;
  if (key === builtFor) {
    sync();
    return;
  }
  builtFor = key;
  syncers = [];
  const build = {
    clip: () => clipPanel(ids), transition: () => transitionPanel(ids[0]), subtitle: () => subtitlePanel(ids), audio: () => audioPanel(ids),
  }[type] ?? projectPanel;
  panel.replaceChildren(...build().filter(Boolean));
  panel.scrollTop = 0;
}

function sync() {
  for (const fn of syncers) fn();
}

export function initInspector() {
  store.on('project selection', render);
  render();
}

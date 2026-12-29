// 내보내기 준비와 실행. 내보내기 창과 AI 도구가 함께 쓴다.

import { BACKENDS } from '../shared/encoders.js';
import { drawSubtitle, measureSubtitle, subtitleFont, subtitleStates } from '../shared/subtitles.js';
import { canvasSize, fpsExact, totalFrames } from '../shared/timeline.js';
import { mediaInfo } from './library.js';
import { store } from './store.js';
import { call, h } from './util.js';

const KEY = 'export-settings';
const MAX_IMAGE_SIDE = 7680;

const defaults = {
  shortSide: 'project', fps: 'project', codec: 'h264', backend: 'auto', rateMode: 'quality',
  quality: 'high', bitrate: 0, speed: 'balanced', audioBitrate: 192, hwDecode: false,
};

export function loadSettings() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY)) };
  } catch {
    return { ...defaults };
  }
}

/** 고른 해상도와 프레임을 적용한 프로젝트 */
export function outputProject(s) {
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

export const saveSettings = (s) => localStorage.setItem(KEY, JSON.stringify({ ...s, bitrate: 0 }));
export const outputName = () => (store.file ? store.file.split(/[\\/]/).pop().replace(/\.efai$/i, '') : '내 영상');

export function chooseBackend(encoders, { codec, backend }) {
  const ok = (b) => encoders?.find((e) => e.codec === codec && e.backend === b)?.ok;
  if (backend !== 'auto' && ok(backend)) return backend;
  return BACKENDS.find((b) => ok(b.id))?.id ?? null;
}

export const toEncoderSettings = (s, backend) => ({
  codec: s.codec, backend, rateMode: s.rateMode, quality: s.quality, bitrate: s.bitrate, speed: s.speed, audioBitrate: Number(s.audioBitrate), hwDecode: s.hwDecode,
});

let running = false;
let progressHandler = null;
export const isExporting = () => running;
window.native.on('export-progress', (m) => progressHandler?.(m));

export async function runExport({ project, settings, output, onProgress, signal }) {
  await call('export:begin'); // 이미 내보내는 중이면 여기서 멈춘다
  running = true;
  progressHandler = onProgress;
  const stop = () => call('export:cancel').catch(console.warn);
  signal?.addEventListener('abort', stop);
  const check = () => {
    if (signal?.aborted) throw Object.assign(new Error('내보내기를 취소했어요.'), { cancelled: true });
  };
  try {
    const overlay = await sendSubtitles(project);
    const images = await sendImages(project);
    check();
    return await call('export:run', { project, settings, output, overlay, images });
  } catch (e) {
    check();
    throw e;
  } finally {
    signal?.removeEventListener('abort', stop);
    progressHandler = null;
    running = false;
    await call('export:end').catch(console.warn);
  }
}

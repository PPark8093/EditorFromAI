// 불러온 미디어의 실행 중 정보: 재생 주소, 썸네일, 파형, 미리보기 파일 상태

import { addMedia } from '../shared/timeline.js';
import { store } from './store.js';
import { call, toast } from './util.js';

const entries = new Map();
export const library = new EventTarget();
const changed = (id) => library.dispatchEvent(new CustomEvent('change', { detail: id }));

export const mediaInfo = (id) => entries.get(id) ?? { status: 'missing' };

const loadImage = (url) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('사진을 열 수 없어요.'));
    img.src = url;
  });

/** 크로미움이 바로 재생할 수 있는 파일인지 실제로 열어 확인한다. */
function playable(url, kind) {
  return new Promise((resolve) => {
    const el = document.createElement(kind === 'audio' ? 'audio' : 'video');
    const done = (ok) => {
      clearTimeout(timer);
      el.onloadeddata = el.onerror = null;
      el.removeAttribute('src');
      el.load();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 8000);
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.muted = true;
    el.onloadeddata = () => done(kind === 'audio' || el.videoWidth > 0);
    el.onerror = () => done(false);
    el.src = url;
  });
}

async function buildProxy(media) {
  const entry = entries.get(media.id);
  entry.status = 'proxy';
  entry.progress = 0;
  changed(media.id);
  try {
    entry.url = await call('media:proxy', media);
    entry.usesProxy = true;
    entry.status = 'ready';
  } catch (e) {
    entry.status = 'error';
    entry.error = e.message;
    toast(`"${media.name}"의 미리보기를 만들지 못했어요. ${e.message}`, 'error');
  }
  changed(media.id);
}

export const optimize = (media) => buildProxy(media);

async function prepare(media, url) {
  const entry = { status: 'loading', url };
  entries.set(media.id, entry);
  changed(media.id);
  const quiet = (p) => p.catch((e) => console.warn(media.name, e));

  if (media.kind === 'image') {
    entry.image = await loadImage(url);
    entry.status = 'ready';
    entry.thumbs = { image: entry.image, count: 1, interval: 1, width: 54 * (entry.image.naturalWidth / entry.image.naturalHeight), height: 54 };
    changed(media.id);
    return;
  }
  if (media.kind === 'video') {
    quiet(
      call('media:thumbnails', media).then(async (t) => {
        entry.thumbs = { ...t, image: await loadImage(t.url) };
        changed(media.id);
      }),
    );
  }
  if (media.hasAudio) {
    quiet(
      call('media:peaks', media).then((p) => {
        entry.peaks = p;
        changed(media.id);
      }),
    );
  }
  if (!media.needsProxy && (await playable(url, media.kind))) {
    entry.status = 'ready';
    changed(media.id);
  } else {
    await buildProxy(media);
  }
}

/** 파일을 불러와 프로젝트에 넣고, 추가된 미디어 목록을 돌려준다. */
export async function importFiles(paths) {
  const added = [];
  for (const file of paths) {
    const existing = store.project.media.find((m) => m.path === file);
    if (existing) {
      added.push(existing);
      continue;
    }
    try {
      const { media, url } = await call('media:probe', file);
      if (media.kind === 'image') {
        // 촬영 방향(EXIF)이 반영된 크기를 쓴다.
        const img = await loadImage(url);
        media.width = img.naturalWidth;
        media.height = img.naturalHeight;
      }
      store.commit(addMedia(store.project, media));
      added.push(media);
      prepare(media, url).catch((e) => toast(e.message, 'error'));
    } catch (e) {
      const name = file.split(/[\\/]/).pop();
      toast(`"${name}" 파일을 불러오지 못했어요. 지원하지 않는 형식이거나 손상된 파일이에요.`, 'error');
      console.error(e.detail ?? e);
    }
  }
  return added;
}

/** 저장된 프로젝트를 열었을 때 원본 파일을 다시 연결한다. */
export async function attachAll(project) {
  entries.clear();
  let missing = 0;
  await Promise.all(
    project.media.map(async (m) => {
      const r = await call('media:attach', m);
      if (r) prepare(m, r.url).catch((e) => toast(e.message, 'error'));
      else {
        missing++;
        entries.set(m.id, { status: 'missing' });
        changed(m.id);
      }
    }),
  );
  if (missing) toast(`원본 파일 ${missing}개를 찾을 수 없어요. 미디어 목록에서 다시 연결해 주세요.`, 'error');
}

export async function relink(media) {
  const file = await call('dialog:relink', media.name);
  if (!file) return;
  const { media: found, url } = await call('media:probe', file);
  if (found.kind !== media.kind) throw new Error('원래 파일과 종류가 달라요.');
  if (media.kind !== 'image' && found.duration < media.duration - 0.5) {
    throw new Error('원래 파일보다 짧아서 연결할 수 없어요.');
  }
  const next = { ...media, ...found, id: media.id };
  if (media.kind === 'image') Object.assign(next, { width: media.width, height: media.height });
  store.commit({ ...store.project, media: store.project.media.map((m) => (m.id === media.id ? next : m)) });
  await prepare(next, url);
}

window.native.on('proxy-progress', ({ id, ratio }) => {
  const entry = entries.get(id);
  if (!entry) return;
  entry.progress = ratio;
  changed(id);
});

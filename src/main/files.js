// AI 도구가 쓰는 파일 찾기와 저장 위치 정하기

import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_DEPTH = 3;
const MAX_ENTRIES = 20000;
const MAX_RESULTS = 50;

/** 폴더에서 미디어 파일을 최근에 바뀐 순서로 찾는다. */
export async function findMediaFiles({ folders, query = '', extensions }) {
  const wanted = new Set(extensions.map((e) => `.${e}`));
  const needle = query.normalize('NFC').toLowerCase();
  const found = [];
  let seen = 0;
  const walk = async (dir, depth) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch((e) => {
      if (depth === 0 && folders.length === 1) throw new Error(`폴더를 열 수 없어요: ${dir} (${e.code})`);
      return [];
    });
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) await walk(file, depth + 1);
      } else if (wanted.has(path.extname(entry.name).toLowerCase()) && entry.name.normalize('NFC').toLowerCase().includes(needle)) {
        found.push(file);
      }
    }
  };
  for (const folder of new Set(folders)) await walk(folder, 0);
  const files = await Promise.all([...new Set(found)].map(async (file) => {
    const s = await stat(file).catch(() => null);
    return s && { path: file, size_mb: Number((s.size / 1e6).toFixed(1)), modified: s.mtime.toISOString(), at: s.mtimeMs };
  }));
  const sorted = files.filter(Boolean).sort((a, b) => b.at - a.at);
  return { total: sorted.length, files: sorted.slice(0, MAX_RESULTS).map(({ at, ...f }) => f) };
}

/** 확장자를 맞추고, 같은 이름이 있으면 번호를 붙여 덮어쓰지 않게 한다. */
export function freePath(given, extension) {
  if (!path.isAbsolute(given)) throw new Error('전체 경로로 적어 주세요.');
  const base = given.toLowerCase().endsWith(`.${extension}`) ? given.slice(0, -extension.length - 1) : given;
  if (!existsSync(path.dirname(base))) throw new Error(`폴더가 없어요: ${path.dirname(base)}`);
  let file = `${base}.${extension}`;
  for (let n = 2; existsSync(file); n++) file = `${base} (${n}).${extension}`;
  return file;
}

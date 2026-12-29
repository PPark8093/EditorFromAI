// 프로젝트 파일 저장. 화면의 저장 버튼과 AI 도구가 함께 쓴다.

import { store } from './store.js';
import { call } from './util.js';

export const projectName = () => (store.file ? store.file.split(/[\\/]/).pop().replace(/\.efai$/i, '') : '새 프로젝트');

/** file이 없으면 저장할 위치를 사용자에게 묻는다. 취소하면 null을 돌려준다. */
export async function saveProject({ file = null, front = false } = {}) {
  const { project } = store;
  const saved = await call('project:save', project, file, { name: projectName(), near: store.file, front });
  if (!saved) return null;
  store.markSaved(project, saved);
  await call('project:autosave', store.dirty ? { project: store.project, file: saved } : null);
  return saved;
}

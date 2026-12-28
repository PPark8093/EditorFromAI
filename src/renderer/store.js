// 편집 상태와 실행 취소. 프로젝트는 항상 새 객체로 바뀌므로 이전 상태를 그대로 쌓아 둔다.

import { createProject, totalDuration } from '../shared/timeline.js';

const HISTORY_LIMIT = 200;

class Store extends EventTarget {
  project = createProject();
  selection = { type: null, ids: [] };
  time = 0;
  file = null;
  #undo = [];
  #redo = [];
  #group = null;
  #saved = this.project;

  get dirty() {
    return this.project !== this.#saved;
  }
  get canUndo() {
    return this.#undo.length > 0;
  }
  get canRedo() {
    return this.#redo.length > 0;
  }

  #emit(type) {
    this.dispatchEvent(new Event(type));
  }

  on(types, fn) {
    for (const t of types.split(' ')) this.addEventListener(t, fn);
  }

  /** group이 같은 연속 변경(슬라이더 드래그 등)은 한 번에 취소된다. */
  commit(project, { group = null, select } = {}) {
    if (project && project !== this.project) {
      if (!group || group !== this.#group) {
        this.#undo.push(this.project);
        if (this.#undo.length > HISTORY_LIMIT) this.#undo.shift();
      }
      this.#group = group;
      this.#redo = [];
      this.project = project;
      this.#pruneSelection();
      this.#emit('project');
    }
    if (select) this.select(select.type, select.ids);
  }

  endGroup() {
    this.#group = null;
  }

  /** 저장이 필요한 편집이 아닌 변경(미디어 정보 갱신 등) */
  replaceQuietly(project) {
    const clean = !this.dirty;
    this.project = project;
    if (clean) this.#saved = project;
    this.#emit('project');
  }

  #travel(from, to) {
    if (!from.length) return;
    to.push(this.project);
    this.project = from.pop();
    this.#group = null;
    this.#pruneSelection();
    this.#emit('project');
  }
  undo() {
    this.#travel(this.#undo, this.#redo);
  }
  redo() {
    this.#travel(this.#redo, this.#undo);
  }

  load(project, file = null, { dirty = false } = {}) {
    this.project = project;
    this.file = file;
    this.#undo = [];
    this.#redo = [];
    this.#group = null;
    this.#saved = dirty ? null : project;
    this.time = 0;
    this.selection = { type: null, ids: [] };
    this.#emit('load');
    this.#emit('project');
    this.#emit('selection');
  }

  markSaved(project, file) {
    this.#saved = project;
    this.file = file;
    this.#emit('saved');
  }

  select(type, ids = []) {
    this.selection = ids.length ? { type, ids } : { type: null, ids: [] };
    this.#group = null;
    this.#emit('selection');
  }

  isSelected(id) {
    return this.selection.ids.includes(id);
  }

  #pruneSelection() {
    const p = this.project;
    const alive = new Set([...p.clips, ...p.subtitles, ...p.audios].map((x) => x.id));
    const ids = this.selection.ids.filter((id) => alive.has(id));
    if (ids.length !== this.selection.ids.length) this.select(this.selection.type, ids);
  }

  setTime(time) {
    this.time = Math.min(Math.max(0, time), totalDuration(this.project));
    this.#emit('time');
  }
}

export const store = new Store();

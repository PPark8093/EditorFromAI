import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from '../src/shared/timeline.js';

const video = (id = 'm', duration = 10, extra = {}) => ({
  id, kind: 'video', path: `/${id}.mp4`, name: id, duration, width: 1920, height: 1080,
  codedWidth: 1920, codedHeight: 1080, fps: 30, hasAudio: true, ...extra,
});

function projectWith(...durations) {
  let p = T.createProject();
  durations.forEach((d, i) => {
    const m = video(`m${i}`, d);
    p = T.addMedia(p, m);
    p = T.insertClip(p, T.createClip(m));
  });
  return p;
}

test('클립은 빈틈 없이 이어진다', () => {
  const p = projectWith(10, 5);
  assert.deepEqual(T.layout(p).map((i) => [i.startF, i.endF]), [[0, 300], [300, 450]]);
  assert.equal(T.totalDuration(p), 15);
});

test('자르기와 삭제로 가운데를 덜어낼 수 있다', () => {
  let p = projectWith(10);
  p = T.splitClipAt(p, 3).project;
  const second = T.splitClipAt(p, 7);
  p = T.deleteItems(second.project, [second.project.clips[1].id]);
  assert.equal(p.clips.length, 2);
  assert.equal(T.totalDuration(p), 6);
  assert.equal(p.clips[1].in, 7);
});

test('경계에서는 자르지 않는다', () => {
  assert.equal(T.splitClipAt(projectWith(10), 0), null);
  assert.equal(T.splitClipAt(projectWith(10), 10), null);
});

test('컷편집을 하면 자막이 장면을 따라간다', () => {
  let p = projectWith(10, 10);
  p.subtitles = [T.createSubtitle(1, 2, 'a'), T.createSubtitle(4, 5, 'b'), T.createSubtitle(12, 13, 'c')];
  const cut = T.splitClipAt(T.splitClipAt(p, 3).project, 6).project;
  assert.equal(cut.subtitles, p.subtitles);
  const after = T.deleteItems(cut, [cut.clips[1].id]);
  assert.deepEqual(after.subtitles.map((s) => [s.text, s.start, s.end]), [['a', 1, 2], ['c', 9, 10]]);
  const off = T.deleteItems({ ...cut, linkSubtitles: false }, [cut.clips[1].id]);
  assert.equal(off.subtitles.length, 3);
});

test('속도와 순서를 바꿔도 자막이 따라간다', () => {
  const p = projectWith(10, 4);
  p.subtitles = [T.createSubtitle(4, 6, 'a')];
  const fast = T.updateClip(p, p.clips[0].id, { speed: 2 });
  assert.deepEqual([fast.subtitles[0].start, fast.subtitles[0].end], [2, 3]);
  const moved = T.moveClip(p, p.clips[0].id, 2);
  assert.equal(moved.subtitles[0].start, 8);
});

test('전환은 앞뒤 클립을 겹치고 절반을 넘지 않는다', () => {
  let p = projectWith(10, 2);
  p = T.updateClip(p, p.clips[1].id, { transition: { type: 'fade', duration: 5 } });
  const [a, b] = T.layout(p);
  assert.equal(b.overlapF, 30);
  assert.equal(b.startF, 270);
  assert.equal(a.nextOverlapF, 30);
  assert.equal(T.clipsAt(p, 9.5).length, 2);
});

test('다듬기는 원본 범위를 넘지 않는다', () => {
  let p = projectWith(10);
  const { id } = p.clips[0];
  p = T.trimClip(p, id, 'left', 2);
  p = T.trimClip(p, id, 'right', 99);
  assert.deepEqual([p.clips[0].in, p.clips[0].out], [2, 10]);
  p = T.trimClip(p, id, 'left', -99);
  assert.equal(p.clips[0].in, 0);
});

test('첫 영상에 맞춰 세로 4K 화면이 된다', () => {
  const m = video('v', 5, { width: 2160, height: 3840, fps: 59.94 });
  let p = T.addMedia(T.createProject(), m);
  p = T.insertClip(p, T.createClip(m));
  assert.deepEqual([p.width, p.height, p.fps, p.aspect], [2160, 3840, 59.94, '9:16']);
});

test('음량 곡선: 페이드와 영상보다 긴 음악', () => {
  const m = video('a', 60);
  const a = { ...T.createAudio(m, 0), volume: 2, fadeIn: 2, fadeOut: 2 };
  assert.equal(T.audioGain(a, 1, 10), 1);
  assert.equal(T.audioGain(a, 5, 10), 2);
  assert.equal(T.audioGain(a, 9, 10), 1);
  assert.equal(T.audioGain(a, 11, 10), 0);
});

test('저장한 프로젝트를 다시 읽을 수 있다', () => {
  const p = projectWith(3);
  assert.deepEqual(T.normalizeProject(JSON.parse(JSON.stringify(p))), p);
  assert.throws(() => T.normalizeProject({}));
  assert.throws(() => T.normalizeProject({ ...p, version: 99 }));
});

test('겹치는 항목은 다른 줄에 놓인다', () => {
  const { lanes, count } = T.assignLanes([
    { id: 'a', start: 0, end: 5 }, { id: 'b', start: 3, end: 6 }, { id: 'c', start: 5, end: 7 },
  ]);
  assert.deepEqual([lanes.get('a'), lanes.get('b'), lanes.get('c'), count], [0, 1, 0, 2]);
});

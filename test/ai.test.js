import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findMediaFiles, freePath } from '../src/main/files.js';
import { parseWords } from '../src/main/speech.js';
import {
  cleanRanges, cutRanges, describeProject, findById, findSilence, speechSpans, wordsOnTimeline, wordsToCues,
} from '../src/shared/aiEdits.js';
import * as T from '../src/shared/timeline.js';

const video = (id, duration, extra) => ({ id: `${id}-0000-0000`, name: `${id}.mp4`, path: `/${id}.mp4`, kind: 'video', duration, width: 1920, height: 1080, fps: 30, hasAudio: true, ...extra });
function build(...medias) {
  let p = T.createProject();
  for (const m of medias) p = T.insertClip(T.addMedia(p, m), T.createClip(m));
  return p;
}
const near = (a, b, tol = 0.04) => assert.ok(Math.abs(a - b) <= tol, `${a} ≉ ${b}`);
const times = (p) => T.layout(p).map((it) => [it.clip.in, it.clip.out].map((v) => Math.round(v * 100) / 100));

test('겹치는 구간을 합치고 범위를 벗어난 값을 자른다', () => {
  assert.deepEqual(cleanRanges([{ start: 5, end: 7 }, { start: -1, end: 2 }, { start: 6, end: 99 }, { start: 3, end: 3 }], 10, 30), [
    { start: 0, end: 2 }, { start: 5, end: 10 },
  ]);
});

test('여러 구간을 원래 시간 기준으로 한 번에 자른다', () => {
  const p = build(video('aaaa', 10), video('bbbb', 10));
  const { project } = cutRanges(p, [{ start: 2, end: 3 }, { start: 8, end: 12 }]);
  assert.deepEqual(times(project), [[0, 2], [3, 8], [2, 10]]);
  near(T.totalDuration(project), 15);
  assert.equal(cutRanges(p, [{ start: 50, end: 60 }]).project, p);
});

test('배속이 있어도 타임라인 시간으로 자른다', () => {
  let p = build(video('aaaa', 10));
  p = T.updateClip(p, p.clips[0].id, { speed: 2 });
  const { project } = cutRanges(p, [{ start: 1, end: 2 }]);
  assert.deepEqual(times(project), [[0, 2], [4, 10]]);
});

test('자막은 남은 장면에 걸친 만큼 남는다', () => {
  const p = {
    ...build(video('aaaa', 20)),
    subtitles: [
      T.createSubtitle(1, 2, '앞'), T.createSubtitle(4, 7, '걸침'), T.createSubtitle(5.5, 6.5, '사라짐'),
      T.createSubtitle(9, 11, '뒤'), T.createSubtitle(3, 9, '감쌈'), T.createSubtitle(21, 22, '끝 뒤'),
    ],
  };
  const { project } = cutRanges(p, [{ start: 5, end: 8 }]);
  const by = Object.fromEntries(project.subtitles.map((s) => [s.text, [s.start, s.end]]));
  assert.equal(by['사라짐'], undefined);
  for (const [text, start, end] of [['앞', 1, 2], ['걸침', 4, 5], ['뒤', 6, 8], ['감쌈', 3, 6], ['끝 뒤', 18, 19]]) {
    near(by[text][0], start);
    near(by[text][1], end);
  }
  const free = cutRanges({ ...p, linkSubtitles: false }, [{ start: 5, end: 8 }]).project;
  assert.deepEqual(free.subtitles, p.subtitles);
  assert.equal(free.linkSubtitles, false);
});

test('전부 잘라도 오류가 나지 않는다', () => {
  const p = { ...build(video('aaaa', 5)), subtitles: [T.createSubtitle(1, 2, '가')] };
  const { project } = cutRanges(p, [{ start: 0, end: 5 }]);
  assert.equal(project.clips.length, 0);
  assert.equal(project.subtitles.length, 0);
});

/** 1초에 50칸짜리 파형을 만든다. */
const wave = (...parts) => Uint8Array.from(parts.flatMap(([seconds, level]) => Array(Math.round(seconds * 50)).fill(level)));

test('말 사이의 조용한 구간을 찾는다', () => {
  const p = build(video('aaaa', 10));
  const peaks = wave([2, 160], [1, 3], [0.04, 90], [1, 3], [0.3, 160], [0.4, 3], [3.26, 170], [2, 2]);
  const { ranges } = findSilence(p, () => peaks);
  assert.equal(ranges.length, 2);
  near(ranges[0].start, 2.15);
  near(ranges[0].end, 3.89);
  near(ranges[1].start, 8.15);
  near(ranges[1].end, 10);
});

test('두 배속이면 무음 길이도 절반으로 본다', () => {
  let p = build(video('aaaa', 10));
  p = T.updateClip(p, p.clips[0].id, { speed: 2 });
  const { ranges } = findSilence(p, () => wave([4, 160], [2, 3], [4, 160]), { padding: 0 });
  assert.equal(ranges.length, 1);
  near(ranges[0].start, 2);
  near(ranges[0].end, 3);
});

test('소리가 고르거나 없으면 자르지 않고 이유를 알린다', () => {
  assert.match(findSilence(build(video('aaaa', 5)), () => wave([5, 120])).reason, /비슷/);
  assert.match(findSilence(build(video('aaaa', 5, { hasAudio: false })), () => null).reason, /없어요/);
  const quiet = findSilence(build(video('aaaa', 5)), () => wave([5, 2]), { thresholdDb: -20 });
  assert.equal(quiet.ranges.length, 0);
});

test('낱말을 타임라인으로 옮기고 잘린 부분은 뺀다', () => {
  const p = cutRanges(build(video('aaaa', 10)), [{ start: 2, end: 4 }]).project;
  const words = [{ start: 1, end: 1.5, text: ' 안녕' }, { start: 2.5, end: 3, text: ' 음' }, { start: 4.2, end: 4.6, text: ' 여러분' }];
  const moved = wordsOnTimeline(p, () => words);
  assert.deepEqual(moved.map((w) => w.text), [' 안녕', ' 여러분']);
  near(moved[1].start, 2.2);
  assert.deepEqual(speechSpans(p), [{ mediaId: 'aaaa-0000-0000', from: 0, to: 10 }]);
});

test('자막은 길이, 문장 끝, 쉬는 곳에서 나뉘고 겹치지 않는다', () => {
  const say = (list) => list.map(([start, text]) => ({ start, end: start + 0.3, text }));
  const cues = wordsToCues(say([[0, ' 오늘은'], [0.35, ' 날씨가'], [0.7, ' 좋네요.'], [1.05, ' 그래서'], [1.4, ' 산책을'], [1.75, ' 나왔어요'], [4, ' 여기는'], [4.35, ' 한강이에요']]), { maxChars: 10 });
  assert.deepEqual(cues.map((c) => c.text), ['오늘은 날씨가', '좋네요.', '그래서 산책을', '나왔어요', '여기는 한강이에요']);
  cues.forEach((c, i) => assert.ok(c.end > c.start && (i === 0 || cues[i - 1].end <= c.start + 1e-9)));
  assert.equal(cues[0].end, cues[1].start);
});

test('음성 인식 결과에서 소리 표시는 뺀다', () => {
  const json = { transcription: [{ offsets: { from: 0, to: 500 }, text: ' [음악]' }, { offsets: { from: 500, to: 900 }, text: ' 안녕' }, { offsets: { from: 900, to: 900 }, text: '' }] };
  assert.deepEqual(parseWords(json, 30), [{ start: 30.5, end: 30.9, text: ' 안녕' }]);
});

test('요약은 기본값을 빼고 줄인 id로 다시 찾을 수 있다', () => {
  let p = build(video('aaaaaaaa', 10));
  p = T.updateClip(p, p.clips[0].id, { volume: 1.5, effects: { ...p.clips[0].effects, grayscale: true } });
  const d = JSON.parse(JSON.stringify(describeProject(p)));
  assert.deepEqual(d.clips[0].effects, { grayscale: true });
  assert.equal(d.clips[0].volume, 150);
  assert.equal('frame' in d.clips[0], false);
  assert.equal(findById(p.clips, d.clips[0].id), p.clips[0]);
  assert.throws(() => findById(p.clips, 'zzzzzzzz', '클립'), /클립을\(를\) 찾을 수 없어요/);
  assert.throws(() => findById(p.clips, ''));
});

test('파일을 찾고, 저장할 때 있는 파일을 덮어쓰지 않는다', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'efai-files-'));
  try {
    await mkdir(path.join(dir, '여행'));
    await writeFile(path.join(dir, '여행', '제주도.mp4'), 'x');
    await writeFile(path.join(dir, '메모.txt'), 'x');
    const all = await findMediaFiles({ folders: [dir], extensions: ['mp4'] });
    assert.deepEqual(all.files.map((f) => path.basename(f.path)), ['제주도.mp4']);
    assert.equal((await findMediaFiles({ folders: [dir], query: '제주'.normalize('NFD'), extensions: ['mp4'] })).total, 1);
    assert.equal((await findMediaFiles({ folders: [dir], query: '부산', extensions: ['mp4'] })).total, 0);
    await assert.rejects(findMediaFiles({ folders: [path.join(dir, '없음')], extensions: ['mp4'] }), /열 수 없어요/);
    const wanted = path.join(dir, '여행', '제주도.mp4');
    assert.equal(freePath(wanted, 'mp4'), path.join(dir, '여행', '제주도 (2).mp4'));
    assert.equal(freePath(path.join(dir, '결과'), 'mp4'), path.join(dir, '결과.mp4'));
    assert.throws(() => freePath('결과.mp4', 'mp4'));
    assert.throws(() => freePath(path.join(dir, '없음', 'a.mp4'), 'mp4'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

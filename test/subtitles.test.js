import assert from 'node:assert/strict';
import test from 'node:test';
import { formatSrt, parseSrt, subtitleStates } from '../src/shared/subtitles.js';

test('SRT를 읽고 쓴다', () => {
  const src = '\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>안녕하세요</i>\r\n둘째 줄\r\n\r\n2\r\n00:01:03,250 --> 00:01:04,000\r\n2024\r\n';
  const cues = parseSrt(src);
  assert.deepEqual(cues, [
    { start: 1, end: 2.5, text: '안녕하세요\n둘째 줄' },
    { start: 63.25, end: 64, text: '2024' },
  ]);
  assert.deepEqual(parseSrt(formatSrt(cues)), cues);
});

test('빈 줄 없이 붙은 SRT와 WebVTT 시간 형식', () => {
  const cues = parseSrt('1\n00:00:01.0 --> 00:00:02.0\na\n2\n00:03.000 --> 00:04.000\nb');
  assert.deepEqual(cues.map((c) => [c.start, c.text]), [[1, 'a'], [3, 'b']]);
});

test('자막 조합이 바뀌는 곳마다 구간을 나눈다', () => {
  const subs = [
    { id: 'a', start: 1, end: 3 }, { id: 'b', start: 2, end: 4 }, { id: 'c', start: 9, end: 20 },
  ];
  assert.deepEqual(subtitleStates(subs, 10, 100), [
    { startF: 0, endF: 10, ids: [] },
    { startF: 10, endF: 20, ids: ['a'] },
    { startF: 20, endF: 30, ids: ['a', 'b'] },
    { startF: 30, endF: 40, ids: ['b'] },
    { startF: 40, endF: 90, ids: [] },
    { startF: 90, endF: 100, ids: ['c'] },
  ]);
});

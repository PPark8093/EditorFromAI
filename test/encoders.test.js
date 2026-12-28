import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKENDS, CODECS, QUALITIES, SPEEDS, videoEncoderArgs } from '../src/shared/encoders.js';

test('모든 조합에 빈 값 없는 옵션이 나온다', () => {
  for (const b of BACKENDS) for (const c of CODECS) for (const q of QUALITIES) for (const s of SPEEDS) {
    for (const rateMode of ['quality', 'bitrate']) {
      const args = videoEncoderArgs({ codec: c.id, backend: b.id, rateMode, quality: q.id, bitrate: 8, speed: s.id }, 30);
      assert.ok(args.every((a) => typeof a === 'string' && a && !/undefined|NaN/.test(a)), args.join(' '));
    }
  }
});

test('GPU 인코더 옵션', () => {
  const base = { rateMode: 'quality', quality: 'high', bitrate: 8, speed: 'balanced' };
  assert.match(videoEncoderArgs({ ...base, codec: 'hevc', backend: 'nvenc' }, 30).join(' '), /hevc_nvenc -preset p5 .*-cq 23 -b:v 0/);
  assert.match(videoEncoderArgs({ ...base, codec: 'av1', backend: 'qsv' }, 30).join(' '), /av1_qsv -preset medium -global_quality 24/);
  assert.match(videoEncoderArgs({ ...base, rateMode: 'bitrate', codec: 'h264', backend: 'nvenc' }, 30).join(' '), /-b:v 8000k/);
});

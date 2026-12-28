// 뽑아 둔 PCM 조각들을 음량 곡선에 맞춰 섞는다. 1초씩 처리해 긴 영상도 메모리를 적게 쓴다.

import { open } from 'node:fs/promises';

export const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const GAIN_STEP = 240; // 5ms마다 음량을 계산하고 사이는 직선으로 잇는다

/**
 * @param {{file:string,startSample:number,samples:number,gain:(time:number)=>number}[]} sources
 */
export async function mixToFile(sources, totalSamples, output, { signal } = {}) {
  const out = await open(output, 'w');
  const opened = new Map();
  try {
    for (let pos = 0; pos < totalSamples; pos += SAMPLE_RATE) {
      signal?.throwIfAborted();
      const count = Math.min(SAMPLE_RATE, totalSamples - pos);
      const mix = new Float32Array(count * CHANNELS);
      for (const src of sources) {
        const from = Math.max(pos, src.startSample);
        const to = Math.min(pos + count, src.startSample + src.samples);
        if (src.startSample + src.samples <= pos && opened.has(src)) {
          await opened.get(src).close();
          opened.delete(src);
        }
        if (to <= from) continue;
        if (!opened.has(src)) opened.set(src, await open(src.file, 'r'));
        await addSource(mix, opened.get(src), src, from, to, pos);
      }
      await writeAll(out, Buffer.from(mix.buffer));
    }
  } finally {
    await out.close();
    for (const h of opened.values()) await h.close();
  }
}

async function addSource(mix, handle, src, from, to, pos) {
  const n = to - from;
  const buf = Buffer.alloc(n * CHANNELS * 2);
  const { bytesRead } = await handle.read(buf, 0, buf.length, (from - src.startSample) * CHANNELS * 2);
  const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(bytesRead / 2));
  for (let i = 0; i < n; i += GAIN_STEP) {
    const end = Math.min(n, i + GAIN_STEP);
    const g0 = src.gain((from + i) / SAMPLE_RATE);
    const g1 = src.gain((from + end) / SAMPLE_RATE);
    if (g0 === 0 && g1 === 0) continue;
    for (let k = i; k < end; k++) {
      const g = (g0 + ((g1 - g0) * (k - i)) / (end - i)) / 32768;
      const s = k * CHANNELS;
      if (s + 1 >= pcm.length) return;
      const d = (from - pos + k) * CHANNELS;
      mix[d] += pcm[s] * g;
      mix[d + 1] += pcm[s + 1] * g;
    }
  }
}

async function writeAll(handle, buf) {
  let off = 0;
  while (off < buf.length) off += (await handle.write(buf, off)).bytesWritten;
}

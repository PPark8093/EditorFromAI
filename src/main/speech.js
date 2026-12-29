// 음성 인식: whisper.cpp로 PC 안에서 처리한다. 모델은 처음 쓸 때 한 번 내려받는다.

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { ToolError, ffmpegPath, run } from './ffmpeg.js';

export const MODEL = {
  file: 'ggml-large-v3-turbo-q5_0.bin',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
  sha1: 'e050f7970618a659205450ad97eb95a18d69c9ee',
};
const VAD = 'ggml-silero-v6.2.0.bin';
const GRID = 30; // 구간을 조금 다듬어도 저장해 둔 결과를 다시 쓸 수 있게 30초 단위로 넓힌다

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const exe = process.platform === 'win32' ? '.exe' : '';
const whisperDir = [
  process.resourcesPath && path.join(process.resourcesPath, 'whisper'),
  path.join(root, 'vendor', `whisper-${process.platform}`),
].find((d) => d && existsSync(path.join(d, `whisper-cli${exe}`)));

const tool = (name) => path.join(whisperDir, name + exe);

/** 모델을 내려받아 확인한 뒤에만 제 이름으로 둔다. */
async function ensureModel(dir, { signal, onProgress, fetcher }) {
  const target = path.join(dir, MODEL.file);
  if (existsSync(target)) return;
  const temp = `${target}.part`;
  const hash = createHash('sha1');
  try {
    const res = await fetcher(MODEL.url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 574e6;
    let done = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk);
        done += chunk.length;
        onProgress({ stage: 'model', ratio: Math.min(1, done / total) });
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(temp), { signal });
    if (hash.digest('hex') !== MODEL.sha1) throw new Error('내려받은 파일이 손상됐어요');
    await rename(temp, target);
  } catch (e) {
    await rm(temp, { force: true });
    if (signal?.aborted) throw signal.reason;
    if (e.code === 'ENOSPC') throw e;
    throw new ToolError(`음성 인식 모델을 내려받지 못했어요. 인터넷 연결을 확인해 주세요. (${e.cause?.message ?? e.message})`, String(e.stack));
  }
}

const RATE = 16000;
const LONG_GAP = 1.5; // 이만큼 쉬면 따로 인식해야 앞뒤 말이 섞이거나 시간이 밀리지 않는다
const MAX_CHUNK = 28; // whisper는 30초씩 듣는다
const PAD = 0.2;
const BATCH = 200; // 윈도우의 명령줄 길이 제한을 넘지 않게 나눠 실행한다

export const parseSegments = (text) =>
  [...text.matchAll(/start = ([\d.]+), end = ([\d.]+)/g)].map((m) => ({ start: Number(m[1]) / 100, end: Number(m[2]) / 100 }));

/** 말이 있는 구간들을 한 번에 인식할 덩어리로 묶는다. */
export function packChunks(segments) {
  const chunks = [];
  for (const s of segments) {
    const last = chunks[chunks.length - 1];
    if (last && s.start - last.end < LONG_GAP && s.end - last.start <= MAX_CHUNK) {
      last.segments.push(s);
      last.end = s.end;
    } else chunks.push({ start: s.start, end: s.end, segments: [s] });
  }
  return chunks;
}

/**
 * whisper 결과에서 낱말 시간을 정한다. whisper가 주는 시간은 쉬는 곳까지 늘어나 있으므로,
 * 낱말이 나온 순간(t_dtw)을 시작으로 보고 실제로 말이 있는 구간 안에 맞춘다.
 */
export function alignWords(json, { offset, segments }) {
  const raw = (json.transcription ?? [])
    .map((s) => {
      const dtw = s.tokens?.find((t) => t.t_dtw >= 0)?.t_dtw;
      return { text: s.text, at: offset + (dtw === undefined ? s.offsets.from / 1000 : dtw / 100) };
    })
    .filter((w) => w.text.trim() && !/^\s*[[(（♪].*[\])）♪]\s*$/.test(w.text));
  let index = 0;
  const placed = raw.map((w) => {
    const distance = (s) => Math.max(s.start - w.at, w.at - s.end, 0);
    for (let i = index + 1; i < segments.length; i++) if (distance(segments[i]) < distance(segments[index])) index = i;
    const s = segments[index];
    return { text: w.text, start: Math.min(Math.max(w.at, s.start), s.end - 0.05), limit: s.end };
  });
  return placed.map((w, i) => {
    const start = Math.max(w.start, placed[i - 1]?.start ?? 0);
    const next = placed[i + 1]?.start ?? Infinity;
    return { start, end: Math.max(start + 0.05, Math.min(next, w.limit)), text: w.text };
  });
}

/** 음성 파일의 일부를 WAV로 잘라 쓴다. 너무 짧으면 뒤를 조용하게 채운다. */
async function writeChunk(pcm, chunk, file) {
  const from = Math.max(0, Math.round((chunk.start - PAD) * RATE));
  const count = Math.round((chunk.end + PAD) * RATE) - from;
  const data = Buffer.alloc(Math.max(count, Math.round(RATE * 1.2)) * 2);
  await pcm.read(data, 0, count * 2, from * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  await writeFile(file, Buffer.concat([head, data]));
  return from / RATE;
}

async function recognize(chunks, { rel, language, modelDir, signal, onProgress }) {
  const threads = Math.max(2, Math.min(8, Math.floor(os.availableParallelism() * 0.75)));
  const length = (list) => list.reduce((n, c) => n + c.end - c.start, 0);
  const total = length(chunks);
  let done = 0;
  onProgress({ stage: 'speech', ratio: 0 });
  for (let from = 0; from < chunks.length; from += BATCH) {
    const batch = chunks.slice(from, from + BATCH);
    let line = '';
    let current = 0;
    await run(tool('whisper-cli'), [
      '-m', MODEL.file, '-l', language, '-t', String(threads), '-ml', '1', '-sow', '-sns', '-dtw', 'large.v3.turbo', '-nfa', '-ojf', '-pp',
      ...batch.flatMap((_, i) => ['-f', `${rel}/${from + i}.wav`, '-of', `${rel}/${from + i}`]),
    ], {
      signal,
      cwd: modelDir,
      onData: () => {},
      onError: (c) => {
        const lines = (line + c).split('\n');
        line = lines.pop();
        for (const l of lines) {
          const m = /progress\s*=\s*(\d+)%/.exec(l);
          const part = batch[current] ? batch[current].end - batch[current].start : 0;
          if (/saving output to/.test(l)) {
            done += part;
            current++;
          }
          if (m) onProgress({ stage: 'speech', ratio: Math.min(1, (done + (part * Number(m[1])) / 100) / total) });
        }
      },
    });
  }
}

/**
 * 원본의 from~to 구간에서 말을 낱말 단위로 옮긴다. 시간은 원본 기준이다.
 * @returns {Promise<{start:number,end:number,text:string}[]>}
 */
export async function transcribe(media, { from, to, language }, { modelDir, cacheDir, signal, onProgress = () => {}, fetcher = fetch }) {
  if (!whisperDir) throw new ToolError('음성 인식 프로그램을 찾을 수 없어요. 편집기를 다시 설치해 주세요.', '');
  const a = Math.max(0, Math.floor(from / GRID) * GRID);
  const b = Math.min(media.duration, Math.ceil(to / GRID) * GRID);
  const s = await stat(media.path);
  const key = createHash('sha1').update(['words2', media.path, s.size, s.mtimeMs, a, b, language, MODEL.file].join('|')).digest('hex');
  const cacheFile = path.join(cacheDir, `${key}.json`);
  const cached = await readFile(cacheFile, 'utf8').then(JSON.parse).catch(() => null);
  if (cached) return cached;

  await mkdir(modelDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await copyFile(path.join(whisperDir, VAD), path.join(modelDir, VAD));

  // whisper에는 한글 경로를 넘기지 않도록 모델 폴더 안의 상대 경로만 쓴다.
  const job = await mkdtemp(path.join(modelDir, 'job-'));
  const rel = path.basename(job);
  try {
    onProgress({ stage: 'speech', ratio: 0 });
    await run(ffmpegPath, [
      '-hide_banner', '-nostdin', '-v', 'error', '-ss', String(a), '-t', String(b - a), '-i', media.path,
      '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(RATE), '-c:a', 'pcm_s16le', path.join(job, 'all.wav'),
      '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', path.join(job, 'all.pcm'),
    ], { signal });
    const { stdout } = await run(tool('whisper-vad-speech-segments'), [
      '-vm', VAD, '-f', `${rel}/all.wav`, '-vsd', '300', '-vp', '50', '-np',
    ], { signal, cwd: modelDir });
    const chunks = packChunks(parseSegments(stdout.toString()));
    const words = [];
    if (chunks.length) {
      await ensureModel(modelDir, { signal, onProgress, fetcher });
      const pcm = await open(path.join(job, 'all.pcm'));
      try {
        for (const [i, c] of chunks.entries()) c.offset = await writeChunk(pcm, c, path.join(job, `${i}.wav`));
      } finally {
        await pcm.close();
      }
      await recognize(chunks, { rel, language, modelDir, signal, onProgress });
      for (const [i, c] of chunks.entries()) {
        const json = JSON.parse(await readFile(path.join(job, `${i}.json`), 'utf8'));
        for (const w of alignWords(json, c)) words.push({ start: a + w.start, end: a + w.end, text: w.text });
      }
    }
    await writeFile(cacheFile, JSON.stringify(words));
    return words;
  } finally {
    await rm(job, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// 음성 인식: whisper.cpp로 PC 안에서 처리한다. 모델은 처음 쓸 때 한 번 내려받는다.

import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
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

export function parseWords(json, offset) {
  return (json.transcription ?? [])
    .map((s) => ({ start: offset + s.offsets.from / 1000, end: offset + s.offsets.to / 1000, text: s.text }))
    .filter((w) => w.text.trim() && !/^\s*[[(（♪].*[\])）♪]\s*$/.test(w.text));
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
  const key = createHash('sha1').update(['words1', media.path, s.size, s.mtimeMs, a, b, language, MODEL.file].join('|')).digest('hex');
  const cacheFile = path.join(cacheDir, `${key}.json`);
  const cached = await readFile(cacheFile, 'utf8').then(JSON.parse).catch(() => null);
  if (cached) return cached;

  await mkdir(modelDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await ensureModel(modelDir, { signal, onProgress, fetcher });
  await copyFile(path.join(whisperDir, VAD), path.join(modelDir, VAD));

  // whisper에는 한글 경로를 넘기지 않도록 모델 폴더 안의 상대 경로만 쓴다.
  const job = await mkdtemp(path.join(modelDir, 'job-'));
  const rel = path.basename(job);
  try {
    onProgress({ stage: 'speech', ratio: 0 });
    await run(ffmpegPath, [
      '-hide_banner', '-nostdin', '-v', 'error', '-ss', String(a), '-t', String(b - a), '-i', media.path,
      '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', path.join(job, 'audio.wav'),
    ], { signal });
    const threads = Math.max(2, Math.min(8, Math.floor(os.availableParallelism() * 0.75)));
    await run(path.join(whisperDir, `whisper-cli${exe}`), [
      '-m', MODEL.file, '-f', `${rel}/audio.wav`, '-l', language, '-t', String(threads),
      '-ml', '1', '-sow', '-sns', '--vad', '-vm', VAD, '-vp', '100', '-oj', '-of', `${rel}/out`, '-pp',
    ], {
      signal,
      cwd: modelDir,
      onData: () => {},
      onError: (c) => {
        const m = [...String(c).matchAll(/progress\s*=\s*(\d+)%/g)].pop();
        if (m) onProgress({ stage: 'speech', ratio: Number(m[1]) / 100 });
      },
    });
    const words = parseWords(JSON.parse(await readFile(path.join(job, 'out.json'), 'utf8')), a);
    await writeFile(cacheFile, JSON.stringify(words));
    return words;
  } finally {
    await rm(job, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// 음성 인식: whisper.cpp로 PC 안에서 처리한다. 모델은 처음 쓸 때 한 번 내려받는다.
// 그래픽카드(Vulkan)로 먼저 해 보고, 없거나 제대로 못 하면 CPU로 한다.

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
  dtw: 'large.v3.turbo',
};
const VAD = 'ggml-silero-v6.2.0.bin';
const GRID = 30; // 구간을 조금 다듬어도 저장해 둔 결과를 다시 쓸 수 있게 30초 단위로 넓힌다

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const exe = process.platform === 'win32' ? '.exe' : '';
const locate = (name, given) => [
  given,
  process.resourcesPath && path.join(process.resourcesPath, name),
  path.join(root, 'vendor', `${name}-${process.platform}`),
].find((d) => d && existsSync(path.join(d, `whisper-cli${exe}`)));
const whisperDir = locate('whisper', process.env.EDITOR_WHISPER_DIR);
// 그래픽 드라이버에 문제가 있으면 프로그램이 켜지다 죽을 수도 있어서, GPU용은 폴더를 나눠 CPU용에 영향이 없게 한다.
const gpuDir = locate('whisper-gpu', process.env.EDITOR_WHISPER_GPU_DIR);

const tool = (name, dir = whisperDir) => path.join(dir, name + exe);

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

const CPU = { name: 'CPU' };
export const LIMITS = { stall: 120000 }; // GPU가 이만큼 아무 소식이 없으면 멈춘 것으로 본다. 처음에는 셰이더를 준비하느라 오래 걸릴 수 있다
const RETRY = 10 * 60000;
const passed = new Set();
const failed = new Map();

/** whisper가 켜질 때 알려 주는 그래픽카드 목록. 외장 그래픽카드를 내장보다 앞에 둔다. */
export const parseDevices = (text) =>
  [...text.matchAll(/^ggml_vulkan: (\d+) = (.+) \((?:[^()]|\([^()]*\))*\) \| uma: (\d)/gm)]
    .map((m) => ({ name: m[2], index: Number(m[1]), shared: m[3] === '1' }))
    .sort((a, b) => a.shared - b.shared);

// eGPU는 언제든 꽂거나 뺄 수 있으므로 인식할 때마다 다시 찾는다.
async function findGpus(signal, log) {
  if (!gpuDir) return [];
  try {
    const { stderr } = await run(tool('whisper-cli', gpuDir), ['--version'], { signal, timeout: 20000 });
    const devices = parseDevices(stderr);
    log(`찾은 GPU: ${devices.map((d) => d.name).join(', ') || '없음'}`);
    return devices;
  } catch (e) {
    if (signal?.aborted) throw e;
    log(`GPU를 찾다가 실패: ${e.message}\n${e.log ?? ''}`);
    return [];
  }
}

function whisper(engine, files, { language, modelDir, signal, onError }) {
  const gpu = engine !== CPU;
  const threads = Math.max(2, Math.min(gpu ? 4 : 8, Math.floor(os.availableParallelism() * 0.75)));
  return run(tool('whisper-cli', gpu ? gpuDir : whisperDir), [
    '-m', MODEL.file, '-l', language, '-t', String(threads), '-ml', '1', '-sow', '-sns', '-dtw', MODEL.dtw, '-nfa', '-ojf', '-pp',
    ...(gpu ? ['-dev', String(engine.index)] : ['-ng']),
    ...files.flatMap((f) => ['-f', `${f}.wav`, '-of', f]),
  ], { signal, cwd: modelDir, stall: gpu ? LIMITS.stall : 0, onData: () => {}, onError });
}

const readResult = (modelDir, file) => readFile(path.join(modelDir, `${file}.json`), 'utf8').then(JSON.parse).catch(() => null);

/** 드라이버에 따라 오류 없이 엉뚱한 글자를 내놓기도 하므로, 답을 아는 짧은 녹음을 맞게 옮기는지 먼저 본다. */
async function checkGpu(gpu, { rel, modelDir, signal, log }) {
  if (passed.has(gpu.name)) return true;
  if (Date.now() - (failed.get(gpu.name) ?? -Infinity) < RETRY) return false;
  const started = Date.now();
  const file = `${rel}/check`;
  try {
    await copyFile(path.join(gpuDir, 'jfk.wav'), path.join(modelDir, `${file}.wav`));
    const { stderr } = await whisper(gpu, [file], { language: 'en', modelDir, signal });
    if (!/using Vulkan\d+ backend/.test(stderr)) throw new ToolError('GPU를 쓰지 않았어요.', stderr);
    const text = ((await readResult(modelDir, file))?.transcription ?? []).map((s) => s.text).join('');
    if (!/what your country can do for you/i.test(text)) throw new ToolError(`시험 녹음을 잘못 옮겼어요: ${text.slice(0, 200)}`, '');
    passed.add(gpu.name);
    log(`${gpu.name}: 시험 통과 (${((Date.now() - started) / 1000).toFixed(1)}초)`);
    return true;
  } catch (e) {
    if (signal?.aborted) throw e;
    failed.set(gpu.name, Date.now());
    log(`${gpu.name}: 시험 실패. ${e.message}\n${e.log ?? ''}`);
    return false;
  }
}

/** 덩어리마다 whisper 결과를 json에 채운다. GPU가 도중에 실패하면 남은 것만 다음 장치로 이어서 한다. */
export async function recognize(chunks, { rel, language, modelDir, signal, onProgress, log = () => {} }) {
  const length = (list) => list.reduce((n, c) => n + c.end - c.start, 0);
  const total = length(chunks);
  const left = () => chunks.filter((c) => !c.json);
  onProgress({ stage: 'speech', ratio: 0 });

  const runOn = async (engine) => {
    for (let todo = left(); todo.length; todo = left()) {
      const batch = todo.slice(0, BATCH);
      let done = total - length(todo);
      let line = '';
      let current = 0;
      const report = (seconds) => onProgress({ stage: 'speech', ratio: Math.min(1, seconds / total), device: engine.name });
      report(done);
      try {
        await whisper(engine, batch.map((c) => `${rel}/${c.id}`), {
          language, modelDir, signal,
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
              if (m) report(done + (part * Number(m[1])) / 100);
            }
          },
        });
      } finally {
        for (const c of batch) c.json = await readResult(modelDir, `${rel}/${c.id}`);
      }
      const missing = batch.filter((c) => !c.json).length;
      if (missing) throw new ToolError('음성 인식 결과를 읽지 못했어요.', `결과가 없는 덩어리 ${missing}개`);
    }
  };

  for (const gpu of await findGpus(signal, log)) {
    if (!await checkGpu(gpu, { rel, modelDir, signal, log })) continue;
    try {
      await runOn(gpu);
      return;
    } catch (e) {
      if (signal?.aborted) throw e;
      passed.delete(gpu.name); // 다음에는 다시 시험해 보고 쓴다
      log(`${gpu.name}: 인식 도중 실패, 남은 덩어리 ${left().length}개. ${e.message}\n${e.log ?? ''}`);
    }
  }
  await runOn(CPU);
}

/**
 * 원본의 from~to 구간에서 말을 낱말 단위로 옮긴다. 시간은 원본 기준이다.
 * @returns {Promise<{start:number,end:number,text:string}[]>}
 */
export async function transcribe(media, { from, to, language }, { modelDir, cacheDir, signal, onProgress = () => {}, fetcher = fetch, log = () => {} }) {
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
        for (const [i, c] of chunks.entries()) {
          c.id = i;
          c.offset = await writeChunk(pcm, c, path.join(job, `${i}.wav`));
        }
      } finally {
        await pcm.close();
      }
      const started = Date.now();
      let device;
      await recognize(chunks, {
        rel, language, modelDir, signal, log,
        onProgress: (p) => {
          device = p.device ?? device;
          onProgress(p);
        },
      });
      log(`${device}: ${(b - a).toFixed(0)}초 분량을 ${((Date.now() - started) / 1000).toFixed(1)}초에 인식`);
      for (const c of chunks) {
        for (const w of alignWords(c.json, c)) words.push({ start: a + w.start, end: a + w.end, text: w.text });
      }
    }
    await writeFile(cacheFile, JSON.stringify(words));
    return words;
  } finally {
    await rm(job, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

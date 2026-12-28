// 내보내기: 소리를 섞고, 화면 구간을 차례로 그려 인코더에 흘려보낸다.

import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { encoderPixelFormat, videoEncoderArgs } from '../shared/encoders.js';
import { audioExtractArgs, overlayList, planSegments, segmentArgs } from '../shared/exportPlan.js';
import {
  audioEnd, audioGain, clipGain, fpsExact, fpsRational, layout, mediaById, totalFrames,
} from '../shared/timeline.js';
import { SAMPLE_RATE, mixToFile } from './audioMix.js';
import { ToolError, ffmpegPath, run, spawnTool } from './ffmpeg.js';

const AUDIO_PARALLEL = 3;

async function renderAudio({ project, jobDir, signal, onProgress }) {
  const fps = fpsExact(project.fps);
  const totalF = totalFrames(project);
  const total = totalF / fps;
  const totalSamples = Math.round(total * SAMPLE_RATE);
  const jobs = [];

  for (const item of layout(project)) {
    const { clip } = item;
    const media = mediaById(project, clip.mediaId);
    if (!media.hasAudio || clip.muted || clip.volume === 0) continue;
    jobs.push({
      path: media.path,
      mono: media.audioChannels === 1,
      from: clip.in,
      seconds: clip.out - clip.in,
      speed: clip.speed,
      startSample: Math.round(item.start * SAMPLE_RATE),
      samples: Math.round((item.end - item.start) * SAMPLE_RATE),
      gain: (t) => clipGain(item, t, fps),
    });
  }
  for (const a of project.audios) {
    if (a.muted || a.volume === 0 || a.start >= total) continue;
    const end = Math.min(audioEnd(a), total);
    const media = mediaById(project, a.mediaId);
    jobs.push({
      path: media.path,
      mono: media.audioChannels === 1,
      from: a.in,
      seconds: end - a.start,
      startSample: Math.round(a.start * SAMPLE_RATE),
      samples: Math.round((end - a.start) * SAMPLE_RATE),
      gain: (t) => audioGain(a, t, total),
    });
  }

  let done = 0;
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      jobs[i].file = path.join(jobDir, `audio-${i}.pcm`);
      await run(ffmpegPath, audioExtractArgs({ ...jobs[i], output: jobs[i].file }), { signal });
      onProgress(++done / jobs.length);
    }
  };
  await Promise.all(Array.from({ length: AUDIO_PARALLEL }, worker));
  const mixed = path.join(jobDir, 'mix.f32');
  await mixToFile(jobs, totalSamples, mixed, { signal });
  await Promise.all(jobs.map((j) => rm(j.file, { force: true })));
  return mixed;
}

/** 자식 프로세스의 종료를 기다린다. 표준 오류는 오류 메시지용으로 모아 둔다. */
function track(child) {
  const state = { child, log: '', error: null };
  child.stderr.on('data', (c) => {
    state.log = (state.log + c).slice(-20000);
  });
  state.closed = new Promise((resolve) => {
    child.on('error', (e) => {
      state.error = e;
      resolve(-1);
    });
    child.on('close', (code) => resolve(code ?? -1));
  });
  return state;
}

async function pumpSegment(source, encoder, expected, onBytes) {
  let written = 0;
  for await (const chunk of source.child.stdout) {
    if (encoder.child.exitCode !== null || encoder.error) break;
    written += chunk.length;
    if (!encoder.child.stdin.write(chunk)) {
      await Promise.race([once(encoder.child.stdin, 'drain').catch(() => {}), encoder.closed]);
    }
    onBytes(chunk.length);
  }
  const code = await source.closed;
  if (code !== 0 || written !== expected) {
    throw new ToolError('원본 영상을 읽는 중에 문제가 생겼어요.', `exit=${code} bytes=${written}/${expected}\n${source.log}`);
  }
}

/**
 * @param {object} job
 * @param {object} job.project     내보낼 해상도와 fps가 이미 적용된 프로젝트
 * @param {object} job.settings    videoEncoderArgs의 설정 + audioBitrate, hwDecode, deviceArgs
 * @param {string} job.output
 * @param {string} job.jobDir      임시 폴더. 자막 그림과 정규화한 이미지가 들어 있다.
 * @param {{x:number,y:number,states:object[]}|null} job.overlay
 * @param {Record<string,string>} job.images  mediaId → 정규화한 이미지 파일 이름
 */
export async function exportVideo(job, { signal, onProgress = () => {}, log = () => {} } = {}) {
  const { project, settings, output, jobDir, overlay, images = {} } = job;
  const { width: W, height: H } = project;
  const fps = fpsExact(project.fps);
  const { num, den } = fpsRational(project.fps);
  const totalF = totalFrames(project);
  if (!totalF) throw new ToolError('타임라인이 비어 있어요.', '');
  for (const m of project.media) {
    if (!existsSync(m.path)) throw new ToolError(`원본 파일을 찾을 수 없어요: ${m.name}`, m.path);
  }
  await mkdir(jobDir, { recursive: true });

  onProgress({ stage: 'audio', ratio: 0 });
  const mixed = await renderAudio({
    project, jobDir, signal, onProgress: (ratio) => onProgress({ stage: 'audio', ratio }),
  });

  const segments = planSegments(project);
  const frameBytes = (W * H * 3) / 2;
  const partial = path.join(path.dirname(output), `.${path.basename(output, '.mp4')}.partial.mp4`);
  const encoderArgs = [
    '-hide_banner', '-v', 'error', '-y', ...(settings.deviceArgs ?? []),
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-r', `${num}/${den}`, '-i', 'pipe:0',
    '-f', 'f32le', '-ar', String(SAMPLE_RATE), '-ac', '2', '-i', mixed,
    '-map', '0:v:0', '-map', '1:a:0',
    '-vf', `setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709,format=${encoderPixelFormat(settings.backend)}`,
    '-af', 'alimiter=limit=0.97:level=false:latency=true',
    ...videoEncoderArgs(settings, fps),
    '-color_range', 'tv', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
    '-c:a', 'aac', '-b:a', `${settings.audioBitrate}k`,
    '-movflags', '+faststart', partial,
  ];
  log(`encoder: ffmpeg ${encoderArgs.join(' ')}`);
  const encoder = track(spawnTool(ffmpegPath, encoderArgs, { stdio: ['pipe', 'ignore', 'pipe'] }));
  encoder.child.stdin.on('error', () => {}); // 인코더가 먼저 죽으면 종료 코드로 알린다

  const startSegment = async (i) => {
    const segment = segments[i];
    let list = null;
    const text = overlay && overlayList(overlay.states, segment, project.fps);
    if (text) {
      const file = path.join(jobDir, `subs-${i}.ffconcat`);
      await writeFile(file, text);
      list = { list: file, x: overlay.x, y: overlay.y };
    }
    const args = segmentArgs({
      project,
      segment,
      overlay: list,
      hwaccel: settings.hwDecode,
      pathOf: (m) => (images[m.id] ? path.join(jobDir, images[m.id]) : m.path),
    });
    log(`segment ${i}: ffmpeg ${args.join(' ')}`);
    return track(spawnTool(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
  };

  const alive = new Set([encoder]);
  const abort = () => alive.forEach((p) => p.child.kill('SIGKILL'));
  signal?.addEventListener('abort', abort, { once: true });
  const started = Date.now();
  let bytes = 0;
  let reported = 0;
  const onBytes = (n) => {
    bytes += n;
    const now = Date.now();
    if (now - reported < 200) return;
    reported = now;
    const frames = Math.floor(bytes / frameBytes);
    const speed = frames / Math.max(0.001, (now - started) / 1000);
    onProgress({
      stage: 'video', ratio: frames / totalF, frames, totalFrames: totalF, fps: speed,
      remaining: speed > 0 ? (totalF - frames) / speed : null,
    });
  };

  // 다음 구간을 미리 띄워 두면 컷이 많아도 인코더가 쉬지 않는다.
  let upcoming = startSegment(0);
  try {
    for (let i = 0; i < segments.length; i++) {
      const source = await upcoming;
      alive.add(source);
      upcoming = i + 1 < segments.length ? startSegment(i + 1) : null;
      signal?.throwIfAborted();
      const expected = (segments[i].endF - segments[i].startF) * frameBytes;
      const failed = await pumpSegment(source, encoder, expected, onBytes).then(() => null, (e) => e);
      alive.delete(source);
      signal?.throwIfAborted();
      if (encoder.child.exitCode !== null || encoder.error) {
        throw new ToolError('인코더가 멈췄어요.', encoder.log || String(encoder.error));
      }
      if (failed) throw failed;
    }
    onProgress({ stage: 'finish', ratio: 1 });
    encoder.child.stdin.end();
    const code = await encoder.closed;
    signal?.throwIfAborted();
    if (code !== 0) throw new ToolError('인코더 오류가 났어요.', encoder.log || String(encoder.error));
    await rename(partial, output);
    return { seconds: (Date.now() - started) / 1000, frames: totalF };
  } catch (e) {
    const pending = await upcoming?.catch(() => null);
    if (pending) alive.add(pending);
    abort();
    await Promise.all([...alive].map((p) => p.closed));
    await rm(partial, { force: true });
    throw e;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

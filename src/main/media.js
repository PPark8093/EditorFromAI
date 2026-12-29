// 미디어 파일 분석, 썸네일, 파형, 미리보기용 변환 파일을 만든다.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ToolError, ffmpegPath, ffprobePath, run } from './ffmpeg.js';

export const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'avif'];
export const VIDEO_EXT = ['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'wmv', 'ts', 'mts', 'm2ts', 'flv', 'mpg', 'mpeg', '3gp'];
export const AUDIO_EXT = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma'];

export const PEAKS_PER_SECOND = 50;
const THUMB_HEIGHT = 54;
const BROWSER_AUDIO = /^(aac|mp3|opus|vorbis|flac)$/;

const ext = (p) => path.extname(p).slice(1).toLowerCase();

export function parseProbe(filePath, info) {
  const streams = info.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams.find((s) => s.codec_type === 'audio');
  const base = { id: randomUUID(), path: filePath, name: path.basename(filePath) };

  if (IMAGE_EXT.includes(ext(filePath)) && video) {
    return { ...base, kind: 'image', width: video.width, height: video.height, duration: 0, hasAudio: false };
  }
  const duration = Number(info.format?.duration ?? video?.duration ?? audio?.duration);
  if (!(duration > 0)) throw new ToolError('길이를 알 수 없는 파일이에요.', JSON.stringify(info.format));
  const sound = {
    hasAudio: Boolean(audio),
    audioCodec: audio?.codec_name ?? null,
    audioChannels: audio?.channels ?? 0,
  };
  if (!video) {
    if (!audio) throw new ToolError('영상이나 소리가 없는 파일이에요.', '');
    return { ...base, kind: 'audio', duration, ...sound };
  }
  const rotation = Number(
    video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? video.tags?.rotate ?? 0,
  );
  const [sn, sd] = (video.sample_aspect_ratio ?? '1:1').split(':').map(Number);
  const sar = sn > 0 && sd > 0 ? sn / sd : 1;
  const turned = Math.abs(Math.round(rotation / 90)) % 2 === 1;
  const w = Math.round(video.width * sar);
  const h = video.height;
  const rate = (r) => {
    const [n, d] = (r ?? '0/1').split('/').map(Number);
    return d ? n / d : 0;
  };
  const fps = rate(video.avg_frame_rate) || rate(video.r_frame_rate) || 30;
  return {
    ...base,
    kind: 'video',
    duration: Math.min(duration, Number(video.duration) || duration),
    width: turned ? h : w,
    height: turned ? w : h,
    codedWidth: video.width,
    codedHeight: video.height,
    fps,
    codec: video.codec_name,
    pixelFormat: video.pix_fmt ?? null,
    colorSpace: video.color_space ?? null,
    colorTransfer: video.color_transfer ?? null,
    fullRange: video.color_range === 'pc' || /^yuvj/.test(video.pix_fmt ?? ''),
    ...sound,
    // 크로미움이 소리를 못 읽는 형식이면 미리보기용 파일이 필요하다.
    needsProxy: Boolean(audio && !BROWSER_AUDIO.test(audio.codec_name)),
  };
}

export async function probe(filePath) {
  const { stdout } = await run(ffprobePath, [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath,
  ]);
  return parseProbe(filePath, JSON.parse(stdout.toString()));
}

async function cacheKey(filePath, kind) {
  const s = await stat(filePath);
  return createHash('sha1').update(`${kind}|${filePath}|${s.size}|${s.mtimeMs}`).digest('hex');
}

/** 완성된 파일만 캐시에 남도록 임시 이름으로 만든 뒤 바꾼다. */
async function cached(cacheDir, filePath, kind, extension, build) {
  await mkdir(cacheDir, { recursive: true });
  const target = path.join(cacheDir, `${await cacheKey(filePath, kind)}.${extension}`);
  if (existsSync(target)) return target;
  const temp = `${target}.${randomUUID()}.${extension}`;
  try {
    await build(temp);
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
  return target;
}

/** 타임라인에 깔 썸네일 띠. 일정 간격의 장면을 가로로 이어 붙인 JPEG 한 장이다. */
export async function thumbnails(cacheDir, media) {
  const count = media.kind === 'image' ? 1 : Math.max(1, Math.min(120, Math.ceil(media.duration / 2)));
  const interval = media.kind === 'image' ? 1 : media.duration / count;
  const width = Math.max(2, Math.round((THUMB_HEIGHT * media.width) / media.height / 2) * 2);
  const file = await cached(cacheDir, media.path, `thumb2-${count}`, 'jpg', async (temp) => {
    const filters = [`scale=${width}:${THUMB_HEIGHT}`, 'setsar=1', `tile=${count}x1`];
    const input = ['-i', media.path];
    if (media.kind === 'video') {
      filters.unshift(`fps=1/${interval.toFixed(6)}:start_time=0:round=near`, 'tpad=stop=-1:stop_mode=clone');
      // 긴 영상은 키프레임만 읽어 빠르게 훑는다.
      if (media.duration > 60) input.unshift('-skip_frame', 'nokey');
    }
    await run(ffmpegPath, [
      '-hide_banner', '-nostdin', '-v', 'error', '-y', ...input, '-an',
      '-vf', filters.join(','), '-frames:v', '1', '-q:v', '5', '-update', '1', temp,
    ]);
  });
  return { file, count, interval, width, height: THUMB_HEIGHT };
}

/** 파형. 1/50초마다 최대 음량을 0~255로 담는다. */
export async function peaks(cacheDir, media) {
  if (!media.hasAudio) return new Uint8Array();
  const file = await cached(cacheDir, media.path, 'peaks1', 'bin', async (temp) => {
    const rate = 8000;
    const step = rate / PEAKS_PER_SECOND;
    const out = [];
    let max = 0;
    let n = 0;
    let carry = null;
    await run(
      ffmpegPath,
      [
        '-hide_banner', '-nostdin', '-v', 'error', '-i', media.path,
        '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0',
        '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1',
      ],
      {
        onData: (chunk) => {
          const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
          const even = buf.length & ~1;
          for (let i = 0; i < even; i += 2) {
            const v = Math.abs(buf.readInt16LE(i));
            if (v > max) max = v;
            if (++n === step) {
              out.push(Math.min(255, Math.round(max / 128.5)));
              max = n = 0;
            }
          }
          carry = even < buf.length ? buf.subarray(even) : null;
        },
      },
    );
    await writeFile(temp, Uint8Array.from(out));
  });
  return new Uint8Array(await readFile(file));
}

/** 바로 재생할 수 없거나 무거운 영상을 720p H.264로 바꾼다. 내보내기에는 원본을 쓴다. */
export async function proxy(cacheDir, media, { signal, onProgress } = {}) {
  if (media.kind === 'audio') {
    return cached(cacheDir, media.path, 'proxy1', 'm4a', (temp) =>
      run(ffmpegPath, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', media.path, '-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '192k', temp], { signal }),
    );
  }
  const hdr = /^(smpte2084|arib-std-b67)$/.test(media.colorTransfer ?? '');
  const short = 720;
  const scale = media.width >= media.height
    ? `scale=-2:'min(${short},ih)'`
    : `scale='min(${short},iw)':-2`;
  const filters = [
    ...(media.codedWidth !== media.width && media.codedWidth !== media.height
      ? ["scale='trunc(iw*sar/2)*2':ih", 'setsar=1'] : []),
    scale,
    ...(hdr
      ? ['zscale=t=linear:npl=203', 'format=gbrpf32le', 'zscale=p=bt709', 'tonemap=mobius:desat=0', 'zscale=p=bt709:t=bt709:m=bt709:r=tv']
      : []),
    'format=yuv420p',
  ];
  return cached(cacheDir, media.path, 'proxy1', 'mp4', (temp) =>
    run(
      ffmpegPath,
      [
        '-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', media.path,
        '-map', '0:v:0', '-map', '0:a:0?', '-vf', filters.join(','),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-g', '15', '-bf', '0',
        '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-movflags', '+faststart',
        '-progress', 'pipe:1', '-nostats', temp,
      ],
      {
        signal,
        onData: (c) => {
          const m = [...String(c).matchAll(/out_time_us=(\d+)/g)].pop();
          if (m) onProgress?.(Math.min(1, Number(m[1]) / 1e6 / media.duration));
        },
      },
    ),
  );
}

/** 원본의 장면들을 JPEG(base64)로 뽑는다. */
export async function frames(media, times, longSide) {
  const k = Math.min(1, longSide / Math.max(media.width, media.height));
  const size = [media.width, media.height].map((v) => Math.max(2, Math.round((v * k) / 2) * 2)).join(':');
  const out = [];
  for (const t of times) {
    const at = media.kind === 'image' ? [] : ['-ss', String(Math.min(t, Math.max(0, media.duration - 0.1)))];
    const { stdout } = await run(ffmpegPath, [
      '-hide_banner', '-nostdin', '-v', 'error', ...at, '-i', media.path, '-an',
      '-vf', `scale=${size},setsar=1`, '-frames:v', '1', '-q:v', '5', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', '-f', 'image2pipe', 'pipe:1',
    ]);
    out.push(stdout.toString('base64'));
  }
  return out;
}

// 실제 FFmpeg로 내보내 보고 결과 파일을 확인한다.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { exportVideo } from '../src/main/exporter.js';
import { ffmpegPath, ffprobePath, run } from '../src/main/ffmpeg.js';
import { peaks, probe, proxy, thumbnails } from '../src/main/media.js';
import * as T from '../src/shared/timeline.js';

let dir;
const media = {};
const ff = (...args) => run(ffmpegPath, ['-v', 'error', '-y', ...args]);
const file = (n) => path.join(dir, n);
const settings = {
  codec: 'h264', backend: 'cpu', rateMode: 'quality', quality: 'high', bitrate: 5, speed: 'fast', audioBitrate: 192,
};

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "efai 테스트's-"));
  const color = (name, c, freq, extra = []) =>
    ff('-f', 'lavfi', '-i', `color=${c}:s=640x360:r=30:d=4,format=yuv420p`, '-f', 'lavfi', '-i', `sine=${freq}:r=48000:d=4`,
      '-vf', 'scale=out_color_matrix=bt709:out_range=tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-c:v', 'libx264', '-crf', '10', '-c:a', 'aac', '-shortest', ...extra, file(name));
  await color('빨강.mp4', '0xC03030', 440);
  await color('blue.mp4', '0x3030C0', 880);
  await ff('-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=29.97:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file('tall.mp4'));
  await ff('-f', 'lavfi', '-i', 'color=0x30C030:s=400x400', '-frames:v', '1', file('img.png'));
  await ff('-f', 'lavfi', '-i', 'sine=300:d=30', file('song.mp3'));
  media.red = await probe(file('빨강.mp4'));
  media.blue = await probe(file('blue.mp4'));
  media.tall = await probe(file('tall.mp4'));
  media.img = await probe(file('img.png'));
  media.song = await probe(file('song.mp3'));
});
after(() => rm(dir, { recursive: true, force: true }));

function build(...names) {
  let p = { ...T.createProject(), width: 640, height: 360, canvasAuto: false };
  for (const n of names) {
    if (!p.media.includes(media[n])) p = T.addMedia(p, media[n]);
    p = T.insertClip(p, T.createClip(media[n]));
  }
  return p;
}

let serial = 0;
async function render(project, extra = {}, options) {
  const output = file(`out ${++serial}.mp4`);
  await exportVideo({ project, settings, output, jobDir: file(`job${serial}`), overlay: null, ...extra }, options);
  return output;
}

async function info(f) {
  const { stdout } = await run(ffprobePath, ['-v', 'error', '-count_frames', '-print_format', 'json', '-show_streams', f]);
  const s = JSON.parse(stdout).streams;
  return { video: s.find((x) => x.codec_type === 'video'), audio: s.find((x) => x.codec_type === 'audio') };
}

/** 한 프레임에서 (x, y) 픽셀의 RGB */
async function pixel(f, frame, x, y) {
  const { stdout } = await run(ffmpegPath, [
    '-v', 'error', '-i', f, '-vf', `select=eq(n\\,${frame}),scale=in_color_matrix=bt709,format=rgb24,crop=1:1:${x}:${y}`,
    '-frames:v', '1', '-f', 'rawvideo', 'pipe:1',
  ]);
  return [...stdout];
}
const near = (a, b, tol = 8) => assert.ok(a.length === 3 && a.every((v, i) => Math.abs(v - b[i]) <= tol), `${a} ≉ ${b}`);

async function rms(f, from, to) {
  const { stderr } = await run(ffmpegPath, ['-i', f, '-af', `atrim=${from}:${to},volumedetect`, '-vn', '-f', 'null', '-']);
  return Number(stderr.match(/mean_volume: ([-\d.]+)/)[1]);
}

test('파일 분석', () => {
  assert.equal(media.red.kind, 'video');
  assert.equal(media.red.hasAudio, true);
  assert.equal(media.tall.hasAudio, false);
  assert.equal(media.img.kind, 'image');
  assert.equal(media.song.kind, 'audio');
});

test('컷과 순서, 프레임 수, 색', async () => {
  let p = build('red', 'blue');
  p = T.splitClipAt(p, 1).project;
  p = T.deleteItems(p, [p.clips[1].id]);
  const out = await render(p);
  const { video, audio } = await info(out);
  assert.equal(Number(video.nb_read_frames), 150);
  assert.equal(video.color_space, 'bt709');
  assert.ok(Math.abs(audio.duration - 5) < 0.05);
  near(await pixel(out, 29, 320, 180), [0xc0, 0x30, 0x30]);
  near(await pixel(out, 30, 320, 180), [0x30, 0x30, 0xc0]);
});

test('밝기, 흑백, 배속', async () => {
  let p = build('red');
  const { id } = p.clips[0];
  p = T.updateClip(p, id, { speed: 2, effects: { ...T.DEFAULT_EFFECTS, brightness: 120, contrast: 90 } });
  let out = await render(p);
  assert.equal(Number((await info(out)).video.nb_read_frames), 60);
  // brightness(1.2) contrast(0.9)
  near(await pixel(out, 10, 320, 180), [220, 65, 65]);
  p = T.updateClip(p, id, { speed: 0.25, effects: { ...T.DEFAULT_EFFECTS, grayscale: true } });
  out = await render(p);
  assert.equal(Number((await info(out)).video.nb_read_frames), 480);
  near(await pixel(out, 10, 320, 180), [79, 79, 79]);
});

test('모든 전환이 프레임 수를 지키고 중간에 두 장면을 거친다', async () => {
  for (const { id: type } of T.TRANSITIONS) {
    let p = build('red', 'blue');
    p = T.updateClip(p, p.clips[1].id, { transition: { type, duration: 1 } });
    const out = await render(p);
    assert.equal(Number((await info(out)).video.nb_read_frames), 210, type);
    near(await pixel(out, 85, 320, 180), [0xc0, 0x30, 0x30]);
    near(await pixel(out, 125, 320, 180), [0x30, 0x30, 0xc0]);
    if (type === 'fade') near(await pixel(out, 105, 320, 180), [0x78, 0x30, 0x78], 10);
    if (type === 'fadeblack') assert.ok(Math.max(...(await pixel(out, 105, 320, 180))) < 100);
  }
});

test('세로 영상, 사진, 흐린 배경, 화면 페이드', async () => {
  let p = build('tall', 'img');
  p = T.updateClip(p, p.clips[1].id, { fadeIn: 1, frame: { ...T.DEFAULT_FRAME, fit: 'blur', rotation: 90 } });
  const out = await render(p, { images: {} });
  assert.equal(Number((await info(out)).video.nb_read_frames), 60 + 120);
  near(await pixel(out, 10, 5, 180), [0, 0, 0], 3);
  near(await pixel(out, 60, 320, 180), [0, 0, 0], 6);
  near(await pixel(out, 150, 320, 180), [0x30, 0xc0, 0x30]);
  near(await pixel(out, 150, 5, 180), [0x30 * 0.65, 0xc0 * 0.65, 0x30 * 0.65], 14);
});

test('음량, 음소거, 배경음악, 영상 끝에서 음악 자르기', async () => {
  let p = build('red', 'blue');
  p = T.updateClip(p, p.clips[0].id, { volume: 0.5 });
  p = T.updateClip(p, p.clips[1].id, { muted: true });
  let out = await render(p);
  const plain = await rms(media.red.path, 1, 3);
  assert.ok(Math.abs((await rms(out, 1, 3)) - (plain - 6)) < 0.6);
  assert.ok((await rms(out, 5, 7)) < -80);
  p = T.addMedia(p, media.song);
  p = { ...p, audios: [{ ...T.createAudio(media.song, 5), volume: 2 }] };
  out = await render(p);
  assert.ok((await rms(out, 4.2, 4.9)) < -80);
  assert.ok(Math.abs((await rms(out, 5.5, 7.5)) - ((await rms(media.song.path, 1, 3)) + 6)) < 0.6);
  assert.ok(Math.abs((await info(out)).audio.duration - 8) < 0.05);
});

test('자막 그림을 정확한 프레임에 겹친다', async () => {
  const p = { ...build('red', 'blue'), fps: 29.97 };
  const jobDir = file('job-sub');
  await run(process.execPath, ['-e', `require('fs').mkdirSync(${JSON.stringify(jobDir)})`]);
  await ff('-f', 'lavfi', '-i', 'color=white:s=100x40,format=rgba', '-frames:v', '1', path.join(jobDir, 'sub-0.png'));
  await ff('-f', 'lavfi', '-i', 'color=black@0:s=100x40,format=rgba', '-frames:v', '1', path.join(jobDir, 'blank.png'));
  const total = T.totalFrames(p);
  const cut = T.layout(p)[1].startF;
  const overlay = {
    x: 200, y: 300,
    states: [
      { startF: 0, endF: 41, file: null }, { startF: 41, endF: cut + 7, file: 'sub-0.png' }, { startF: cut + 7, endF: total, file: null },
    ],
  };
  const out = await render(p, { jobDir, overlay });
  assert.equal(Number((await info(out)).video.nb_read_frames), total);
  near(await pixel(out, 40, 250, 320), [0xc0, 0x30, 0x30]);
  near(await pixel(out, 41, 250, 320), [255, 255, 255]);
  near(await pixel(out, cut + 6, 250, 320), [255, 255, 255]);
  near(await pixel(out, cut + 7, 250, 320), [0x30, 0x30, 0xc0]);
  near(await pixel(out, 60, 150, 320), [0xc0, 0x30, 0x30]);
});

test('영상 없이 음악만 있어도 검은 화면으로 내보낸다', async () => {
  let p = T.addMedia({ ...T.createProject(), width: 640, height: 360 }, media.song);
  p = { ...p, audios: [{ ...T.createAudio(media.song, 0), out: 2 }] };
  assert.equal(Number((await info(await render(p))).video.nb_read_frames), 60);
});

test('취소하면 임시 파일이 남지 않는다', async () => {
  const p = { ...build('red', 'blue', 'red', 'blue'), width: 1920, height: 1080 };
  const ac = new AbortController();
  await assert.rejects(
    render(p, {}, { signal: ac.signal, onProgress: (e) => e.stage === 'video' && ac.abort() }),
    { name: 'AbortError' },
  );
  const { readdir } = await import('node:fs/promises');
  assert.ok(!(await readdir(dir)).some((f) => f.includes('partial') || f === `out ${serial}.mp4`));
});

test('인코더가 실패하면 오류를 알린다', async () => {
  await assert.rejects(render(build('red'), { settings: { ...settings, backend: 'nvenc' } }), /인코더/);
  await writeFile(file('broken.mp4'), 'x');
  await assert.rejects(probe(file('broken.mp4')));
});

test('썸네일, 파형, 미리보기 파일', async () => {
  const cache = file('cache');
  const t = await thumbnails(cache, media.red);
  assert.equal(t.count, 2);
  const pk = await peaks(cache, media.red);
  assert.ok(Math.abs(pk.length - 200) < 5 && pk[50] > 20);
  const px = await probe(await proxy(cache, media.tall));
  assert.deepEqual([px.width, px.height], [360, 640]);
});

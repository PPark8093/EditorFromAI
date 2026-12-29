// 실제 프로그램을 띄워 불러오기부터 내보내기까지 확인한다.
// 사용법: node e2e/run.js [빌드된 실행 파일 경로]
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';
import { ffmpegPath, ffprobePath, run } from '../src/main/ffmpeg.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'e2e', 'out');
const f = (n) => path.join(out, n);
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const ff = (...args) => run(ffmpegPath, ['-v', 'error', '-y', ...args]);
await ff('-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=8', '-f', 'lavfi', '-i', 'sine=440:d=8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f('여행 영상.mp4'));
await ff('-f', 'lavfi', '-i', 'mandelbrot=s=1080x1920:r=30', '-t', '5', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', f('세로.mp4'));
await ff('-f', 'lavfi', '-i', 'sine=220:d=30', f('배경음악.mp3'));
await ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=3', '-f', 'lavfi', '-i', 'sine=600:d=3', '-c:v', 'mpeg2video', '-q:v', '3', '-c:a', 'ac3', f('옛날 영상.mkv'));

const executablePath = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
const args = [...(executablePath ? [] : [root]), ...(process.platform === 'linux' ? ['--no-sandbox'] : [])];
const app = await electron.launch({
  executablePath, args, env: { ...process.env, EDITOR_USER_DATA: f('user-data') },
});
const page = await app.firstWindow();
const problems = [];
page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
page.on('pageerror', (e) => problems.push(e.stack));
await page.waitForSelector('#btn-import');
await page.evaluate(() => document.fonts.ready);

/** 파일 선택 창 대신 정해진 답을 돌려준다. */
const answer = (values) =>
  app.evaluate(({ dialog }, v) => {
    if (v.open) dialog.showOpenDialog = async () => ({ canceled: false, filePaths: v.open });
    if (v.save) dialog.showSaveDialog = async () => ({ canceled: false, filePath: v.save });
    if (v.box !== undefined) dialog.showMessageBox = async () => ({ response: v.box });
  }, values);
const shot = (n) => page.screenshot({ path: f(`${n}.png`) });
const state = () => page.evaluate(async () => {
  const { store } = await import('./store.js');
  return { project: store.project, time: store.time, selection: store.selection };
});
const canvasPixel = (x, y) => page.evaluate(([px, py]) => {
  const c = document.getElementById('canvas');
  return [...c.getContext('2d').getImageData(px * c.width, py * c.height, 1, 1).data].slice(0, 3);
}, [x, y]);
const canvasSum = () => page.evaluate(() => {
  const c = document.getElementById('canvas');
  const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum = (sum * 31 + data[i] + data[i + 1] * 3 + data[i + 2] * 7) % 1000000007;
  return sum;
});
const setSlider = async (label, value) => {
  const input = page.locator('#inspector .field', { hasText: label }).locator('input[type=number]').first();
  await input.fill(String(value));
  await input.press('Enter');
  await input.blur();
};
/** 타임라인은 바뀔 때마다 새로 그려지므로 위치를 한 번에 읽는다. */
const boxOf = (id) => page.evaluate((x) => {
  const { x: left, y, width, height } = document.querySelector(`.item[data-id="${x}"]`).getBoundingClientRect();
  return { x: left, y, width, height };
}, id);
const step = async (name, fn) => {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (e) {
    await shot('failure').catch(() => {});
    console.error(`not ok - ${name}\n${e.stack}\n${problems.join('\n')}`);
    await app.evaluate(({ app: a }) => a.exit(1)).catch(() => {});
    process.exit(1);
  }
};

await step('빈 화면', () => shot('1-empty'));

await step('영상 불러오기, 미리보기', async () => {
  await answer({ open: [f('여행 영상.mp4')] });
  await page.click('#btn-import');
  await page.waitForFunction(() => document.querySelectorAll('.item.video').length === 1);
  await page.waitForFunction(() => {
    const c = document.getElementById('canvas');
    return c.getContext('2d').getImageData(c.width / 2, c.height / 2, 1, 1).data.slice(0, 3).some((v) => v > 0);
  });
  const { project } = await state();
  assert.deepEqual([project.width, project.height, project.fps], [1920, 1080, 30]);
});

await step('세로 영상, 음악, 변환이 필요한 영상 추가', async () => {
  await answer({ open: [f('세로.mp4'), f('배경음악.mp3'), f('옛날 영상.mkv')] });
  await page.click('#btn-import');
  await page.waitForFunction(() => document.querySelectorAll('.media-card').length === 4);
  for (const name of ['세로', '배경음악', '옛날']) {
    await page.locator('.media-card', { hasText: name }).getByText('타임라인에 추가').click();
  }
  await page.waitForFunction(() => !document.querySelector('.media-progress'), null, { timeout: 60000 });
  const { project } = await state();
  assert.equal(project.clips.length, 3);
  assert.equal(project.audios.length, 1);
});

await step('자르기, 삭제, 실행 취소', async () => {
  await page.evaluate(async () => (await import('./preview.js')).seek(3));
  await page.keyboard.press('Escape');
  await page.keyboard.press('s');
  assert.equal((await state()).project.clips.length, 4);
  await page.evaluate(async () => (await import('./preview.js')).seek(5));
  await page.keyboard.press('s');
  await page.keyboard.press('ArrowUp');
  const { project } = await state();
  await page.locator(`.item[data-id="${project.clips[1].id}"]`).click();
  await page.keyboard.press('Delete');
  assert.equal((await state()).project.clips.length, 4);
  await page.keyboard.press('Control+z');
  assert.equal((await state()).project.clips.length, 5);
  await page.keyboard.press('Control+y');
  assert.equal((await state()).project.clips.length, 4);
});

await step('마우스로 다듬기와 순서 바꾸기', async () => {
  await page.keyboard.press('Shift+Z');
  await page.waitForTimeout(200);
  const before = (await state()).project;
  const last = before.clips[3].id;
  const box = await boxOf(last);
  await page.mouse.move(box.x + box.width - 3, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 40, box.y + 30, { steps: 5 });
  await page.mouse.up();
  assert.ok((await state()).project.clips[3].out < before.clips[3].out - 0.1);
  await page.keyboard.press('Control+z');
  const first = await boxOf(before.clips[0].id);
  await page.mouse.move(box.x + 30, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(first.x + 20, box.y + 30, { steps: 8 });
  await page.mouse.up();
  assert.equal((await state()).project.clips[0].id, last);
  await page.keyboard.press('Control+z');
  assert.equal((await state()).project.clips[3].id, last);
});

await step('효과, 배속, 음량', async () => {
  const { project } = await state();
  await page.locator(`.item[data-id="${project.clips[2].id}"]`).click();
  await setSlider('배속', 2);
  await page.selectOption('#inspector select', 'blur');
  await setSlider('밝기', 115);
  await page.locator(`.item[data-id="${project.clips[0].id}"]`).click();
  await setSlider('음량', 150);
  await setSlider('페이드 인', 0.5);
  const c = (await state()).project.clips;
  assert.equal(c[2].speed, 2);
  assert.equal(c[2].frame.fit, 'blur');
  assert.equal(c[0].volume, 1.5);
  await page.locator('.item.audio').click();
  await setSlider('음량', 30);
  assert.equal((await state()).project.audios[0].volume, 0.3);
});

await step('장면 전환', async () => {
  await page.locator('.track[data-track=video]').hover();
  await page.locator('.joint').nth(1).click();
  await page.selectOption('#inspector select', 'fade');
  const { project } = await state();
  assert.equal(project.clips[2].transition.type, 'fade');
  await shot('2-transition');
});

await step('자막 추가, 끌어서 옮기기, SRT', async () => {
  await page.evaluate(async () => (await import('./preview.js')).seek(1));
  await page.click('[data-tab=subtitles]');
  await page.click('#btn-add-sub');
  await page.keyboard.type('안녕하세요! 첫 번째 자막이에요');
  await page.waitForTimeout(400);
  let { project } = await state();
  assert.equal(project.subtitles[0].text, '안녕하세요! 첫 번째 자막이에요');
  await shot('3-subtitle');
  const o = await page.locator('#sub-outline').boundingBox();
  await page.mouse.move(o.x + o.width / 2, o.y + o.height / 2);
  await page.mouse.down();
  await page.mouse.move(o.x + o.width / 2, o.y - 100, { steps: 4 });
  await page.mouse.up();
  ({ project } = await state());
  assert.ok(project.subtitles[0].style.y < 80);
  assert.equal(project.subtitles[0].style.x, 50);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+z');
  await writeFile(f('cp949.srt'), Buffer.concat([Buffer.from('1\r\n00:00:05,000 --> 00:00:06,000\r\n'), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), Buffer.from('\r\n')]));
  await answer({ open: [f('cp949.srt')], box: 0 });
  await page.click('#btn-srt-open');
  await page.waitForFunction(() => document.querySelectorAll('.subtitle-item').length === 2);
  assert.equal((await state()).project.subtitles[1].text, '한글');
});

await step('재생하면 시간이 실제 속도로 흐르고 화면이 바뀐다', async () => {
  await page.evaluate(async () => (await import('./preview.js')).seek(0.5));
  await page.waitForTimeout(500);
  const a = await canvasSum();
  const t0 = Date.now();
  await page.keyboard.press('Space');
  await page.waitForTimeout(3500);
  await page.keyboard.press('Space');
  const elapsed = (Date.now() - t0) / 1000;
  const { time } = await state();
  console.log(`   재생 ${elapsed.toFixed(2)}초 동안 ${(time - 0.5).toFixed(2)}초 진행`);
  assert.ok(time - 0.5 > elapsed * 0.6 && time - 0.5 < elapsed + 0.2);
  await page.waitForTimeout(500);
  assert.notEqual(await canvasSum(), a);
  await shot('4-playing');
});

await step('저장하고 다시 열기', async () => {
  await answer({ save: f('작업.efai'), open: [f('작업.efai')] });
  const { project } = await state();
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.getElementById('project-name').textContent === '작업');
  assert.deepEqual(JSON.parse(await readFile(f('작업.efai'), 'utf8')), project);
  await page.keyboard.press('Control+o');
  await page.waitForFunction(() => document.querySelectorAll('.item.video').length === 4);
  assert.deepEqual((await state()).project, project);
});

await step('내보내기', async () => {
  await page.evaluate(async () => (await import('./preview.js')).seek(1.5));
  await page.waitForTimeout(700);
  const preview = await canvasPixel(0.1, 0.5);
  await page.keyboard.press('Control+e');
  await page.waitForFunction(() => !document.getElementById('ex-start').disabled, null, { timeout: 60000 });
  await shot('5-export');
  const encoders = await page.evaluate(() => [...document.querySelectorAll('#ex-backend option')].map((o) => o.textContent));
  console.log(`   ${encoders.join(' | ')}`);
  await page.selectOption('#ex-shortSide', '720');
  await page.selectOption('#ex-backend', 'cpu');
  await answer({ save: f('결과.mp4') });
  await page.click('#ex-start');
  await page.waitForSelector('#ex-done, #ex-error', { timeout: 180000 });
  await shot('6-done');
  assert.ok(existsSync(f('결과.mp4')), await page.locator('dialog').textContent());
  const { stdout } = await run(ffprobePath, ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,width,height,nb_read_frames,duration', '-of', 'json', f('결과.mp4')]);
  const [v, a] = JSON.parse(stdout).streams;
  assert.deepEqual([v.codec_name, v.width, v.height, a.codec_name], ['h264', 1280, 720, 'aac']);
  // 3 + 3 + 2.5(2배속) + 3초에서 1초 전환이 겹친다
  assert.ok(Math.abs(Number(v.nb_read_frames) - 315) <= 1, v.nb_read_frames);
  await run(ffmpegPath, ['-v', 'error', '-y', '-ss', '1.5', '-i', f('결과.mp4'), '-frames:v', '1', f('result-frame.png')]);
  const { stdout: px } = await run(ffmpegPath, ['-v', 'error', '-ss', '1.5', '-i', f('결과.mp4'), '-frames:v', '1', '-vf', 'scale=in_color_matrix=bt709,format=rgb24,crop=1:1:128:360', '-f', 'rawvideo', 'pipe:1']);
  console.log(`   같은 위치의 색: 미리보기 ${preview} / 결과 ${[...px]}`);
  assert.ok([...px].every((c, i) => Math.abs(c - preview[i]) < 24));
  await page.locator('dialog button.primary').click();
});

assert.deepEqual(problems, []);
await answer({ box: 1 });
await app.close();
console.log('모두 통과');

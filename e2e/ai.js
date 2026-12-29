// AI 앱처럼 연결 프로그램을 띄워 실제 편집기를 조작해 본다.
// 사용법: node e2e/ai.js [설치된 실행 파일 경로]
// E2E_SPEECH=1이면 음성 인식 모델을 내려받아 실제로 인식한다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { _electron as electron } from 'playwright-core';
import { ffmpegPath, ffprobePath, run } from '../src/main/ffmpeg.js';
import { TOOLS } from '../src/shared/aiTools.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'e2e', 'out-ai');
const f = (n) => path.join(out, n);
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const ff = (...args) => run(ffmpegPath, ['-v', 'error', '-y', ...args]);

const installed = process.argv[2] ? path.resolve(process.argv[2]) : null;
const userData = installed ? path.join(process.env.APPDATA, 'EditorFromAI') : f('user-data');
const env = { ...process.env, ...(!installed && { EDITOR_USER_DATA: userData }) };
const resources = installed ? path.join(path.dirname(installed), 'resources', 'claude') : path.join(root, 'vendor', 'claude');

// Claude 앱이 하듯이 설치 파일을 풀고 manifest에 적힌 대로 실행한다.
const extension = f('extension');
const mcpb = path.join(root, 'node_modules', '@anthropic-ai', 'mcpb', 'dist', 'cli', 'cli.js');
execFileSync(process.execPath, [mcpb, 'unpack', path.join(resources, 'EditorFromAI.mcpb'), extension], { stdio: 'ignore' });
const { server: spec } = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
const inside = (s) => s.replaceAll('${__dirname}', extension);

async function connect(command, args, extra = {}) {
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command, args, env: { ...env, ...extra }, stderr: 'inherit' }));
  return client;
}
const claude = () => connect(process.execPath, spec.mcp_config.args.map(inside));

let client = await claude();
const raw = (name, args = {}) => client.callTool({ name, arguments: args }, { timeout: 200000 });
const use = async (name, args) => {
  const r = await raw(name, args);
  assert.ok(!r.isError, `${name}: ${r.content[0]?.text}`);
  return r.content[0].type === 'text' && r.content.length === 1 ? JSON.parse(r.content[0].text) : r.content;
};
const refuse = async (name, args, pattern) => {
  const r = await raw(name, args).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  assert.ok(r.isError, `${name}이(가) 거절되지 않았어요`);
  assert.match(r.content[0].text, pattern);
};
const finish = async (r) => {
  let job = r;
  while (job.status === 'running') {
    console.log(`   ${job.progress}`);
    job = await use('check_job', { job_id: job.job_id });
  }
  return job.result;
};

let app = null;
let page = null;
const problems = [];
const step = async (name, fn) => {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (e) {
    await page?.screenshot({ path: f('failure.png') }).catch(() => {});
    console.error(`not ok - ${name}\n${e.stack}\n${problems.join('\n')}`);
    await app?.evaluate(({ app: a }) => a.exit(1)).catch(() => {});
    process.exit(1);
  }
};
const near = (a, b, tol = 0.1) => assert.ok(Math.abs(a - b) <= tol, `${a} ≉ ${b}`);

await step('편집기가 없어도 도구 목록은 보이고, 부르면 이유를 알려준다', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name));
  if (!installed) await refuse('get_project', {}, /한 번 실행/);
});

// 소리 2초, 조용함 2초가 번갈아 나오는 10초 영상
await ff('-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=10', '-f', 'lavfi', '-i', 'sine=440:d=10,volume=\'if(lt(mod(t,4),2),1,0.001)\':eval=frame',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f('말하는 영상.mp4'));
await ff('-f', 'lavfi', '-i', 'color=0x30C030:s=1280x720:r=30:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f('초록.mp4'));
await ff('-f', 'lavfi', '-i', 'sine=220:d=30', f('음악.mp3'));

app = await electron.launch({
  executablePath: installed ?? undefined, env,
  args: [...(installed ? [] : [root]), ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
});
page = await app.firstWindow();
page.on('pageerror', (e) => problems.push(e.stack));
await page.waitForSelector('#btn-ai');

await step('편집기에 연결하고 상태를 표시한다', async () => {
  const p = await use('get_project');
  assert.deepEqual([p.duration, p.clips.length], [0, 0]);
  await page.waitForSelector('#btn-ai.on');
  await page.click('#btn-ai');
  await page.waitForSelector('#ai-dialog');
  await page.screenshot({ path: f('1-connect.png') });
  await page.locator('#ai-dialog').getByText('다른 AI 앱용 설정 복사').click();
  await page.locator('#ai-dialog').getByText('닫기').click();
});

await step('파일을 찾아 불러온다', async () => {
  const found = await use('find_media_files', { folder: out, query: 'MP4' });
  assert.equal(found.total, 2);
  const wrong = await raw('import_media', { paths: [f('없는 파일.mp4')] });
  assert.ok(wrong.isError);
  const r = await use('import_media', { paths: [f('말하는 영상.mp4'), f('초록.mp4'), f('음악.mp3')] });
  assert.equal(r.clips, 2);
  near(r.duration, 14);
});

await step('무음 구간을 자르고 되돌린다', async () => {
  const look = await use('remove_silence', { preview_only: true });
  assert.equal(look.count, 2);
  near(look.ranges[0].start, 2.15);
  near(look.ranges[0].end, 3.85);
  near((await use('get_project')).duration, 14);
  near((await use('remove_silence')).duration, 14 - look.silent_seconds);
  near((await use('history', { action: 'undo' })).duration, 14);
});

await step('구간을 자르고 자막이 따라온다', async () => {
  await use('add_subtitles', { items: [{ start: 1, end: 2, text: '첫 자막' }, { start: 6, end: 8, text: 'AI가 넣은 자막' }], style: { color: '#ffee00' } });
  near((await use('cut_ranges', { ranges: [{ start: 3, end: 5 }] })).duration, 12);
  const p = await use('get_project');
  assert.deepEqual(p.clips.map((c) => [c.source_in, c.source_out]), [[0, 3], [5, 10], [0, 4]]);
  assert.deepEqual([p.subtitles[1].start, p.subtitles[1].end], [4, 6]);
  assert.equal(p.subtitles[1].style.color, '#ffee00');
});

await step('효과, 전환, 음악을 넣는다', async () => {
  let p = await use('get_project');
  await use('update_clips', { ids: [p.clips[0].id], speed: 2, volume: 150, effects: { grayscale: true }, fade_in: 0.5 });
  await use('set_transition', { type: 'fade', duration: 0.5, ids: [p.clips[2].id] });
  await use('add_audio', { media_id: p.media[2].id, volume: 20 });
  await use('update_audios', { ids: [p.audios[0].id], volume: 10 });
  await use('update_subtitles', { items: [{ id: p.subtitles[0].id, text: '고친 자막' }], style: { size: 80 } });
  p = await use('get_project');
  assert.equal(p.clips[0].speed, 2);
  assert.deepEqual(p.clips[0].effects, { grayscale: true });
  assert.equal(p.clips[2].transition_before.type, 'fade');
  assert.deepEqual(p.audios.map((a) => a.volume), [10, 20]);
  assert.deepEqual(p.subtitles.map((s) => s.style.size), [80, 80]);
  near(p.duration, 1.5 + 5 + 4 - 0.5);
  await use('move_clip', { id: p.clips[2].id, index: 0 });
  assert.equal((await use('get_project')).clips[0].id, p.clips[2].id);
  await use('history', { action: 'undo' });
});

await step('장면을 사진으로 본다', async () => {
  await use('seek', { time: 1 });
  const { duration } = await use('get_project');
  const shots = await use('view_frames', { times: [2.7, duration - 0.5] });
  const images = shots.filter((c) => c.type === 'image').map((c) => Buffer.from(c.data, 'base64'));
  assert.equal(images.length, 2);
  await Promise.all(images.map((b, i) => writeFile(f(`2-frame-${i}.jpg`), b)));
  const { stdout } = await run(ffmpegPath, ['-v', 'error', '-i', f('2-frame-1.jpg'), '-vf', 'scale=1:1,format=rgb24', '-f', 'rawvideo', 'pipe:1']);
  assert.ok(stdout[1] > 150 && stdout[0] < 90, `초록 장면이어야 해요: ${[...stdout]}`);
  assert.equal((await use('get_project')).playhead, 1);
  const { media } = await use('get_project');
  assert.equal((await use('view_frames', { media_id: media[0].id, count: 4 })).length, 8);
  const twelve = await raw('view_frames', { count: 12 });
  const bytes = JSON.stringify(twelve).length;
  console.log(`   장면 12개 ${(bytes / 1000).toFixed(0)}KB`);
  assert.ok(bytes < 1e6);
  await page.waitForTimeout(700);
  const [r, g, b] = await page.evaluate(() => {
    const c = document.getElementById('canvas');
    return [...c.getContext('2d').getImageData(c.width * 0.25, c.height * 0.2, 1, 1).data];
  });
  assert.ok(Math.abs(r - g) < 12 && Math.abs(g - b) < 12, `보던 흑백 장면으로 돌아와야 해요: ${[r, g, b]}`);
  await page.screenshot({ path: f('3-editing.png') });
});

await step('잘못된 요청은 이유를 알려준다', async () => {
  await refuse('delete_items', { ids: ['ffffffff'] }, /찾을 수 없어요/);
  await refuse('cut_ranges', { ranges: [{ start: 5, end: 1 }] }, /빨라요/);
  await refuse('update_clips', { speed: 99 }, /speed|maximum|<=/i);
  await refuse('open_project', { path: f('없음.efai') }, /저장하지 않은/);
  await refuse('export_video', { path: '결과.mp4' }, /전체 경로/);
});

await step('저장하고 내보낸다', async () => {
  // 처음 저장할 때는 사용자가 위치를 고른다. 취소하면 저장하지 않는다.
  const choose = (answer) => app.evaluate(({ dialog }, a) => { dialog.showSaveDialog = async () => a; }, answer);
  await choose({ canceled: true });
  await refuse('save_project', {}, /취소/);
  assert.equal((await use('get_project')).unsaved_changes, true);
  await mkdir(f('고른 폴더'));
  await choose({ canceled: false, filePath: f('고른 폴더/작업.efai') });
  assert.equal((await use('save_project')).saved, f('고른 폴더/작업.efai'));
  await choose({ canceled: true }); // 이미 저장한 프로젝트는 다시 묻지 않는다
  await use('seek', { time: 0 });
  assert.equal((await use('save_project')).saved, f('고른 폴더/작업.efai'));
  await choose({ canceled: false, filePath: f('다른 이름.efai') });
  await page.click('#btn-save-as');
  await page.waitForFunction(() => document.getElementById('project-name').textContent === '다른 이름');
  assert.equal((await use('save_project', { path: f('작업') })).saved, f('작업.efai'));
  assert.equal((await use('get_project')).unsaved_changes, false);
  await writeFile(f('결과.mp4'), '덮어쓰면 안 되는 파일');
  const done = await finish(await use('export_video', { path: f('결과.mp4'), short_side: 480, quality: 'small' }));
  assert.equal(done.path, f('결과 (2).mp4'));
  assert.equal(await readFile(f('결과.mp4'), 'utf8'), '덮어쓰면 안 되는 파일');
  const { stdout } = await run(ffprobePath, ['-v', 'error', '-show_entries', 'stream=height:format=duration', '-of', 'json', done.path]);
  const info = JSON.parse(stdout);
  assert.equal(info.streams[0].height, 480);
  near(Number(info.format.duration), (await use('get_project')).duration);
});

if (process.env.E2E_SPEECH) {
  const speech = async (name, url, language, pattern) => {
    execFileSync('curl', ['-fL', '--retry', '3', '-sS', '-o', f(`${name}.wav`), url]);
    // 앞에 3초를 비우고 두 번 이어 붙인다
    await ff('-f', 'lavfi', '-i', 'color=black:s=640x360:r=30', '-i', f(`${name}.wav`), '-filter_complex',
      '[1:a]aresample=48000,adelay=3000:all=1,asplit[a][b];[a][b]concat=n=2:v=0:a=1[s]', '-map', '0:v', '-map', '[s]', '-shortest', '-c:v', 'libx264', '-c:a', 'aac', f(`${name}.mp4`));
    const { clips } = await use('get_project');
    await use('delete_items', { ids: clips.map((c) => c.id) });
    await use('import_media', { paths: [f(`${name}.mp4`)] });
    // 앞 1초를 잘라 시간이 맞게 옮겨지는지 본다
    await use('cut_ranges', { ranges: [{ start: 0, end: 1 }] });
    const started = Date.now();
    const r = await finish(await use('transcribe', { language, add_subtitles: true, replace_existing: true }));
    console.log(`   ${((Date.now() - started) / 1000).toFixed(0)}초\n${r.transcript}`);
    const cache = path.join(userData, 'media-cache');
    const files = (await readdir(cache)).filter((n) => n.endsWith('.json'));
    const ages = await Promise.all(files.map(async (n) => (await stat(path.join(cache, n))).mtimeMs));
    const words = JSON.parse(await readFile(path.join(cache, files[ages.indexOf(Math.max(...ages))]), 'utf8'));
    console.log(`   낱말: ${words.map((w) => `${w.start.toFixed(2)}${w.text}`).join(' ')}`);
    assert.match(r.transcript.replace(/\[[^\]]*\]\s*/g, ' '), pattern);
    const p = await use('get_project');
    assert.equal(p.subtitle_count, r.count);
    // 같은 말이 두 번 나오므로 뒤쪽 자막은 앞쪽을 한 바퀴만큼 민 것과 같아야 하고, 사이의 조용한 3초에는 자막이 없어야 한다.
    const { stdout } = await run(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f(`${name}.wav`)]);
    const spoken = Number(stdout);
    const lap = spoken + 3;
    const half = p.subtitles.length / 2;
    assert.ok(Number.isInteger(half), '두 번 말한 만큼 인식해야 해요');
    p.subtitles.forEach((s, i) => {
      const begins = 2 + (i < half ? 0 : lap);
      assert.ok(s.start > begins - 0.1 && s.end < begins + spoken + 0.4, `조용한 곳에 자막이 있어요: ${s.start}~${s.end}`);
      if (i >= half) near(s.start, p.subtitles[i - half].start + lap, 0.4);
    });
    const again = await use('transcribe', { language });
    assert.equal(again.status, 'done');
    await use('seek', { time: p.subtitles[0].start + 0.1 });
    await page.screenshot({ path: f(`4-speech-${name}.png`) });
  };
  await step('영어 음성 인식 자막', () => speech('jfk', 'https://raw.githubusercontent.com/ggml-org/whisper.cpp/v1.9.2/samples/jfk.wav', 'en', /country/i));
  await step('한국어 음성 인식 자막', () => speech('ko', 'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/test_wavs/ko.wav', 'ko', /[가-힣]{2,}/));
  await use('save_project');
}

assert.deepEqual(problems, []);

await step('편집기가 꺼져 있으면 켜서 이어 간다', async () => {
  // AI 앱이 연결된 채로 창을 닫아도 오류 없이 끝나야 한다.
  assert.equal((await use('get_project')).unsaved_changes, false);
  const crash = f('crash.txt');
  await app.evaluate((_e, file) => {
    process.on('uncaughtException', (e) => process.getBuiltinModule('node:fs').writeFileSync(file, e.stack));
  }, crash);
  const closed = app.waitForEvent('close', { timeout: 20000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await closed;
  assert.ok(!existsSync(crash), existsSync(crash) && await readFile(crash, 'utf8'));
  app = null;
  page = null;
  await new Promise((r) => { setTimeout(r, 1500); });
  const p = await use('get_project');
  assert.equal(p.clips.length, 0);
  await client.close();
  // 다른 AI 앱에 붙여 넣는 설정처럼 편집기 실행 파일로 연결 프로그램을 돌린다.
  if (installed) client = await connect(installed, [path.join(resources, 'server.mjs')], { ELECTRON_RUN_AS_NODE: '1' });
  else client = await claude();
  assert.equal((await use('open_project', { path: f('작업.efai') })).file, f('작업.efai'));
  const { pid } = JSON.parse(await readFile(path.join(userData, 'ai-bridge.json'), 'utf8'));
  process.kill(pid);
  await client.close();
});
assert.ok(existsSync(f('작업.efai')));
console.log('모두 통과');
process.exit(0);

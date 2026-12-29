// 가짜 whisper-cli로 GPU가 잘 될 때, 도중에 죽을 때, 엉뚱하게 옮길 때를 시험한다.
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dir = await mkdtemp(path.join(os.tmpdir(), 'efai-speech-'));
test.after(() => rm(dir, { recursive: true, force: true }));
const FAKE = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const modes = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'modes.json'))}));
const gpu = !args.includes('-ng');
if (args[0] === '--version') {
  modes.forEach((m, i) => console.error('ggml_vulkan: ' + i + ' = ' + m.name + ' (Driver (R)) | uma: ' + m.uma + ' | fp16: 1'));
  process.exit(0);
}
const mode = gpu ? modes[Number(args[args.indexOf('-dev') + 1])] : { name: 'CPU' };
if (gpu) console.error('whisper_backend_init_gpu: using Vulkan0 backend');
const files = args.filter((_, i) => args[i - 1] === '-of');
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls.txt'))}, mode.name + ' ' + files.map((f) => f.split('/').pop()).join(',') + '\\n');
for (const [i, f] of files.entries()) {
  if (mode.dieAt === i && !f.endsWith('check')) process.exit(3);
  const text = f.endsWith('check') && !mode.garbage ? ' ask what your country can do for you' : ' ' + mode.name;
  console.error('progress = 100%');
  fs.writeFileSync(f + '.json', JSON.stringify({ transcription: [{ text }] }));
  console.error('output_json: saving output to ' + f);
}
`;
for (const d of ['cpu', 'gpu']) {
  await mkdir(path.join(dir, d));
  await writeFile(path.join(dir, d, 'whisper-cli'), FAKE);
  await chmod(path.join(dir, d, 'whisper-cli'), 0o755);
  await writeFile(path.join(dir, d, 'jfk.wav'), '');
}
process.env.EDITOR_WHISPER_DIR = path.join(dir, 'cpu');
process.env.EDITOR_WHISPER_GPU_DIR = path.join(dir, 'gpu');
const { parseDevices, recognize } = await import('../src/main/speech.js');

async function go(modes) {
  await writeFile(path.join(dir, 'modes.json'), JSON.stringify(modes));
  await writeFile(path.join(dir, 'calls.txt'), '');
  await rm(path.join(dir, 'job'), { recursive: true, force: true });
  await mkdir(path.join(dir, 'job'));
  const chunks = [0, 1, 2].map((id) => ({ id, start: id * 10, end: id * 10 + 5 }));
  const seen = [];
  await recognize(chunks, { rel: 'job', language: 'ko', modelDir: dir, onProgress: (p) => seen.push(p) });
  const ratios = seen.map((p) => p.ratio);
  assert.deepEqual(ratios, [...ratios].sort((a, b) => a - b), '진행률이 뒤로 가지 않아야 해요');
  assert.equal(ratios.at(-1), 1);
  return {
    by: chunks.map((c) => c.json.transcription[0].text.trim()), device: seen.at(-1).device,
    calls: (await readFile(path.join(dir, 'calls.txt'), 'utf8')).trim().split('\n'),
  };
}
const options = { skip: process.platform === 'win32' && '가짜 실행 파일은 윈도우에서 돌지 않는다' };

test('외장 그래픽카드를 내장보다 먼저 쓴다', () => {
  const text = `ggml_vulkan: Found 2 Vulkan devices:
ggml_vulkan: 0 = Intel(R) Arc(TM) 130V GPU (16GB) (Intel Corporation) | uma: 1 | fp16: 1 | matrix cores: KHR_coopmat
ggml_vulkan: 1 = NVIDIA GeForce RTX 2070 (NVIDIA) | uma: 0 | fp16: 1 | matrix cores: none\r
load_backend: loaded Vulkan backend`;
  assert.deepEqual(parseDevices(text), [
    { name: 'NVIDIA GeForce RTX 2070', index: 1, shared: false },
    { name: 'Intel(R) Arc(TM) 130V GPU (16GB)', index: 0, shared: true },
  ]);
  assert.deepEqual(parseDevices('ggml_vulkan: No devices found.\n'), []);
});

test('GPU는 한 번 시험한 뒤 쓴다', options, async () => {
  const modes = [{ name: 'Arc', uma: 1 }, { name: 'RTX', uma: 0 }];
  assert.deepEqual(await go(modes), { by: ['RTX', 'RTX', 'RTX'], device: 'RTX', calls: ['RTX check', 'RTX 0,1,2'] });
  assert.deepEqual((await go(modes)).calls, ['RTX 0,1,2']);
});

test('GPU가 도중에 죽으면 남은 것만 다음 장치로 한다', options, async () => {
  const r = await go([{ name: 'A', uma: 0, dieAt: 1 }, { name: 'B', uma: 1, dieAt: 1 }]);
  assert.deepEqual(r, { by: ['A', 'B', 'CPU'], device: 'CPU', calls: ['A check', 'A 0,1,2', 'B check', 'B 1,2', 'CPU 2'] });
});

test('엉뚱하게 옮기는 GPU는 쓰지 않는다', options, async () => {
  const modes = [{ name: 'Bad', uma: 0, garbage: true }];
  assert.deepEqual((await go(modes)).calls, ['Bad check', 'CPU 0,1,2']);
  assert.deepEqual((await go(modes)).calls, ['CPU 0,1,2']);
});

test('GPU가 없으면 CPU로 한다', options, async () => {
  assert.deepEqual((await go([])).calls, ['CPU 0,1,2']);
});

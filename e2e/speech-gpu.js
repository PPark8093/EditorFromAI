// GPU 경로를 소프트웨어 Vulkan(Mesa lavapipe)으로 끝까지 돌려 본다. GPU 없는 빌드 서버에서도 실제 부품이 맞물리는지 확인한다.
// 느리므로 작은 모델을 쓴다. 실제 GPU가 있는 PC에서는 그 GPU를 쓴다. 사용법: node e2e/speech-gpu.js
import assert from 'node:assert/strict';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, MODEL, transcribe } from '../src/main/speech.js';

Object.assign(MODEL, {
  file: 'ggml-tiny-q5_1.bin', dtw: 'tiny', sha1: '2827a03e495b1ed3048ef28a6a4620537db4ee51',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny-q5_1.bin',
});
LIMITS.stall = 10 * 60000; // CPU로 흉내 내면 GPU보다 훨씬 느리다
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'e2e', 'out-gpu');
await rm(out, { recursive: true, force: true });
const file = path.join(root, 'vendor', `whisper-${process.platform}`, 'jfk.wav');
await stat(file);

const devices = new Set();
const started = Date.now();
const words = await transcribe({ path: file, duration: 11 }, { from: 0, to: 11, language: 'en' }, {
  modelDir: path.join(out, 'models'), cacheDir: path.join(out, 'cache'), log: console.log,
  onProgress: (p) => p.device && devices.add(p.device),
});
const said = words.map((w) => w.text).join('');
console.log(`${[...devices]}: ${((Date.now() - started) / 1000).toFixed(1)}초\n${said}`);
assert.match(said, /country can do for you/i);
assert.ok(devices.size === 1 && !devices.has('CPU'), `GPU로 처리해야 해요: ${[...devices]}`);
console.log('통과');

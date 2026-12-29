// 고정한 버전의 whisper.cpp를 내려받아 vendor/에 푼다. 사용법: node scripts/fetch-whisper.js [win32|linux]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = 'v1.9.2';
const BUILDS = {
  win32: { file: 'whisper-bin-x64.zip', sha256: '49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a', keep: /^(whisper-cli\.exe|whisper-vad-speech-segments\.exe|whisper\.dll|ggml.*\.dll)$/ },
  linux: { file: 'whisper-bin-ubuntu-x64.tar.gz', sha256: '46811a3ecf584307480a220b9ef5ff81b7b22dc41577cbc274ce3afc61f753b1', keep: /^(whisper-cli|whisper-vad-speech-segments|libwhisper\.so.*|libggml.*)$/ },
};
// 말이 있는 부분만 골라내는 작은 모델. 이름과 달리 실제로 쓰는 모델이다.
const VAD = { source: 'for-tests-silero-v6.2.0-ggml.bin', file: 'ggml-silero-v6.2.0.bin', sha256: '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987' };

const platform = process.argv[2] ?? process.platform;
const build = BUILDS[platform];
if (!build) throw new Error(`지원하지 않는 플랫폼: ${platform}`);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'vendor', `whisper-${platform}`);
const marker = path.join(target, `.3-${build.sha256}`);
if (existsSync(marker)) {
  console.log(`whisper.cpp 준비됨: ${target}`);
  process.exit(0);
}

const temp = await mkdtemp(path.join(os.tmpdir(), 'whisper-'));
async function download(url, name, sha256) {
  console.log(`내려받는 중: ${url}`);
  const file = path.join(temp, name);
  execFileSync('curl', ['-fL', '--retry', '3', '-sS', '-o', file, url], { stdio: 'inherit' });
  const actual = createHash('sha256').update(await readFile(file)).digest('hex');
  if (actual !== sha256) throw new Error(`체크섬이 달라요: ${actual}`);
  return file;
}
try {
  const archive = await download(`https://github.com/ggml-org/whisper.cpp/releases/download/${VERSION}/${build.file}`, build.file, build.sha256);
  const vad = await download(`https://raw.githubusercontent.com/ggml-org/whisper.cpp/${VERSION}/models/${VAD.source}`, VAD.file, VAD.sha256);
  const license = await download(`https://raw.githubusercontent.com/ggml-org/whisper.cpp/${VERSION}/LICENSE`, 'LICENSE', '94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d');
  const sample = await download(`https://raw.githubusercontent.com/ggml-org/whisper.cpp/${VERSION}/samples/jfk.wav`, 'jfk.wav', '59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e');
  const unpacked = path.join(temp, 'out');
  await mkdir(unpacked);
  if (build.file.endsWith('.zip') && process.platform !== 'win32') execFileSync('unzip', ['-q', archive, '-d', unpacked]);
  else {
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    execFileSync(tar, ['-xf', archive, '-C', unpacked]);
  }
  const source = path.join(unpacked, (await readdir(unpacked))[0]);
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const f of await readdir(source)) {
    if (build.keep.test(f)) await cp(path.join(source, f), path.join(target, f), { verbatimSymlinks: true });
  }
  await cp(vad, path.join(target, VAD.file));
  await cp(sample, path.join(target, 'jfk.wav')); // GPU가 제대로 인식하는지 시험할 때 쓰는 녹음
  await cp(license, path.join(target, 'LICENSE.txt'));
  await writeFile(marker, '');
  console.log(`whisper.cpp 준비됨: ${target}`);
} finally {
  await rm(temp, { recursive: true, force: true });
}

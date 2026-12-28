// 고정한 버전의 FFmpeg를 내려받아 vendor/에 푼다. 사용법: node scripts/fetch-ffmpeg.js [win32|linux]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG = 'autobuild-2026-11-30-12-45';
const NAME = 'ffmpeg-n8.1.3-1018-g945159fc5b';
const BUILDS = {
  win32: { file: `${NAME}-win64-gpl-shared-8.1.zip`, sha256: 'c857d67074b27ebbe31f22aaffea840dbf471d199c141b7fa89f1f18c28c4022' },
  linux: { file: `${NAME}-linux64-gpl-shared-8.1.tar.xz`, sha256: 'e74164b65c9ea1487ace76af2c1ff7b3b1476bd4d62bd584b0fd986e0a8f3222' },
};

const platform = process.argv[2] ?? process.platform;
const build = BUILDS[platform];
if (!build) throw new Error(`지원하지 않는 플랫폼: ${platform}`);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'vendor', `ffmpeg-${platform}`);
const marker = path.join(target, `.${build.sha256}`);
if (existsSync(marker)) {
  console.log(`FFmpeg 준비됨: ${target}`);
  process.exit(0);
}

const url = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${TAG}/${build.file}`;
console.log(`내려받는 중: ${url}`);
const temp = await mkdtemp(path.join(os.tmpdir(), 'ffmpeg-'));
try {
  const archive = path.join(temp, build.file);
  // 프록시와 리디렉션 처리를 맡기려고 curl을 쓴다. 윈도우 10부터 기본으로 들어 있다.
  execFileSync('curl', ['-fL', '--retry', '3', '-sS', '-o', archive, url], { stdio: 'inherit' });
  const actual = createHash('sha256').update(await readFile(archive)).digest('hex');
  if (actual !== build.sha256) throw new Error(`체크섬이 달라요: ${actual}`);

  const unpacked = path.join(temp, 'out');
  await mkdir(unpacked);
  if (build.file.endsWith('.zip') && process.platform !== 'win32') execFileSync('unzip', ['-q', archive, '-d', unpacked]);
  else {
    // 윈도우 기본 tar(bsdtar)는 zip도 푼다. Git에 든 tar는 zip을 못 풀어서 경로를 지정한다.
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    execFileSync(tar, ['-xf', archive, '-C', unpacked]);
  }
  const source = path.join(unpacked, (await readdir(unpacked))[0]);

  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  if (platform === 'win32') {
    for (const f of await readdir(path.join(source, 'bin'))) {
      if (!/^ffplay/.test(f)) await cp(path.join(source, 'bin', f), path.join(target, f));
    }
  } else {
    await cp(path.join(source, 'bin'), path.join(target, 'bin'), { recursive: true });
    await cp(path.join(source, 'lib'), path.join(target, 'lib'), { recursive: true, verbatimSymlinks: true });
  }
  await cp(path.join(source, 'LICENSE.txt'), path.join(target, 'LICENSE.txt'));
  await writeFile(marker, '');
  console.log(`FFmpeg 준비됨: ${target}`);
} finally {
  await rm(temp, { recursive: true, force: true });
}

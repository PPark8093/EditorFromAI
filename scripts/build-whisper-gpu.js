// whisper.cpp가 그래픽카드(NVIDIA, 인텔, AMD)를 쓰게 하는 Vulkan 부품을 만들고, fetch-whisper.js가 받은 파일과 함께 따로 폴더를 만든다.
// 공식 배포본에는 이 부품이 없어서 같은 버전의 소스로 직접 빌드한다. CMake, C++ 컴파일러, Vulkan SDK가 필요하다.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMIT = '306c88f4d1286aec1bf96e544632897886af5501'; // v1.9.2. fetch-whisper.js의 VERSION과 같아야 한다
const win = process.platform === 'win32';
const name = win ? 'ggml-vulkan.dll' : 'libggml-vulkan.so';
const vendor = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'vendor');
const source = path.join(vendor, `whisper-${process.platform}`);
const target = path.join(vendor, `whisper-gpu-${process.platform}`);
const built = path.join(vendor, 'vulkan', COMMIT, name);

if (!existsSync(source)) throw new Error('npm run whisper를 먼저 실행해 주세요.');
if (!existsSync(built)) {
  if (win && !process.env.VULKAN_SDK) throw new Error('Vulkan SDK가 필요해요: https://vulkan.lunarg.com');
  const temp = await mkdtemp(path.join(os.tmpdir(), 'wgpu-'));
  const sh = (cmd, ...args) => execFileSync(cmd, args, { cwd: temp, stdio: 'inherit' });
  try {
    sh('git', 'init', '-q');
    sh('git', 'fetch', '-q', '--depth', '1', 'https://github.com/ggml-org/whisper.cpp', COMMIT);
    sh('git', 'checkout', '-q', 'FETCH_HEAD');
    sh('cmake', '-S', '.', '-B', 'build', '-DCMAKE_BUILD_TYPE=Release', '-DBUILD_SHARED_LIBS=ON', '-DGGML_NATIVE=OFF', '-DGGML_CPU=OFF',
      '-DGGML_BACKEND_DL=ON', '-DGGML_VULKAN=ON', '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_EXAMPLES=OFF',
      '-DCMAKE_INSTALL_RPATH=$ORIGIN', '-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON',
      ...(win ? [`-DCMAKE_PREFIX_PATH=${process.env.VULKAN_SDK.replaceAll('\\', '/')}`] : []));
    sh('cmake', '--build', 'build', '--config', 'Release', '--target', 'ggml-vulkan', '--parallel', String(os.availableParallelism()));
    await mkdir(path.dirname(built), { recursive: true });
    await copyFile([
      path.join(temp, 'build', 'bin', 'Release', name), path.join(temp, 'build', 'bin', name), path.join(temp, 'build', 'ggml', 'src', 'ggml-vulkan', name),
    ].find(existsSync), built);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}
await rm(target, { recursive: true, force: true });
await cp(source, target, { recursive: true, verbatimSymlinks: true });
await copyFile(built, path.join(target, name));
console.log(`음성 인식 GPU 부품 준비됨: ${target}`);

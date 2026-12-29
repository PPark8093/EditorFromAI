// FFmpeg 실행 파일을 찾고 실행하는 공통 함수

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const exe = process.platform === 'win32' ? '.exe' : '';

function locate(name) {
  const candidates = [
    process.env.EDITOR_FFMPEG_DIR && path.join(process.env.EDITOR_FFMPEG_DIR, name + exe),
    process.resourcesPath && path.join(process.resourcesPath, 'ffmpeg', name + exe),
    path.join(root, 'vendor', `ffmpeg-${process.platform}`, name + exe),
    path.join(root, 'vendor', `ffmpeg-${process.platform}`, 'bin', name + exe),
  ];
  return candidates.find((p) => p && existsSync(p)) ?? name;
}

export const ffmpegPath = locate('ffmpeg');
export const ffprobePath = locate('ffprobe');

const running = new Set();

export function spawnTool(file, args, options = {}) {
  const child = spawn(file, args, { windowsHide: true, ...options });
  running.add(child);
  const forget = () => running.delete(child);
  child.on('close', forget);
  child.on('error', forget);
  return child;
}

export function killAll() {
  for (const child of running) child.kill('SIGKILL');
}

export class ToolError extends Error {
  constructor(message, log) {
    super(message);
    this.name = 'ToolError';
    this.log = log;
  }
}

/** 끝까지 실행하고 표준 출력을 돌려준다. onData를 주면 모으지 않고 넘겨준다. stall(ms) 동안 아무 출력이 없으면 멈춘다. */
export function run(file, args, { signal, onData, onError, timeout, stall, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnTool(file, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd });
    const chunks = [];
    let err = '';
    const abort = () => child.kill('SIGKILL');
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = timeout && setTimeout(abort, timeout);
    let quiet = stall && setTimeout(abort, stall);
    const heard = () => {
      if (!stall) return;
      clearTimeout(quiet);
      quiet = setTimeout(abort, stall);
    };
    child.stdout.on('data', (c) => {
      heard();
      if (onData) onData(c);
      else chunks.push(c);
    });
    child.stderr.on('data', (c) => {
      heard();
      err = (err + c).slice(-20000);
      onError?.(c);
    });
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(quiet);
      signal?.removeEventListener('abort', abort);
    };
    child.on('error', (e) => {
      finish();
      reject(new ToolError(e.code === 'ENOENT' ? `${path.basename(file)}을(를) 찾을 수 없어요.` : e.message, String(e)));
    });
    child.on('close', (code) => {
      finish();
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve({ stdout: Buffer.concat(chunks), stderr: err });
      else reject(new ToolError(`${path.basename(file, '.exe')} 오류 (코드 ${code})`, err));
    });
  });
}

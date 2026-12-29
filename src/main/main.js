import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, net, powerSaveBlocker, protocol, session, shell } from 'electron';
import { createReadStream, existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { probeEncoders } from './encoderProbe.js';
import { exportVideo } from './exporter.js';
import { killAll } from './ffmpeg.js';
import { AUDIO_EXT, IMAGE_EXT, VIDEO_EXT, frames, peaks, probe, proxy, thumbnails } from './media.js';
import { findMediaFiles, freePath } from './files.js';
import { startAiBridge } from './aiBridge.js';
import { transcribe } from './speech.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT_FILTER = [{ name: 'EditorFromAI 프로젝트', extensions: ['efai'] }];

if (process.env.EDITOR_USER_DATA) app.setPath('userData', process.env.EDITOR_USER_DATA);

const cacheDir = () => path.join(app.getPath('userData'), 'media-cache');
const recoveryFile = () => path.join(app.getPath('userData'), 'recovery.json');
const logFile = () => path.join(app.getPath('userData'), 'export.log');

let win = null;
let openOnReady = findProjectArg(process.argv);
let forceClose = false;

function findProjectArg(argv) {
  return argv.slice(1).find((a) => a.toLowerCase().endsWith('.efai') && existsSync(a)) ?? null;
}

// ---------------------------------------------------------------- 로컬 파일 프로토콜

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);

const MIME = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  woff2: 'font/woff2', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac',
  ogg: 'audio/ogg', opus: 'audio/ogg',
};
const mimeOf = (p) => MIME[path.extname(p).slice(1).toLowerCase()] ?? 'application/octet-stream';

// 화면 쪽에서 열 수 있는 파일은 사용자가 불러온 것과 우리가 만든 캐시뿐이다.
const allowed = new Set();
function mediaUrl(file) {
  allowed.add(file);
  return `media://file/${encodeURIComponent(file)}`;
}

async function serveApp(request) {
  const rel = decodeURIComponent(new URL(request.url).pathname);
  const file = path.normalize(path.join(SRC, rel));
  if (!file.startsWith(SRC + path.sep)) return new Response(null, { status: 403 });
  try {
    return new Response(await readFile(file), { headers: { 'content-type': mimeOf(file) } });
  } catch {
    return new Response(null, { status: 404 });
  }
}

async function serveMedia(request) {
  const file = decodeURIComponent(new URL(request.url).pathname.slice(1));
  if (!allowed.has(file)) return new Response(null, { status: 403 });
  let size;
  try {
    ({ size } = await stat(file));
  } catch {
    return new Response(null, { status: 404 });
  }
  const headers = {
    'content-type': mimeOf(file),
    'accept-ranges': 'bytes',
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  };
  let start = 0;
  let end = size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') ?? '');
  if (range) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else if (range[2]) start = Math.max(0, size - Number(range[2]));
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } });
    }
    headers['content-range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['content-length'] = String(Math.max(0, end - start + 1));
  const stream = createReadStream(file, { start, end, highWaterMark: 1 << 20 });
  stream.on('error', () => {});
  return new Response(Readable.toWeb(stream), { status: range ? 206 : 200, headers });
}

// ---------------------------------------------------------------- 창

const sendToWindow = (channel, payload) => win?.webContents.send(channel, payload);

/** 다른 앱을 쓰는 중이어도 답할 창이 보이게 한다. */
function bringToFront() {
  if (win.isMinimized()) win.restore();
  win.setAlwaysOnTop(true);
  win.focus();
  win.setAlwaysOnTop(false);
  if (!win.isFocused()) win.flashFrame(true);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#16181d',
    title: 'EditorFromAI',
    show: false,
    webPreferences: {
      preload: path.join(SRC, 'preload', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  Menu.setApplicationMenu(null);
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  win.on('close', (e) => {
    if (forceClose) return;
    e.preventDefault();
    win.webContents.send('close-request');
  });
  // 창이 닫힌 뒤에도 AI 연결이나 작업이 끝나면서 알림을 보내려 할 수 있다.
  win.on('closed', () => {
    win = null;
  });
  win.loadURL('app://editor/renderer/index.html');
}

if (!process.env.EDITOR_USER_DATA && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    const file = findProjectArg(argv);
    if (file) win.webContents.send('open-file', file);
  });
  app.whenReady().then(() => {
    protocol.handle('app', serveApp);
    protocol.handle('media', serveMedia);
    // 글꼴 목록만 허용하고 나머지 권한은 모두 막는다.
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'local-fonts'));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'local-fonts');
    createWindow();
    bridgeStarted = initAi().catch((e) => console.warn('AI bridge', e));
  });
}
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  bridge?.close();
  killAll();
});

// ---------------------------------------------------------------- IPC

/** 오류를 화면에 보여줄 수 있는 형태로 돌려준다. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      return { ok: true, value: await fn(...args) };
    } catch (e) {
      const cancelled = e?.name === 'AbortError';
      return { ok: false, cancelled, message: friendly(e), detail: e?.log ?? e?.stack ?? String(e) };
    }
  });
}

function friendly(e) {
  const text = `${e?.code ?? ''} ${e?.log ?? ''}`;
  if (/ENOSPC|No space left/i.test(text)) return '저장 공간이 부족해요. 디스크를 비우고 다시 시도해 주세요.';
  if (/EACCES|EPERM|Permission denied/i.test(text)) return '이 위치에 저장할 권한이 없어요. 다른 폴더를 골라 주세요.';
  if (/EBUSY/i.test(text)) return '파일을 다른 프로그램에서 쓰고 있어요. 닫고 다시 시도해 주세요.';
  if (e?.code === 'ENOENT') return '파일을 찾을 수 없어요.';
  return e?.message ?? String(e);
}

handle('app:init', async () => {
  const recovery = await readFile(recoveryFile(), 'utf8').catch(() => null);
  const file = openOnReady;
  openOnReady = null;
  return { recovery: recovery && JSON.parse(recovery), openFile: file, version: app.getVersion() };
});

handle('dialog:import', async () => {
  const all = [...VIDEO_EXT, ...AUDIO_EXT, ...IMAGE_EXT];
  const r = await dialog.showOpenDialog(win, {
    title: '미디어 불러오기',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '영상, 음악, 사진', extensions: all },
      { name: '모든 파일', extensions: ['*'] },
    ],
  });
  return r.canceled ? [] : r.filePaths;
});

handle('dialog:relink', async (name) => {
  const r = await dialog.showOpenDialog(win, { title: `"${name}" 파일 찾기`, properties: ['openFile'] });
  return r.canceled ? null : r.filePaths[0];
});

handle('media:probe', async (file) => describe(await probe(file)));
/** 저장된 프로젝트의 미디어를 다시 연결한다. */
handle('media:attach', async (media) => (existsSync(media.path) ? describe(media) : null));
const describe = (media) => ({ media, url: mediaUrl(media.path) });

handle('media:thumbnails', async (media) => {
  const t = await thumbnails(cacheDir(), media);
  return { ...t, url: mediaUrl(t.file) };
});
handle('media:peaks', (media) => peaks(cacheDir(), media));
handle('media:proxy', async (media) => {
  const onProgress = (ratio) => sendToWindow('proxy-progress', { id: media.id, ratio });
  return mediaUrl(await proxy(cacheDir(), media, { onProgress }));
});

/** 저장하다 꺼져도 기존 파일이 망가지지 않게 임시 파일을 거친다. */
async function safeWrite(file, data) {
  const temp = `${file}.tmp`;
  await writeFile(temp, data);
  await rename(temp, file);
}

handle('project:open', async (given) => {
  let file = given;
  if (!file) {
    const r = await dialog.showOpenDialog(win, { title: '프로젝트 열기', properties: ['openFile'], filters: PROJECT_FILTER });
    if (r.canceled) return null;
    [file] = r.filePaths;
  }
  let data;
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e instanceof SyntaxError) throw new Error('프로젝트 파일이 손상됐어요.');
    throw e;
  }
  return { file, data };
});

handle('project:save', async (project, given, { name, near, front } = {}) => {
  let file = given;
  if (!file) {
    if (front) bringToFront();
    const r = await dialog.showSaveDialog(win, {
      title: '프로젝트를 저장할 위치', defaultPath: near ?? path.join(app.getPath('documents'), `${name || '새 프로젝트'}.efai`), filters: PROJECT_FILTER,
    });
    if (r.canceled) return null;
    file = r.filePath.toLowerCase().endsWith('.efai') ? r.filePath : `${r.filePath}.efai`;
  }
  await safeWrite(file, JSON.stringify(project, null, 1));
  return file;
});

handle('project:autosave', async (state) => {
  if (state) await safeWrite(recoveryFile(), JSON.stringify(state));
  else await rm(recoveryFile(), { force: true });
});

handle('srt:open', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '자막 파일 불러오기', properties: ['openFile'], filters: [{ name: '자막 파일', extensions: ['srt', 'vtt'] }],
  });
  if (r.canceled) return null;
  const buf = await readFile(r.filePaths[0]);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    // 오래된 한국어 자막 파일은 대부분 CP949로 저장돼 있다.
    return new TextDecoder('euc-kr').decode(buf);
  }
});

handle('srt:save', async (text, suggested) => {
  const r = await dialog.showSaveDialog(win, {
    title: '자막 파일로 저장', defaultPath: path.join(app.getPath('documents'), `${suggested || '자막'}.srt`), filters: [{ name: '자막 파일', extensions: ['srt'] }],
  });
  if (r.canceled) return null;
  await safeWrite(r.filePath, `\uFEFF${text}`);
  return r.filePath;
});

handle('dialog:confirm', async ({ message, detail, buttons, cancelId }) => {
  const r = await dialog.showMessageBox(win, {
    type: 'question', message, detail, buttons, cancelId, defaultId: 0, noLink: true, title: 'EditorFromAI',
  });
  return r.response;
});

handle('window:title', (title) => win?.setTitle(title));
handle('window:close', () => {
  forceClose = true;
  win?.close();
});

// ---------------------------------------------------------------- 내보내기

let job = null;

handle('encoders:list', async (refresh) => {
  const found = await probeEncoders({ refresh });
  return found.map(({ log, ...rest }) => rest);
});

handle('export:choose', async (suggested) => {
  const r = await dialog.showSaveDialog(win, {
    title: '내보낼 위치', defaultPath: path.join(app.getPath('videos'), `${suggested || '내 영상'}.mp4`), filters: [{ name: 'MP4 영상', extensions: ['mp4'] }],
  });
  if (r.canceled) return null;
  return r.filePath.toLowerCase().endsWith('.mp4') ? r.filePath : `${r.filePath}.mp4`;
});

handle('export:begin', async () => {
  if (job) throw new Error('이미 내보내는 중이에요.');
  job = { dir: await mkdtemp(path.join(os.tmpdir(), 'efai-export-')), controller: new AbortController() };
});

/** 자막 그림과 정규화한 사진을 받는다. */
handle('export:asset', async (name, bytes) => {
  if (!job) throw new Error('내보내기가 시작되지 않았어요.');
  await writeFile(path.join(job.dir, path.basename(name)), Buffer.from(bytes));
});

handle('export:run', async ({ project, settings, output, overlay, images }) => {
  if (!job) throw new Error('내보내기가 시작되지 않았어요.');
  const { controller, dir } = job;
  const { signal } = controller;
  const blocker = powerSaveBlocker.start('prevent-app-suspension');
  await mkdir(path.dirname(logFile()), { recursive: true });
  const lines = [];
  const log = (line) => lines.push(line);
  log(`EditorFromAI ${app.getVersion()} ${os.release()} ${new Date().toISOString()}`);
  log(JSON.stringify(settings));
  const onProgress = (p) => {
    sendToWindow('export-progress', p);
    win?.setProgressBar(p.stage === 'video' ? p.ratio : 2);
  };
  try {
    const encoders = await probeEncoders();
    const enc = encoders.find((e) => e.codec === settings.codec && e.backend === settings.backend);
    const full = { ...settings, deviceArgs: enc?.deviceArgs ?? [], qsvCqp: enc?.qsvCqp ?? false };
    for (const e of encoders) log(`${e.codec} ${e.backend}: ${e.ok ? `ok ${e.deviceArgs.join(' ')}${e.qsvCqp ? ' cqp' : ''}` : e.log ?? e.reason}`);
    const attempt = (s) => exportVideo({ project, settings: s, output, jobDir: dir, overlay, images }, { signal, onProgress, log });
    let result;
    try {
      result = await attempt(full);
    } catch (e) {
      if (signal.aborted || !full.hwDecode) throw e;
      // GPU 디코딩은 영상 형식에 따라 실패할 수 있어 CPU 디코딩으로 한 번 더 해본다.
      log(`hardware decode failed, retrying: ${e.log ?? e}`);
      result = await attempt({ ...full, hwDecode: false });
    }
    log(`done: ${JSON.stringify(result)}`);
    return { ...result, size: (await stat(output)).size };
  } catch (e) {
    log(`failed: ${e.message}\n${e.log ?? e.stack}`);
    throw e;
  } finally {
    powerSaveBlocker.stop(blocker);
    win?.setProgressBar(-1);
    await writeFile(logFile(), `${lines.join('\n')}\n`).catch(() => {});
  }
});

handle('export:end', async () => {
  const done = job;
  job = null;
  if (done) await rm(done.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
handle('export:cancel', () => job?.controller.abort());
handle('export:reveal', (file) => shell.showItemInFolder(file));
handle('export:play', (file) => shell.openPath(file));
handle('export:log', () => shell.openPath(logFile()));
handle('log:renderer', (text) => appendFile(path.join(app.getPath('userData'), 'app.log'), `${new Date().toISOString()} ${text}\n`));

// ---------------------------------------------------------------- AI 연결

let bridge = null;
let bridgeStarted = null;
let speech = null;

const aiFiles = () => (app.isPackaged ? path.join(process.resourcesPath, 'claude') : path.resolve(SRC, '..', 'vendor', 'claude'));

async function initAi() {
  bridge = await startAiBridge({
    dir: app.getPath('userData'),
    launch: { command: process.execPath, args: app.isPackaged ? [] : [path.resolve(SRC, '..'), ...process.argv.filter((a) => a === '--no-sandbox')] },
    send: (request) => sendToWindow('ai-request', request),
    onClients: (count) => sendToWindow('ai-clients', count),
  });
}

handle('ai:ready', async () => {
  await bridgeStarted;
  bridge?.ready();
  return bridge?.clients() ?? 0;
});
handle('ai:reply', (id, result) => bridge?.reply(id, result));

/** Claude 앱의 설치 화면을 연다. 연결된 앱이 없으면 파일이 있는 폴더를 보여준다. */
handle('ai:install', async () => {
  const file = path.join(aiFiles(), 'EditorFromAI.mcpb');
  if (!existsSync(file)) throw new Error('연결 파일이 없어요. 편집기를 다시 설치해 주세요.');
  const failed = await shell.openPath(file);
  if (failed) shell.showItemInFolder(file);
  return !failed;
});
handle('ai:folder', () => shell.showItemInFolder(path.join(aiFiles(), 'EditorFromAI.mcpb')));
handle('ai:copy-config', () => clipboard.writeText(JSON.stringify({
  mcpServers: {
    editorfromai: { command: process.execPath, args: [path.join(aiFiles(), 'server.mjs')], env: { ELECTRON_RUN_AS_NODE: '1' } },
  },
}, null, 2)));

handle('ai:find-files', (folder, query) => findMediaFiles({
  folders: folder ? [folder] : ['videos', 'downloads', 'desktop', 'documents', 'music', 'pictures'].map((n) => app.getPath(n)),
  query,
  extensions: [...VIDEO_EXT, ...AUDIO_EXT, ...IMAGE_EXT, 'efai'],
}));
handle('ai:frames', (media, times, longSide) => frames(media, times, longSide));
handle('ai:free-path', (given, kind, name) => freePath(given ?? path.join(app.getPath('videos'), `${name}.${kind}`), kind));

handle('speech:run', async (media, options) => {
  if (speech) throw new Error('이미 음성 인식을 하고 있어요.');
  speech = new AbortController();
  try {
    return await transcribe(media, options, {
      modelDir: path.join(app.getPath('userData'), 'models'),
      cacheDir: cacheDir(),
      signal: speech.signal,
      onProgress: (p) => sendToWindow('speech-progress', p),
      fetcher: (url, init) => net.fetch(url, init),
      log: (text) => appendFile(path.join(app.getPath('userData'), 'speech.log'), `${new Date().toISOString()} ${text.trim().slice(0, 4000)}\n`).catch(() => {}),
    });
  } finally {
    speech = null;
  }
});
handle('speech:cancel', () => speech?.abort());

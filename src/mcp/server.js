// AI 앱이 실행하는 연결 프로그램. 표준 입출력으로 MCP를 말하고, 요청을 켜져 있는 편집기에 전달한다.
// scripts/build-mcp.js가 파일 하나로 묶는다. 표준 출력은 MCP 전용이므로 아무것도 찍지 않는다.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { INSTRUCTIONS, TOOLS } from '../shared/aiTools.js';

const LAUNCH_WAIT = 45000;
const REPLY_WAIT = 180000;

const userData = process.env.EDITOR_USER_DATA ?? path.join(
  process.platform === 'win32'
    ? process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'),
  'EditorFromAI',
);
const readInfo = () => readFile(path.join(userData, 'ai-bridge.json'), 'utf8').then(JSON.parse).catch(() => null);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** 편집기와 이어진 통로. 끊기면 기다리던 요청을 모두 실패로 끝낸다. */
function open({ address, token }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(address);
    const waiting = new Map();
    let buffer = '';
    let serial = 0;
    const link = {
      alive: true,
      call: (tool, args) => new Promise((done, fail) => {
        const id = ++serial;
        const timer = setTimeout(() => {
          waiting.delete(id);
          fail(new Error('편집기가 오래 응답하지 않아요. 편집기 창을 확인해 주세요.'));
        }, REPLY_WAIT);
        waiting.set(id, { done, fail, timer });
        socket.write(`${JSON.stringify({ id, tool, args })}\n`);
      }),
    };
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ token })}\n`));
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (message.hello) resolve(link);
        const w = waiting.get(message.id);
        if (!w) continue;
        waiting.delete(message.id);
        clearTimeout(w.timer);
        if (message.ok) w.done(message.content);
        else w.fail(new Error(message.message));
      }
    });
    socket.on('error', reject);
    socket.on('close', () => {
      link.alive = false;
      reject(new Error('closed'));
      for (const w of waiting.values()) {
        clearTimeout(w.timer);
        w.fail(new Error('편집기가 닫혔어요.'));
      }
    });
  });
}

function launch({ command, args }) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // 윈도우의 Claude 앱은 격리된 환경에서 실행된다. 편집기가 그 환경을 물려받으면 설정이 다른 곳에
  // 저장되므로, 이미 떠 있는 탐색기에 실행을 맡긴다.
  const [file, argv] = process.platform === 'win32' && !args.length ? ['explorer.exe', [command]] : [command, args];
  const child = spawn(file, argv, { detached: true, stdio: 'ignore', env });
  child.on('error', () => {});
  child.unref();
}

let current = null;
let connecting = null;

async function connect() {
  const info = await readInfo();
  if (!info || !existsSync(info.launch.command)) {
    throw new Error('편집기를 찾을 수 없어요. 사용자에게 EditorFromAI를 한 번 실행해 달라고 하세요.');
  }
  const link = await open(info).catch(() => null);
  if (link) return link;
  launch(info.launch);
  const deadline = Date.now() + LAUNCH_WAIT;
  while (Date.now() < deadline) {
    await sleep(500);
    const next = await readInfo();
    const opened = next && await open(next).catch(() => null);
    if (opened) return opened;
  }
  throw new Error('편집기를 켜지 못했어요. 사용자에게 EditorFromAI를 직접 실행해 달라고 하세요.');
}

async function editor() {
  if (current?.alive) return current;
  connecting ??= connect().finally(() => {
    connecting = null;
  });
  current = await connecting;
  return current;
}

async function call(tool, args) {
  try {
    return { content: await (await editor()).call(tool, args) };
  } catch (e) {
    return { content: [{ type: 'text', text: e.message }], isError: true };
  }
}

const handle = serveStdio(() => {
  const server = new McpServer({ name: 'editorfromai', title: 'EditorFromAI', version: process.env.EDITOR_VERSION }, { instructions: INSTRUCTIONS });
  for (const { name, title, description, inputSchema, annotations } of TOOLS) {
    server.registerTool(name, { title, description, inputSchema: fromJsonSchema(inputSchema), annotations }, (args) => call(name, args));
  }
  return server;
});
process.stdin.on('end', () => handle.close().finally(() => process.exit(0)));

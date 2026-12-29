// AI 앱이 실행한 연결 프로그램(src/mcp/server.js)의 요청을 받아 편집 화면에 넘긴다.
// 네트워크 포트를 열지 않고, 이 컴퓨터의 같은 사용자만 읽을 수 있는 파일에 접속 정보를 둔다.

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

export const INFO_FILE = 'ai-bridge.json';
const MAX_LINE = 8 << 20;

/**
 * @param {object} o
 * @param {string} o.dir     접속 정보 파일을 둘 폴더
 * @param {object} o.launch  편집기가 꺼져 있을 때 연결 프로그램이 쓸 실행 정보
 * @param {(request:{id:string,tool:string,args:object})=>void} o.send  편집 화면으로 보내기
 * @param {(count:number)=>void} o.onClients  연결된 AI 앱 수가 바뀔 때
 */
export async function startAiBridge({ dir, launch, send, onClients = () => {} }) {
  const token = randomBytes(24).toString('hex');
  const address = process.platform === 'win32'
    ? `\\\\.\\pipe\\editorfromai-${randomUUID()}`
    : path.join(dir, 'ai.sock');
  const pending = new Map();
  const clients = new Set();
  let ready = null;
  const whenReady = new Promise((resolve) => {
    ready = resolve;
  });

  const authorized = (given) => {
    const a = Buffer.from(String(given ?? ''));
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const server = net.createServer((socket) => {
    let buffer = '';
    let trusted = false;
    const reply = (message) => socket.writable && socket.write(`${JSON.stringify(message)}\n`);
    const onMessage = async (m) => {
      if (!trusted) {
        if (!authorized(m.token)) return socket.destroy();
        trusted = true;
        clients.add(socket);
        onClients(clients.size);
        return reply({ hello: true });
      }
      const waited = await Promise.race([whenReady.then(() => true), new Promise((r) => { setTimeout(r, 30000, false); })]);
      if (!waited) {
        return reply({ id: m.id, ok: false, message: '편집기 창에 답을 기다리는 안내가 떠 있어요. 사용자에게 편집기 창을 확인해 달라고 하세요.' });
      }
      const id = randomUUID();
      pending.set(id, (result) => reply({ ...result, id: m.id }));
      return send({ id, tool: String(m.tool), args: m.args ?? {} });
    };
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return socket.destroy();
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return socket.destroy();
        }
        onMessage(message);
      }
      return undefined;
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (clients.delete(socket)) onClients(clients.size);
    });
  });

  if (process.platform !== 'win32') await rm(address, { force: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, resolve);
  });
  server.on('error', () => {});
  await writeFile(path.join(dir, INFO_FILE), JSON.stringify({ address, token, launch, pid: process.pid }), { mode: 0o600 });

  return {
    ready,
    reply: (id, result) => {
      pending.get(id)?.(result);
      pending.delete(id);
    },
    clients: () => clients.size,
    close: () => {
      for (const c of clients) c.destroy();
      server.close();
    },
  };
}

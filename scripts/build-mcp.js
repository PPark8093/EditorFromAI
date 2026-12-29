// Claude 앱에 설치하는 연결 파일(vendor/claude/EditorFromAI.mcpb)을 만든다.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { TOOLS } from '../src/shared/aiTools.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'vendor', 'claude');
const bundle = path.join(out, 'bundle');
const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

await rm(out, { recursive: true, force: true });
await mkdir(path.join(bundle, 'server'), { recursive: true });
await build({
  entryPoints: [path.join(root, 'src', 'mcp', 'server.js')],
  outfile: path.join(bundle, 'server', 'index.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node20', charset: 'utf8', legalComments: 'inline',
  define: { 'process.env.EDITOR_VERSION': JSON.stringify(version) },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
await cp(path.join(root, 'build', 'icon.png'), path.join(bundle, 'icon.png'));
await writeFile(path.join(bundle, 'manifest.json'), JSON.stringify({
  manifest_version: '0.3',
  name: 'editorfromai',
  display_name: 'EditorFromAI 영상 편집기',
  version,
  description: '내 PC의 EditorFromAI에 열린 영상을 Claude가 편집해요.',
  long_description: '컷편집, 무음 구간 자르기, 음성 인식 자막, 효과, 음량, 내보내기를 말로 시킬 수 있어요. 영상 파일은 PC에 그대로 있고, Claude가 확인하려고 뽑은 장면 사진과 자막 내용만 Claude로 전송돼요. EditorFromAI가 설치돼 있어야 해요.',
  author: { name: 'PPark8093' },
  icon: 'icon.png',
  server: {
    type: 'node',
    entry_point: 'server/index.mjs',
    mcp_config: { command: 'node', args: ['${__dirname}/server/index.mjs'], env: {} },
  },
  tools: TOOLS.map(({ name, title }) => ({ name, description: title })),
  compatibility: { platforms: ['win32', 'linux'], runtimes: { node: '>=20.0.0' } },
}, null, 2));
await cp(path.join(bundle, 'server', 'index.mjs'), path.join(out, 'server.mjs'));
const cli = path.join(root, 'node_modules', '@anthropic-ai', 'mcpb', 'dist', 'cli', 'cli.js');
execFileSync(process.execPath, [cli, 'pack', bundle, path.join(out, 'EditorFromAI.mcpb')], { stdio: 'inherit' });
await rm(bundle, { recursive: true, force: true });

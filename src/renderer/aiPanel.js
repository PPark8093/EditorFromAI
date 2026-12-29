// AI 연결 안내 창과 연결 상태 표시

import { initAiTools } from './aiTools.js';
import { $, call, guard, h, toast } from './util.js';

let clients = 0;
let activity = '';
let onChange = null;

function updateButton() {
  $('btn-ai').classList.toggle('on', clients > 0);
  $('btn-ai').textContent = activity || (clients ? 'AI 연결됨' : 'AI 연결');
  onChange?.();
}

function showPanel() {
  const status = h('div', { className: 'ai-status' });
  onChange = () => {
    status.textContent = clients ? '연결됐어요. Claude 앱에서 말로 편집을 시켜 보세요.' : '아직 연결된 AI 앱이 없어요.';
  };
  const install = guard(async () => {
    if (await call('ai:install')) toast('Claude 앱에서 설치를 눌러 주세요.');
    else toast('Claude 앱을 찾지 못해 연결 파일이 있는 폴더를 열었어요.');
  });
  const dialog = h('dialog', { id: 'ai-dialog' }, h('h2', {}, 'Claude로 편집하기'),
    h('div', { className: 'dialog-body' },
      status,
      h('ol', { className: 'ai-steps' },
        h('li', {}, 'PC용 Claude 앱을 설치하고 로그인해요.'),
        h('li', {}, '아래 버튼을 누르고, Claude 앱에 뜨는 화면에서 설치를 눌러요.'),
        h('li', {}, 'Claude 앱에서 새 대화를 열고 편집을 부탁해요.')),
      h('div', { className: 'ai-example' },
        h('div', {}, '"앞부분 10초 자르고 말 없는 구간 없애줘"'),
        h('div', {}, '"말하는 내용대로 자막 달고 노란 글씨로 바꿔줘"'),
        h('div', {}, '"배경음악 20%로 줄이고 1080p로 내보내줘"')),
      h('div', { className: 'note' }, 'Claude가 확인하려고 뽑은 장면 사진과 자막 내용은 Claude로 전송돼요. 영상 파일과 음성 인식은 PC 안에서만 처리해요. AI가 한 편집도 Ctrl+Z로 되돌릴 수 있어요.'),
      h('div', { className: 'note' }, '설치 화면이 뜨지 않으면 Claude 앱의 설정(Settings) > 확장 프로그램(Extensions) > 고급 설정(Advanced settings)에서 연결 파일을 직접 골라 주세요.'),
      h('div', { className: 'row-buttons' },
        h('button', { type: 'button', onclick: guard(() => call('ai:folder')) }, '연결 파일 위치 열기'),
        h('button', { type: 'button', title: 'MCP를 지원하는 다른 AI 앱의 설정 파일에 붙여 넣으세요', onclick: guard(async () => {
          await call('ai:copy-config');
          toast('설정을 복사했어요.');
        }) }, '다른 AI 앱용 설정 복사'))),
    h('div', { className: 'dialog-actions' },
      h('button', { type: 'button', onclick: () => dialog.close() }, '닫기'),
      h('button', { type: 'button', className: 'primary', onclick: install }, 'Claude 앱에 연결')));
  dialog.addEventListener('close', () => {
    onChange = null;
    dialog.remove();
  });
  onChange();
  $('dialogs').append(dialog);
  dialog.showModal();
}

export async function initAi({ loadProject }) {
  $('btn-ai').addEventListener('click', showPanel);
  window.native.on('ai-clients', (count) => {
    clients = count;
    updateButton();
  });
  initAiTools({
    loadProject,
    onActivity: (text) => {
      activity = text;
      updateButton();
    },
  });
  clients = await call('ai:ready');
  updateButton();
}

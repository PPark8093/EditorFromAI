const { contextBridge, ipcRenderer, webUtils } = require('electron');

const CHANNELS = new Set([
  'app:init', 'dialog:import', 'dialog:relink', 'dialog:confirm',
  'media:probe', 'media:attach', 'media:thumbnails', 'media:peaks', 'media:proxy',
  'project:open', 'project:save', 'project:autosave', 'srt:open', 'srt:save',
  'window:title', 'window:close', 'encoders:list',
  'export:choose', 'export:begin', 'export:asset', 'export:run', 'export:end', 'export:cancel',
  'export:reveal', 'export:play', 'export:log', 'log:renderer',
  'ai:ready', 'ai:reply', 'ai:install', 'ai:folder', 'ai:copy-config', 'ai:find-files', 'ai:frames', 'ai:free-path',
  'speech:run', 'speech:cancel',
]);
const EVENTS = new Set(['close-request', 'open-file', 'proxy-progress', 'export-progress', 'ai-request', 'ai-clients', 'speech-progress']);

contextBridge.exposeInMainWorld('native', {
  invoke: (channel, ...args) => {
    if (!CHANNELS.has(channel)) throw new Error(`unknown channel: ${channel}`);
    return ipcRenderer.invoke(channel, ...args);
  },
  on: (event, fn) => {
    if (EVENTS.has(event)) ipcRenderer.on(event, (_e, payload) => fn(payload));
  },
  pathOf: (file) => webUtils.getPathForFile(file),
});

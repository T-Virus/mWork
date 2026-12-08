'use strict';

const { contextBridge, ipcRenderer } = require('electron');

let currentId = null;

contextBridge.exposeInMainWorld('alertAPI', {
  onPayload: (cb) => ipcRenderer.on('alert-payload', (e, payload) => {
    currentId = payload.id;
    cb(payload);
  }),
  // 渲染层主动拉取：ready-to-show 单向推送可能在监听注册前发出导致正文空白、currentId 为空
  getPayload: async () => {
    const payload = await ipcRenderer.invoke('alert:get-payload');
    if (payload) currentId = payload.id;
    return payload;
  },
  action: (name) => ipcRenderer.invoke('action:alert', name, currentId),
  mute: () => ipcRenderer.invoke('action:mute'),
  hover: (paused) => ipcRenderer.send('alert-hover', paused),
  drag: (dx, dy) => ipcRenderer.send('alert-drag', dx, dy)
});

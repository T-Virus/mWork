'use strict';

/* 确认框窗口：预加载桥。只暴露载荷与「已作答」两个通道。 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('confirmAPI', {
  onPayload: (cb) => ipcRenderer.on('confirm-payload', (e, payload) => cb(payload)),
  getPayload: async () => ipcRenderer.invoke('confirm:get-payload'),
  answer: (ok) => ipcRenderer.send('confirm-answer', !!ok)
});

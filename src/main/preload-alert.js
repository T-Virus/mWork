'use strict';

const { contextBridge, ipcRenderer } = require('electron');

let currentId = null;

contextBridge.exposeInMainWorld('alertAPI', {
  onPayload: (cb) => ipcRenderer.on('alert-payload', (e, payload) => {
    currentId = payload.id;
    cb(payload);
  }),
  action: (name) => ipcRenderer.invoke('action:alert', name, currentId),
  mute: () => ipcRenderer.invoke('action:mute'),
  hover: (paused) => ipcRenderer.send('alert-hover', paused),
  drag: (dx, dy) => ipcRenderer.send('alert-drag', dx, dy)
});

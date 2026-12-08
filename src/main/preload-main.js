'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('deskAPI', {
  platform: process.platform,
  getState: () => ipcRenderer.invoke('state:get'),
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch) => ipcRenderer.invoke('config:set', patch),
  setupComplete: (form) => ipcRenderer.invoke('setup:complete', form),
  alertAction: (action, id) => ipcRenderer.invoke('action:alert', action, id),
  toggleMute: () => ipcRenderer.invoke('action:mute'),
  setMode: (mode, minutes) => ipcRenderer.invoke('mode:set', mode, minutes),
  setOvertime: (hours) => ipcRenderer.invoke('overtime:set', hours),
  endOvertime: () => ipcRenderer.invoke('overtime:end'),
  manualWater: (ml) => ipcRenderer.invoke('water:manual', ml),
  manualMark: (type) => ipcRenderer.invoke('manual:mark', type),
  estimateCount: (schedule) => ipcRenderer.invoke('estimate:count', schedule),
  getStats: (workday) => ipcRenderer.invoke('stats:get', workday),
  getRange: () => ipcRenderer.invoke('stats:range'),
  getTimeline: () => ipcRenderer.invoke('stats:timeline'),
  exportCSV: () => ipcRenderer.invoke('export:csv'),
  exportConfig: () => ipcRenderer.invoke('export:config'),
  importConfig: () => ipcRenderer.invoke('import:config'),
  clearData: (scope) => ipcRenderer.invoke('data:clear', scope),
  closeSummary: () => ipcRenderer.invoke('summary:close'),
  fitSummary: (h) => ipcRenderer.send('summary:fit', h),
  dismissCard: () => ipcRenderer.invoke('summary:card-dismiss'),
  yesterdaySummary: () => ipcRenderer.invoke('summary:yesterday'),
  exportDiagnostics: () => ipcRenderer.invoke('diagnostics:export'),

  onTick: (cb) => ipcRenderer.on('tick', (e, data) => cb(data)),
  onNavigate: (cb) => ipcRenderer.on('navigate', (e, page) => cb(page)),
  onToast: (cb) => ipcRenderer.on('toast', (e, text) => cb(text)),
  onSummary: (cb) => ipcRenderer.on('summary-payload', (e, payload) => cb(payload))
});

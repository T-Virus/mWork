'use strict';

/* 全屏动画特效窗口：预加载桥。
 * 渲染层局部别名必须用 `api`，不可与这里暴露的 `effectAPI` 同名，
 * 否则会触发全局词法声明冲突导致整段脚本不执行。 */
const { contextBridge, ipcRenderer } = require('electron');

let currentId = null;

contextBridge.exposeInMainWorld('effectAPI', {
  onPayload: (cb) => ipcRenderer.on('effect-payload', (e, payload) => {
    currentId = payload.id;
    cb(payload);
  }),
  // 主动拉取兜底：ready-to-show 单向推送可能早于监听注册
  getPayload: async () => {
    const payload = await ipcRenderer.invoke('effect:get-payload');
    if (payload) currentId = payload.id;
    return payload;
  },
  close: (action) => ipcRenderer.invoke('effect:close', action, currentId)
});

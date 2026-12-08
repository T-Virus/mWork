'use strict';

const path = require('path');
const fs = require('fs');
const { BrowserWindow, screen, ipcMain } = require('electron');
const { ALERT_SIZE, MAIN_SIZE } = require('./constants');
const storage = require('./storage');

class WindowManager {
  constructor(opts) {
    this.config = opts.config;
    this.icon = opts.icon;
    this.onAlertAction = opts.onAlertAction || (() => {});
    this.onSummaryClosed = opts.onSummaryClosed || (() => {});
    this.mainWindow = null;
    this.alertWindow = null;
    this.summaryWindow = null;
    this.currentAlert = null;
    this.autoCloseTimer = null;
    this.autoCloseRemaining = 0;
    this.autoCloseStartedAt = 0;
    this.hoverPaused = false;
    this.idleCloseTimer = null;
    this.pendingPage = 'home';
    // 全屏动画特效窗口状态
    this.effectWindow = null;
    this.effectTimer = null;
    this.effectCloseCb = null;
    this.pendingEffectPayload = null;
  }

  rendererFile(name) {
    return path.join(__dirname, '..', 'renderer', name);
  }

  // ---------- 主窗口 ----------

  createMain() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) return this.mainWindow;
    const win = new BrowserWindow({
      width: MAIN_SIZE.width,
      height: MAIN_SIZE.height,
      minWidth: 560,
      minHeight: 420,
      title: '打工人健康提醒助手',
      icon: this.icon,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload-main.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    win.loadFile(this.rendererFile('index.html'));
    win.once('did-finish-load', () => {
      if (this.pendingPage && this.pendingPage !== 'home') {
        win.webContents.send('navigate', this.pendingPage);
      }
    });
    win.on('close', (e) => {
      // 关闭主窗口 = 最小化托盘，进程存活；随后延迟销毁释放渲染进程内存
      if (!this.quitting) {
        e.preventDefault();
        win.hide();
        this._scheduleIdleClose();
      }
    });
    win.on('hide', () => this._scheduleIdleClose());
    win.on('show', () => this._cancelIdleClose());
    win.on('closed', () => { this.mainWindow = null; });
    this.mainWindow = win;
    return win;
  }

  /** 主窗口隐藏 30 秒后销毁，省下一个常驻渲染进程（约 90 MB） */
  _scheduleIdleClose() {
    this._cancelIdleClose();
    this.idleCloseTimer = setTimeout(() => {
      this.idleCloseTimer = null;
      if (this.quitting) return;
      const win = this.mainWindow;
      if (win && !win.isDestroyed() && !win.isVisible()) {
        win.destroy();
        this.mainWindow = null;
      }
    }, 30 * 1000);
  }

  _cancelIdleClose() {
    if (this.idleCloseTimer) { clearTimeout(this.idleCloseTimer); this.idleCloseTimer = null; }
  }

  showMain(page = 'home') {
    this._cancelIdleClose();
    const needNav = page !== 'home';
    // 同步为本次目标页：主窗口被延迟销毁后重建时，did-finish-load
    // 应导航到本次请求的页面，而不是上一次的残留页。
    this.pendingPage = page;
    const win = this.createMain();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (needNav) win.webContents.send('navigate', page);
  }

  toggleMain() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      this.showMain();
      return;
    }
    if (this.mainWindow.isVisible()) this.mainWindow.hide();
    else this.showMain();
  }

  isMainVisible() {
    return !!(this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isVisible());
  }

  sendToMain(channel, payload) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, payload);
    }
  }

  // ---------- 提醒弹窗 ----------

  _savedAlertPosition() {
    try {
      const file = path.join(storage.getRoot(), 'alert-position.json');
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) { /* ignore */ }
    return null;
  }

  _saveAlertPosition(pos) {
    try {
      const file = path.join(storage.getRoot(), 'alert-position.json');
      fs.writeFileSync(file, JSON.stringify(pos), 'utf8');
    } catch (e) { /* ignore */ }
  }

  showAlert(alert, payload) {
    this.closeAlert();
    this.currentAlert = alert;
    this.pendingPayload = payload;
    const saved = this._savedAlertPosition();
    const display = screen.getPrimaryDisplay();
    const area = display.workArea;
    const x = saved ? Math.min(Math.max(saved.x, area.x), area.x + area.width - ALERT_SIZE.width)
      : area.x + area.width - ALERT_SIZE.width - 24;
    const y = saved ? Math.min(Math.max(saved.y, area.y), area.y + area.height - ALERT_SIZE.height)
      : area.y + area.height - ALERT_SIZE.height - 24;

    const win = new BrowserWindow({
      width: ALERT_SIZE.width,
      height: ALERT_SIZE.height,
      x, y,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      // 必须 focusable:true 且用 show()（非 showInactive）。
      // showInactive() 在 Windows 上只显示不激活，首次点击往往只激活窗口而不触发按钮，
      // 表现为"已完成/稍后/跳过点了没反应"。
      focusable: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      fullscreenable: false,
      transparent: false,
      icon: this.icon,
      webPreferences: {
        preload: path.join(__dirname, 'preload-alert.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    win.setAlwaysOnTop(true, 'floating');
    win.loadFile(this.rendererFile('alert.html'));
    win.once('ready-to-show', () => {
      win.show();
      win.focusOnWebView(); // 让弹窗内的按钮立即可点击，无需先点一下激活窗口
      win.webContents.send('alert-payload', payload);
      this._startAutoClose(payload.autoCloseSec || 0);
    });
    win.on('closed', () => { this.alertWindow = null; });
    this.alertWindow = win;
  }

  _startAutoClose(sec) {
    this._clearAutoClose();
    if (!sec || sec <= 0) return;
    this.autoCloseRemaining = sec * 1000;
    this.autoCloseStartedAt = Date.now();
    this.hoverPaused = false;
    this.autoCloseTimer = setInterval(() => {
      if (this.hoverPaused) {
        this.autoCloseStartedAt = Date.now();
        return;
      }
      const elapsed = Date.now() - this.autoCloseStartedAt;
      if (elapsed >= this.autoCloseRemaining) {
        this._clearAutoClose();
        this.onAlertAction('auto_close', this.currentAlert && this.currentAlert.id);
      }
    }, 500);
  }

  setHover(paused) {
    this.hoverPaused = !!paused;
    this.autoCloseStartedAt = Date.now();
  }

  moveAlert(dx, dy) {
    if (!this.alertWindow || this.alertWindow.isDestroyed()) return;
    const [x, y] = this.alertWindow.getPosition();
    const nx = x + dx;
    const ny = y + dy;
    this.alertWindow.setPosition(nx, ny);
    this._saveAlertPosition({ x: nx, y: ny });
  }

  _clearAutoClose() {
    if (this.autoCloseTimer) clearInterval(this.autoCloseTimer);
    this.autoCloseTimer = null;
  }

  closeAlert() {
    this._clearAutoClose();
    if (this.alertWindow && !this.alertWindow.isDestroyed()) {
      try { this.alertWindow.close(); } catch (e) { /* ignore */ }
    }
    this.alertWindow = null;
    this.currentAlert = null;
    this.pendingPayload = null;
  }

  /** 供渲染层主动拉取，消除 ready-to-show 推送时序竞争 */
  getPendingPayload() { return this.pendingPayload || null; }

  // ---------- 全屏动画特效 ----------

  /**
   * 覆盖主屏的全屏动画窗口（替代右下角小弹窗）。
   * 主进程持有硬兜底定时器：即使渲染层异常卡死，也一定会在
   * totalMs + 2.5s 后强制关闭，避免全屏遮罩长期挡住用户操作。
   */
  showEffect(payload, onClose) {
    // 若上一个特效仍在，先以 auto 口径结束它（触发其 close 回调 resolve 引擎，
    // 避免 activeAlert 悬挂）；回调里带旧 id，不会误关本次新窗口。
    if (this.effectWindow) this.closeEffect('auto', this.pendingEffectPayload && this.pendingEffectPayload.id);
    this.pendingEffectPayload = payload;
    this.effectCloseCb = typeof onClose === 'function' ? onClose : null;
    const b = screen.getPrimaryDisplay().bounds;
    const win = new BrowserWindow({
      x: b.x, y: b.y, width: b.width, height: b.height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false, movable: false, minimizable: false, maximizable: false,
      closable: true, fullscreenable: true, skipTaskbar: true,
      focusable: true, alwaysOnTop: true, hasShadow: false,
      enableLargerThanScreen: true,
      icon: this.icon,
      webPreferences: {
        preload: path.join(__dirname, 'preload-effect.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.loadFile(this.rendererFile('effect.html'));
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      // Windows 会把普通无边框窗口裁剪到工作区（少掉任务栏高度），
      // 用原生全屏模式真正铺满整块屏幕；ESC/点击/自动结束仍由渲染层与主进程兜底负责。
      try { win.setBounds(b); } catch (e) { /* ignore */ }
      try { win.setFullScreen(true); } catch (e) { /* ignore */ }
      win.show();
      win.focus();
      win.moveTop();
      win.webContents.send('effect-payload', payload);
    });
    win.on('closed', () => { if (this.effectWindow === win) this.effectWindow = null; });
    this.effectWindow = win;
    const totalMs = Math.max(1500, Number(payload && payload.totalMs) || 6000);
    this.effectTimer = setTimeout(() => this.closeEffect('auto', payload && payload.id), totalMs + 2500);
    return win;
  }

  /** action: 'complete' 表示用户按空格完成打卡；其余为 skip/auto */
  closeEffect(action, id, silent) {
    if (this.effectTimer) { clearTimeout(this.effectTimer); this.effectTimer = null; }
    const cb = this.effectCloseCb;
    this.effectCloseCb = null;
    const win = this.effectWindow;
    this.effectWindow = null;
    this.pendingEffectPayload = null;
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch (e) { /* ignore */ }
    }
    if (!silent && cb) {
      try { cb(action || 'auto', id); } catch (e) { /* ignore */ }
    }
  }

  getPendingEffectPayload() { return this.pendingEffectPayload; }

  // ---------- 下班小结窗口 ----------

  showSummary(summary) {
    if (this.summaryWindow && !this.summaryWindow.isDestroyed()) {
      this.summaryWindow.close();
    }
    const win = new BrowserWindow({
      width: 480,
      height: 560,
      resizable: false,
      title: '健康小结',
      icon: this.icon,
      // 下班小结本身是「倒计时归零」的提示，必须置顶并激活，
      // 否则常被浏览器/编辑器盖住，用户会以为「没有提示我」。
      // 退出确认框由 dismissOverlaysForDialog() 临时解除置顶，不冲突。
      alwaysOnTop: true,
      focusable: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload-main.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    win.loadFile(this.rendererFile('summary.html'));
    win.once('ready-to-show', () => {
      win.show();
      win.focus();
      win.webContents.send('summary-payload', summary);
    });
    win.on('closed', () => {
      this.summaryWindow = null;
      this.onSummaryClosed();
    });
    this.summaryWindow = win;
  }

  closeSummary() {
    if (this.summaryWindow && !this.summaryWindow.isDestroyed()) this.summaryWindow.close();
  }

  setQuitting() {
    this.quitting = true;
    this._clearAutoClose();
    this._cancelIdleClose();
  }

  /**
   * 退出确认框前置处理：提醒弹窗是 alwaysOnTop，会压在原生对话框上方，
   * 让"取消/退出"按钮看得见却点不动。这里临时取消置顶，并返回一个恢复回调
   * （用户点取消时把弹窗恢复原状，不销毁正在展示的提醒）。
   */
  dismissOverlaysForDialog() {
    const saved = [];
    for (const win of [this.alertWindow, this.summaryWindow]) {
      if (win && !win.isDestroyed()) {
        const wasOnTop = win.isAlwaysOnTop();
        saved.push({ win, wasOnTop });
        if (wasOnTop) { try { win.setAlwaysOnTop(false); } catch (e) { /* ignore */ } }
      }
    }
    // 全屏特效会整屏遮挡原生对话框：先临时隐藏，取消退出后原样恢复
    const fx = this.effectWindow;
    let fxWasVisible = false;
    if (fx && !fx.isDestroyed() && fx.isVisible()) {
      fxWasVisible = true;
      try { fx.hide(); } catch (e) { /* ignore */ }
    }
    return () => {
      for (const { win, wasOnTop } of saved) {
        if (win && !win.isDestroyed() && wasOnTop) {
          try { win.setAlwaysOnTop(true, 'floating'); } catch (e) { /* ignore */ }
        }
      }
      if (fxWasVisible && fx && !fx.isDestroyed()) {
        try { fx.show(); fx.moveTop(); } catch (e) { /* ignore */ }
      }
    };
  }

  /** 原生对话框的父窗口：只在主窗口可见时使用，避免把隐藏窗口带到前台 */
  dialogParent() {
    const win = this.mainWindow;
    return win && !win.isDestroyed() && win.isVisible() ? win : null;
  }
}

module.exports = { WindowManager };

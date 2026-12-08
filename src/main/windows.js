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
      // focusable:false 在部分 Windows 版本会让窗口内的按钮收不到鼠标点击，
      // 用 showInactive() 避免抢焦点即可，保留可交互性。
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
      win.showInactive();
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
      alwaysOnTop: false,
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
}

module.exports = { WindowManager };

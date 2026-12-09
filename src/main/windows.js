'use strict';

const path = require('path');
const fs = require('fs');
const { BrowserWindow, screen, ipcMain, globalShortcut } = require('electron');
const { ALERT_SIZE, CONFIRM_SIZE, MAIN_SIZE } = require('./constants');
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
    this.effectBoundsTimer = null;
    this.effectCloseCb = null;
    this.pendingEffectPayload = null;
    // 全局 ESC 兜底：窗口抢不到键盘焦点时（托盘菜单、前台锁定），
    // 系统级快捷键仍能把这次动画关掉。
    this.effectEscBound = false;
    this.effectEscId = null;
    // 自绘确认框状态
    this.confirmWindow = null;
    this.pendingConfirm = null;
    // 渲染层主动拉取兜底：ready-to-show 的推送可能早于监听注册
    ipcMain.handle('confirm:get-payload', () => this.pendingConfirm || null);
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
      // 透明窗口 + CSS 圆角/阴影，弹窗才有现代卡片的观感
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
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
    this._bindEffectEsc(payload && payload.id);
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
      // 只用 bounds 铺满整块屏幕，不切原生全屏：
      // 透明窗口一旦进入全屏，Windows 会退回不透明合成，桌面立刻看不见了，
      // 表现就是“动画自己给自己铺了一层纯色背景”。
      // 键盘关闭（渲染层只监听 keydown）与自动结束（主进程硬兜底）负责收口，
      // 窗口不注册任何鼠标监听，鼠标操作不会提前结束动画。
      try { win.setBounds(b); } catch (e) { /* ignore */ }
      win.show();
      win.focus();
      win.moveTop();
      win.webContents.send('effect-payload', payload);
      // Windows 上透明无边框窗口首次显示会被 DWM 钳到工作区（1920×1032 而非 1080），
      // 需要稍后二次校正才能真正铺满整屏，否则底部任务栏区域没有动画。
      // 同时补一次键盘焦点：首次 show() 可能只给 Z 序不给输入焦点，
      // 导致渲染层收不到 ESC/空格/回车（全局 ESC 兜底仍可关闭）。
      this.effectBoundsTimer = setTimeout(() => {
        this.effectBoundsTimer = null;
        if (!win.isDestroyed() && win.isVisible()) {
          try { win.setBounds(b); win.moveTop(); } catch (e) { /* ignore */ }
          try {
            if (!win.isFocused()) win.focus();
            win.webContents.focus();
          } catch (e) { /* ignore */ }
        }
      }, 180);
    });
    win.on('closed', () => { if (this.effectWindow === win) this.effectWindow = null; });
    this.effectWindow = win;
    const totalMs = Math.max(1500, Number(payload && payload.totalMs) || 6000);
    this.effectTimer = setTimeout(() => this.closeEffect('auto', payload && payload.id), totalMs + 2500);
    return win;
  }

  /**
   * 全局 ESC 兜底：不依赖窗口是否拿到键盘焦点（托盘菜单、前台锁定都可能抢走焦点）。
   * 只在特效窗存活期间占用 Escape，关闭时立刻注销，避免长期劫持系统按键。
   */
  _bindEffectEsc(id) {
    this._unbindEffectEsc();
    this.effectEscId = id || null;
    try {
      if (globalShortcut.isRegistered('Escape')) globalShortcut.unregister('Escape');
      this.effectEscBound = globalShortcut.register('Escape', () => {
        if (this.effectWindow) this.closeEffect('skip', this.effectEscId);
      });
    } catch (e) {
      this.effectEscBound = false;
    }
    if (!this.effectEscBound) {
      try { storage.log('warn', 'effect.esc.unavailable', {}); } catch (e) { /* ignore */ }
    }
  }

  _unbindEffectEsc() {
    if (this.effectEscBound) {
      try { globalShortcut.unregister('Escape'); } catch (e) { /* ignore */ }
    }
    this.effectEscBound = false;
    this.effectEscId = null;
  }

  /** action: 'complete' 表示用户按空格完成打卡；其余为 skip/auto */
  closeEffect(action, id, silent) {
    this._unbindEffectEsc();
    if (this.effectTimer) { clearTimeout(this.effectTimer); this.effectTimer = null; }
    if (this.effectBoundsTimer) { clearTimeout(this.effectBoundsTimer); this.effectBoundsTimer = null; }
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

  // ---------- 自绘确认框（替代原生 MessageBox） ----------

  /**
   * 与主界面同一套视觉的确认框。
   * opts: { title, message, detail, confirmText, cancelText, tone }
   *   tone='danger' 时确认按钮为危险样式，且默认焦点落在「取消」。
   * 返回 Promise<boolean>：确认 = true；取消 / ESC / 点窗外 / 窗口被关 = false。
   */
  confirm(opts) {
    const o = opts || {};
    if (this.confirmWindow && !this.confirmWindow.isDestroyed()) return Promise.resolve(false);
    const size = CONFIRM_SIZE;
    const area = screen.getPrimaryDisplay().workArea;
    // 确认期间先让特效/提醒退出最高层，取消后原样恢复
    const restore = this.dismissOverlaysForDialog();
    const win = new BrowserWindow({
      width: size.width,
      height: size.height,
      x: Math.round(area.x + (area.width - size.width) / 2),
      y: Math.round(area.y + (area.height - size.height) * 0.42),
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      icon: this.icon,
      webPreferences: {
        preload: path.join(__dirname, 'preload-confirm.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    });
    win.setAlwaysOnTop(true, 'screen-saver');

    this.pendingConfirm = {
      title: o.title || '确认操作',
      message: o.message || '',
      detail: o.detail || '',
      confirmText: o.confirmText || '确定',
      cancelText: o.cancelText || '取消',
      tone: o.tone || 'primary',
      theme: (this.config && this.config.system && this.config.system.dark) ? 'dark' : 'light'
    };

    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        ipcMain.removeListener('confirm-answer', onAnswer);
        this.pendingConfirm = null;
        this.confirmWindow = null;
        if (!win.isDestroyed()) { try { win.destroy(); } catch (e) { /* ignore */ } }
        try { restore(); } catch (e) { /* ignore */ }
        resolve(!!ok);
      };
      const onAnswer = (e, ok) => {
        // 只认本窗口的回答，避免历史窗口的迟到消息误判
        if (e.sender === win.webContents) done(!!ok);
      };
      ipcMain.on('confirm-answer', onAnswer);
      win.on('closed', () => {
        if (this.confirmWindow === win) this.confirmWindow = null;
        done(false);
      });
      win.loadFile(this.rendererFile('confirm.html'));
      win.once('ready-to-show', () => {
        if (win.isDestroyed()) return;
        win.show();
        win.focus();
        win.webContents.send('confirm-payload', this.pendingConfirm);
      });
      this.confirmWindow = win;
    });
  }

  // ---------- 下班小结窗口 ----------

  showSummary(summary) {
    if (this.summaryWindow && !this.summaryWindow.isDestroyed()) {
      this.summaryWindow.close();
    }
    const win = new BrowserWindow({
      width: 512,
      height: 620,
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
    // 渲染层量完内容高度后回调：窗口贴合内容，避免出现滚动条
    const onFit = (e, h) => {
      if (e.sender !== win.webContents || win.isDestroyed()) return;
      const area = screen.getPrimaryDisplay().workArea;
      const maxH = Math.round(area.height * 0.92);
      const height = Math.min(maxH, Math.max(420, Math.round(Number(h) || 0)));
      if (!height) return;
      const [cw] = win.getContentSize();
      try { win.setContentSize(cw, height); } catch (e2) { /* ignore */ }
    };
    ipcMain.on('summary:fit', onFit);
    win.on('closed', () => {
      ipcMain.removeListener('summary:fit', onFit);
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
   * 确认框前置处理：提醒弹窗与全屏特效都在最上层，会盖住确认框。
   * 这里临时让提醒退出置顶、隐藏特效，并返回恢复回调（取消后原样恢复，不销毁提醒）。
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
    // 全屏特效会整屏遮挡确认框：先临时隐藏，取消后原样恢复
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
}

module.exports = { WindowManager };

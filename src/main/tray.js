'use strict';

const path = require('path');
const { Tray, Menu, nativeImage, dialog } = require('electron');

const ICON_DIR = path.join(__dirname, '..', '..', 'assets', 'icons');

/**
 * 托盘图标 4 态：正常、久坐预警(黄)、静音/会议(灰)、空闲休息(灰+Z)。
 * 加班角标独立叠加。
 * 状态优先级：会议/专注 > 静音 > 空闲 > 久坐预警 > 正常
 */
class TrayManager {
  constructor(opts) {
    this.onAction = opts.onAction || (() => {});
    this.getConfig = opts.getConfig || (() => ({}));
    // 退出确认框前置处理：解除可能遮挡对话框的置顶弹窗/小结窗口，
    // 并提供一个可见的父窗口，避免原生对话框被压在置顶层后面而点不动。
    this.dismissOverlays = opts.dismissOverlays || (() => {});
    this.getDialogParent = opts.getDialogParent || (() => null);
    this.state = 'normal';
    this.overtime = false;
    this.mode = 'normal';
    this.muted = false;
    this.idle = false;
    this.sitWarn = false;
    this.tray = null;
    this.iconCache = new Map();
    this.lastVisualKey = null;
    this.lastMenuKey = null;
  }

  create() {
    const icon = this._icon('normal', false);
    this.tray = new Tray(icon);
    this.tray.setToolTip('打工人健康提醒助手');
    this.tray.on('click', () => this.onAction('toggle-main'));
    this.tray.on('double-click', () => this.onAction('toggle-main'));
    this._refresh();
    return this.tray;
  }

  _icon(state, overtime) {
    const key = state + (overtime ? ':ot' : '');
    let img = this.iconCache.get(key);
    if (!img) {
      const suffix = overtime ? '-ot-32.png' : '-16.png';
      img = nativeImage.createFromPath(path.join(ICON_DIR, 'tray-' + state + suffix));
      this.iconCache.set(key, img);
    }
    return img;
  }

  setState(patch) {
    Object.assign(this, patch);
    this._refresh();
  }

  _effectiveState() {
    if (this.mode === 'meeting' || this.mode === 'focus' || this.muted) return 'mute';
    if (this.idle) return 'idle';
    if (this.sitWarn) return 'warn';
    return 'normal';
  }

  _refresh() {
    if (!this.tray || this.tray.isDestroyed()) return;
    const state = this._effectiveState();
    // 托盘每秒收到状态更新，但绝大多数时候无变化：
    // 图标/提示仅在视觉态变化时更新，菜单仅在影响菜单项的模式/静音/加班变化时重建。
    const visualKey = state + '|' + this.overtime;
    if (visualKey !== this.lastVisualKey) {
      this.lastVisualKey = visualKey;
      this.tray.setImage(this._icon(state, this.overtime));
      const labels = {
        normal: '在位 · 提醒运行中',
        warn: '久坐预警 · 该起身了',
        mute: '静音/专注中',
        idle: '休息中（空闲检测）'
      };
      let tip = labels[state];
      if (this.overtime) tip += ' · 加班中';
      this.tray.setToolTip(tip);
    }
    const step = Number((this.getConfig() || {}).scene?.overtime_hours) || 1;
    const menuKey = this.mode + '|' + this.muted + '|' + this.overtime + '|' + step;
    if (menuKey !== this.lastMenuKey) {
      this.lastMenuKey = menuKey;
      this._buildMenu();
    }
  }

  _buildMenu() {
    const modeLabel = {
      normal: '正常', focus: '专注赶工', meeting: '会议静音', rest: '休息外出'
    }[this.mode] || '正常';

    const template = [
      { label: '打工人健康提醒助手', enabled: false },
      { type: 'separator' },
      { label: '当前模式：' + modeLabel, enabled: false },
      {
        label: '切换模式',
        submenu: [
          { label: '正常', type: 'radio', checked: this.mode === 'normal', click: () => this.onAction('mode', 'normal') },
          { label: '专注赶工（30/60/90 分钟）', type: 'radio', checked: this.mode === 'focus', click: () => this.onAction('mode', 'focus') },
          { label: '会议静音（30/60 分钟）', type: 'radio', checked: this.mode === 'meeting', click: () => this.onAction('mode', 'meeting') },
          { label: '休息外出', type: 'radio', checked: this.mode === 'rest', click: () => this.onAction('mode', 'rest') },
          { type: 'separator' },
          { label: '静音 1 小时', type: 'checkbox', checked: this.muted, click: () => this.onAction('mute') }
        ]
      },
      { type: 'separator' },
      { label: '立即喝水打卡', click: () => this.onAction('manual-water') },
      { label: '立即护眼', click: () => this.onAction('manual-eye') },
      { label: '立即起身', click: () => this.onAction('manual-sit') },
      { type: 'separator' },
      {
        label: '临时延长今日时段',
        submenu: [1, 2, 3].map(n => {
          const h = n * (Number((this.getConfig() || {}).scene?.overtime_hours) || 1);
          return { label: '延长 ' + h + ' 小时', click: () => this.onAction('overtime', h) };
        })
      },
      {
        label: '结束加班',
        enabled: this.overtime,
        click: () => this.onAction('overtime-end')
      },
      { type: 'separator' },
      { label: '打开主窗口', click: () => this.onAction('open-main') },
      { label: '设置', click: () => this.onAction('open-settings') },
      { label: '关于', click: () => this.onAction('open-about') },
      { label: '预览全屏动画特效', click: () => this.onAction('preview-effect') },
      { type: 'separator' },
      {
        label: '退出',
        click: async () => {
          // 临时解除 alert/summary 的置顶（不销毁，取消退出后可原样恢复）。
          let restore = null;
          try { restore = this.dismissOverlays(); } catch (e) { /* ignore */ }
          const parent = this.getDialogParent();
          let response = 0;
          try {
            ({ response } = await dialog.showMessageBox({
              type: 'question',
              buttons: ['取消', '退出'],
              defaultId: 0,
              cancelId: 0,
              message: '确定要退出打工人健康提醒助手吗？',
              detail: '退出后将不再接收提醒。',
              ...(parent ? { parent } : {})
            }));
          } finally {
            if (typeof restore === 'function') { try { restore(); } catch (e) { /* ignore */ } }
          }
          if (response === 1) this.onAction('quit');
        }
      }
    ];

    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  /** 午休唤醒：仅图标轻闪，无声音无弹窗，结束后恢复原状态 */
  flash(ms = 10000) {
    if (this._flashTimer) clearInterval(this._flashTimer);
    const until = Date.now() + ms;
    let lit = false;
    this._flashTimer = setInterval(() => {
      if (Date.now() >= until || !this.tray || this.tray.isDestroyed()) {
        clearInterval(this._flashTimer);
        this._flashTimer = null;
        this.lastVisualKey = null; // 闪烁期间图标被直接改写，强制恢复
        this._refresh();
        return;
      }
      lit = !lit;
      this.tray.setImage(this._icon(lit ? 'warn' : 'normal', this.overtime));
    }, 500);
  }

  showMessage(text) {
    if (!this.tray || this.tray.isDestroyed()) return;
    try {
      this.tray.displayBalloon({
        iconType: 'info',
        title: '打工人健康提醒助手',
        content: String(text).slice(0, 200)
      });
    } catch (e) { /* ignore */ }
  }

}

module.exports = { TrayManager };

'use strict';

const { powerMonitor } = require('electron');

/**
 * 空闲检测。
 * 隐私：仅读取 powerMonitor.getSystemIdleTime() 返回的空闲秒数，
 * 不读按键内容、鼠标轨迹、窗口标题、屏幕画面。
 */
class IdleDetector {
  constructor(opts) {
    this.config = opts.config;
    this.onIdle = opts.onIdle || (() => {});
    this.onActive = opts.onActive || (() => {});
    this.onSuspend = opts.onSuspend || (() => {});
    this.onResume = opts.onResume || (() => {});
    this.isIdle = false;
    this.timer = null;
  }

  thresholdMs() {
    return (this.config.idle.threshold_min || 3) * 60 * 1000;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._poll(), 5000);
    powerMonitor.on('lock', () => this._setIdle(true));
    powerMonitor.on('unlock', () => this._setIdle(false));
    powerMonitor.on('suspend', () => this.onSuspend());
    powerMonitor.on('resume', () => this.onResume());
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  _poll() {
    if (!this.config.idle.enabled) {
      if (this.isIdle) this._setIdle(false);
      return;
    }
    let idleSec = 0;
    try {
      idleSec = powerMonitor.getSystemIdleTime();
    } catch (e) {
      return;
    }
    const shouldIdle = idleSec * 1000 >= this.thresholdMs();
    if (shouldIdle !== this.isIdle) this._setIdle(shouldIdle);
  }

  _setIdle(next) {
    if (next === this.isIdle) return;
    this.isIdle = next;
    const now = Date.now();
    if (next) {
      this.idleSince = now - this.thresholdMs(); // 近似空闲起点
      this.onIdle(this.idleSince);
    } else {
      this.onActive(now);
    }
  }

}

module.exports = { IdleDetector };

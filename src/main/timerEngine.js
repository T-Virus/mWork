'use strict';

const {
  PERIODS, TYPES, MAX_SNOOZE, SNOOZE_STEP_MIN, SIT_WARN_MIN,
  TIMER_STATES
} = require('./constants');
const {
  buildSegments, generateGrid, buildInitialSchedule, previewNextHour,
  workdayOf, dateAt, isWorkday
} = require('./scheduler');

const MIN = 60 * 1000;
const ALERT_MERGE_TOLERANCE_MS = 2000;

/**
 * 计时引擎。
 * 所有剩余时间基于绝对时间戳计算，每秒刷新，禁止累加式 setTimeout。
 */
class TimerEngine {
  constructor(opts) {
    this.config = opts.config;
    this.onAlert = opts.onAlert || (() => {});
    this.onStateChange = opts.onStateChange || (() => {});
    this.onEvent = opts.onEvent || (() => {});
    this.onMessage = opts.onMessage || (() => {});
    // 冻结期间约定网格点到点（不 fire onAlert）：交给主进程决定是否播归零动画
    this.onFrozenDue = opts.onFrozenDue || (() => {});
    this.onLog = opts.onLog || (() => {});

    this.now = Date.now();
    this.lastTick = this.now;
    this.workday = workdayOf(this.now);
    this.overtimeHours = 0;
    this.overtimeActive = false;

    this.state = TIMER_STATES.IDLE;
    this.mode = 'normal';
    this.freezeReasons = new Set();   // manual | meeting | focus | lunch | idle | rest
    this.timers = {};
    this.activeAlert = null;
    this.silentCount = 0;
    this.sitAnchor = null;
    this.wakeUsed = false;
    this.summaryShown = false;
    this.isRestDay = false;
    this.previewCache = { minute: -1, scheduleRef: null, value: [] };
  }

  // ---------- 生命周期 ----------

  rebuild() {
    const prevWorkday = this.workday;
    this.workday = workdayOf(this.now);
    this.isRestDay = !isWorkday(this.config, this.workday);
    const segs = buildSegments(this.config.schedule, this.workday, this.overtimeHours);
    this.segments = segs;

    const enabled = TYPES.filter(t => this.config.toggles[t] !== false);
    const grids = {};
    for (const type of TYPES) {
      grids[type] = [];
      for (const seg of segs) {
        for (const ts of generateGrid(seg, PERIODS[type])) grids[type].push(ts);
      }
      grids[type].sort((a, b) => a - b);
    }

    const nextGridIndex = {};
    for (const type of TYPES) {
      let idx = grids[type].findIndex(t => t >= this.now);
      if (idx < 0) idx = grids[type].length;
      nextGridIndex[type] = idx;
    }

    for (const type of TYPES) {
      const old = this.timers[type];
      const enabledNow = enabled.includes(type);
      const grid = grids[type];
      this.timers[type] = {
        type,
        P: PERIODS[type],
        grid,
        gridIndex: nextGridIndex[type],
        override: null,
        snoozeCount: 0,
        second: false,
        enabled: enabledNow,
        nextTime: enabledNow ? (grid[nextGridIndex[type]] ?? null) : null
      };
    }

    // 久坐起点：当前所在段起点
    const cur = this.currentSegment(this.now);
    this.sitAnchor = cur ? cur.start : null;

    this.schedule = buildInitialSchedule(this.config, this.workday, this.overtimeHours);
    if (prevWorkday !== this.workday) {
      this.summaryShown = false;
      this.wakeUsed = false;
      this.silentCount = 0;
      this.onLog('info', 'workday.rolled', { result: this.workday });
    }
    this._evaluateState();
  }

  start() {
    this.now = Date.now();
    this.rebuild();
  }

  currentSegment(ts) {
    if (!this.segments) return null;
    return this.segments.find(s => ts >= s.start && ts < s.end) || null;
  }

  // ---------- 冻结 / 模式 ----------

  addFreeze(reason) {
    this.freezeReasons.add(reason);
    this._evaluateState();
  }

  removeFreeze(reason) {
    this.freezeReasons.delete(reason);
    this._evaluateState();
  }

  hasFreeze(reason) { return this.freezeReasons.has(reason); }

  setMode(mode) {
    const prev = this.mode;
    this.mode = mode;
    this.onEvent({
      ts: new Date(this.now).toISOString(),
      workday: this.workday,
      type: 'system',
      event: 'mode_change',
      mode,
      value: null
    });
    this.onLog('info', 'mode.changed', { mode });

    if (prev !== 'focus' && mode === 'focus') this.silentCount = 0;
    if (prev === 'focus' && mode !== 'focus' && this.silentCount > 0) {
      this.onMessage('专注期间共 ' + this.silentCount + ' 次提醒已静默记录');
      this.silentCount = 0;
    }

    // 会议/专注/休息 => 冻结；normal => 解冻对应原因
    for (const r of ['meeting', 'focus', 'rest']) {
      if (mode === r) this.addFreeze(r);
      else this.removeFreeze(r);
    }
    if (mode === 'rest') this.addFreeze('manual');
    else if (prev === 'rest') this.removeFreeze('manual');
  }

  /** 空闲冻结：按策略处理并丢弃期间的应触发点 */
  enterIdle(idleStartTs) {
    if (this.freezeReasons.has('idle')) return;
    const since = idleStartTs || this.now;
    this.idleStart = since;
    this.onEvent({
      ts: new Date(since).toISOString(),
      workday: workdayOf(since),
      type: 'system',
      event: 'mode_change',
      mode: 'idle',
      value: null
    });
    this.addFreeze('idle');
  }

  leaveIdle(resumeTs) {
    if (!this.freezeReasons.has('idle')) return;
    const idleStart = this.idleStart || resumeTs;
    const duration = Math.max(0, resumeTs - idleStart);
    const strategy = this.config.idle.strategy || 'A';

    // 丢弃空闲期间应触发的网格点，记诊断事件
    for (const type of TYPES) {
      const t = this.timers[type];
      if (!t.enabled) continue;
      const missed = t.grid.filter(ts => ts > idleStart && ts <= resumeTs);
      for (const ts of missed) {
        this.onEvent({
          ts: new Date(ts).toISOString(),
          workday: workdayOf(ts),
          type,
          event: 'idle_discard',
          value: null
        });
      }
    }

    for (const type of TYPES) {
      const t = this.timers[type];
      if (!t.enabled || t.nextTime === null) continue;
      if (strategy === 'A' && type === 'sit') {
        // 策略 A：久坐直接重置，回位从 45 分钟起
        t.override = resumeTs + t.P * MIN;
        t.gridIndex = this._firstGridAfter(t.grid, resumeTs);
        t.snoozeCount = 0;
        t.second = false;
        t.nextTime = t.override;
        this.sitAnchor = resumeTs;
      } else {
        // 暂停续跑剩余：整体后移空闲时长
        this._shiftTimer(t, duration);
      }
    }

    this.onEvent({
      ts: new Date(resumeTs).toISOString(),
      workday: workdayOf(resumeTs),
      type: 'system',
      event: 'mode_change',
      mode: 'active',
      value: null
    });
    this.idleStart = null;
    this.removeFreeze('idle');
  }

  handleSuspend() {
    this.suspendAt = this.now;
    if (!this.freezeReasons.has('idle')) this.enterIdle(this.now);
    this.onLog('info', 'system.suspend', {});
  }

  handleResume() {
    const resumeTs = Date.now();
    const duration = Math.max(0, resumeTs - (this.suspendAt || resumeTs));
    for (const type of TYPES) {
      const t = this.timers[type];
      if (!t.enabled || t.nextTime === null) continue;
      // 休眠期间的触发一律丢弃，计时按冻结语义校正
      const missed = t.grid.filter(ts => ts > (this.suspendAt || 0) && ts <= resumeTs);
      for (const ts of missed) {
        this.onEvent({
          ts: new Date(ts).toISOString(),
          workday: workdayOf(ts),
          type,
          event: 'idle_discard',
          value: null
        });
      }
      if (this.config.idle.strategy === 'A' && type === 'sit') {
        t.override = resumeTs + t.P * MIN;
        t.gridIndex = this._firstGridAfter(t.grid, resumeTs);
        t.snoozeCount = 0;
        t.second = false;
        t.nextTime = t.override;
        this.sitAnchor = resumeTs;
      } else {
        this._shiftTimer(t, duration);
      }
    }
    this.suspendAt = null;
    this.removeFreeze('idle');
    this.onEvent({
      ts: new Date(resumeTs).toISOString(),
      workday: workdayOf(resumeTs),
      type: 'system',
      event: 'mode_change',
      mode: 'active',
      value: null
    });
    this.onMessage('已从休眠恢复，计时已校正');
    this.onLog('info', 'system.resume', {});
  }

  _shiftTimer(t, duration) {
    if (t.override !== null) {
      t.override += duration;
      t.nextTime = t.override;
    }
    const shiftedGridIndex = this._firstGridAfter(t.grid, this._timerBase(t) + duration);
    if (shiftedGridIndex < t.grid.length) {
      t.gridIndex = shiftedGridIndex;
      if (t.override === null) t.nextTime = t.grid[t.gridIndex];
    }
    if (t.nextTime !== null && t.nextTime <= this.now) {
      // 避免恢复瞬间立即连弹
      if (t.override !== null) t.override = this.now + MIN;
      else t.gridIndex = this._firstGridAfter(t.grid, this.now);
      t.nextTime = t.override !== null ? t.override : (t.grid[t.gridIndex] ?? null);
    }
  }

  _timerBase(t) {
    return t.override !== null ? t.override : (t.grid[t.gridIndex] || t.grid[0] || this.now);
  }

  _firstGridAfter(grid, ts) {
    let i = grid.findIndex(t => t > ts);
    return i < 0 ? grid.length : i;
  }

  // ---------- 主循环 ----------

  tick(nowTs) {
    const now = nowTs || Date.now();
    this.now = now;

    if (now < this.lastTick - 60 * 1000) {
      // 时钟回拨：重置全部计时器，不补发
      this.onLog('warn', 'clock.rollback', { errorCode: 'E_CLOCK_BACK' });
      this.rebuild();
      this.lastTick = now;
      return;
    }
    this.lastTick = now;

    // 跨天检查
    if (workdayOf(now) !== this.workday) {
      if (this.activeAlert) this._expireActiveAlert('skip');
      this.rebuild();
    }

    this._evaluateState();

    // 午休冻结/解冻
    const inLunch = this._inLunch(now);
    if (inLunch && !this.freezeReasons.has('lunch')) this.addFreeze('lunch');
    if (!inLunch && this.freezeReasons.has('lunch')) {
      this.removeFreeze('lunch');
      // 下午段重新锚定
      this._reanchorAfternoon(now);
    }

    // 超时段：到达下午下班默认静默，提示可延长
    if (!this.overtimeActive && this._atWorkEnd(now)) {
      this.overtimeActive = true;
      this.onMessage('已到下班时间，可在托盘菜单中延长加班时段');
    }

    if (this.state === TIMER_STATES.FROZEN || this.state === TIMER_STATES.IDLE) {
      // 冻结期间：专注模式静默记录到点次数；静音/会议这类"人在 but 暂不打扰"
      // 的临时冻结按续跑逐点推进，避免解冻后一堆过期网格点合并成三合一集中补弹。
      // 空闲(idle)/午休(lunch)有专门的 leaveIdle / 重锚逻辑，必须排除以免二次推进。
      //
      // 但「排除推进」不等于「完全静默」：用户盯着首页倒计时等待时长时间不操作，
      // 极容易触发空闲冻结，此时引擎不会 fire onAlert，旧实现会让归零彻底无声。
      // 因此对不推进的冻结也按网格点去重发一次提示，并通过 onFrozenDue 交给
      // 主进程播归零动画；只有用户主动设置的免打扰才在那一层继续抑制。
      const transientFreeze = this.freezeReasons.has('mute') || this.freezeReasons.has('meeting');
      const advancePoints = this.mode === 'focus' || transientFreeze;
      const isFrozen = this.state === TIMER_STATES.FROZEN;
      if (!this.activeAlert) {
        // 按网格时间戳合并：同一分钟的多类型只留一次提示、只播一次动画
        const newPoints = new Map();
        for (const type of TYPES) {
          const t = this.timers[type];
          if (!t.enabled) continue;
          if (advancePoints) {
            if (t.nextTime !== null && t.nextTime <= now) {
              if (this.mode === 'focus') this.silentCount++;
              this._advance(t, 'skip', now, true);
              if (!newPoints.has(now)) newPoints.set(now, []);
              newPoints.get(now).push(type);
            }
          } else if (isFrozen) {
            // 系统冻结不推进计时，但要按网格点逐个留提示：
            // 若只认 nextTime，长时间空闲时每种类型只会提示第一个点，后续全部静默。
            const notified = t._frozenDueNotified || (t._frozenDueNotified = new Set());
            for (const g of t.grid) {
              if (g > now) break;
              if (notified.has(g)) continue;
              notified.add(g);
              if (!newPoints.has(g)) newPoints.set(g, []);
              newPoints.get(g).push(type);
            }
          }
        }
        // 免打扰期间约定网格点照样归零：不写健康事件、不推进统计，
        // 但每个点都留一次可感知提示（托盘气泡 + 主窗口 toast）+ 归零动画通道。
        for (const [g, types] of [...newPoints.entries()].sort((a, b) => a[0] - b[0])) {
          this.onMessage('提醒已到点（免打扰中，未弹窗）');
          this.onFrozenDue(types, g);
        }
      }
      return;
    }

    if (this.activeAlert) {
      // 自动关闭由窗口层回调；此处仅兜底超时（悬停时窗口层已暂停，引擎同步暂停）
      if (this.activeAlert.expiresAt && this.activeAlert.hoverPausedAt === undefined &&
          now >= this.activeAlert.expiresAt) {
        this._expireActiveAlert('auto_close');
      }
      return;
    }

    const due = [];
    let minDue = Infinity;
    for (const type of TYPES) {
      const t = this.timers[type];
      if (!t.enabled || t.nextTime === null) continue;
      if (t.nextTime <= now) {
        due.push(type);
        minDue = Math.min(minDue, t.nextTime);
      }
    }
    // 同分钟合并（容差 2 秒）
    if (due.length > 0) {
      for (const type of TYPES) {
        if (due.includes(type)) continue;
        const t = this.timers[type];
        if (!t.enabled || t.nextTime === null) continue;
        if (Math.abs(t.nextTime - minDue) <= ALERT_MERGE_TOLERANCE_MS) due.push(type);
      }
      this._fireAlert(due, now);
    }
  }

  _evaluateState() {
    let next;
    if (this.isRestDay) {
      next = TIMER_STATES.IDLE;
    } else if (this.freezeReasons.size > 0 || this.mode !== 'normal') {
      next = TIMER_STATES.FROZEN;
    } else if (!this.currentSegment(this.now)) {
      next = TIMER_STATES.IDLE;
    } else if (this.activeAlert) {
      next = TIMER_STATES.ALERTING;
    } else {
      next = TIMER_STATES.RUNNING;
    }
    if (next !== this.state) {
      const prev = this.state;
      this.state = next;
      this.onLog('info', 'timer.state', { state: next });
      this.onStateChange(next, { prev, mode: this.mode });
    }
  }

  _inLunch(ts) {
    const a = this.config.schedule.am_end;
    const b = this.config.schedule.pm_start;
    const amE = this._minutes(a);
    const pmS = this._minutes(b);
    if (amE === null || pmS === null || pmS <= amE) return false;
    const d = new Date(ts);
    const cur = d.getHours() * 60 + d.getMinutes();
    return cur >= amE && cur < pmS;
  }

  _minutes(v) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || ''));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  }

  _atWorkEnd(ts) {
    const segs = buildSegments(this.config.schedule, this.workday, 0);
    const pm = segs.find(s => s.name === 'afternoon');
    return pm ? ts >= pm.end : false;
  }

  _reanchorAfternoon(ts) {
    for (const type of TYPES) {
      const t = this.timers[type];
      if (!t.enabled) continue;
      const afternoonGrid = generateGrid(
        { start: dateAt(this.workday, this._minutes(this.config.schedule.pm_start)),
          end: dateAt(this.workday, this._minutes(this.config.schedule.pm_end)) },
        t.P
      );
      // 合并进总网格：保留上午已过去的点
      t.grid = t.grid.filter(x => x < dateAt(this.workday, this._minutes(this.config.schedule.pm_start)))
        .concat(afternoonGrid).sort((a, b) => a - b);
      t.gridIndex = this._firstGridAfter(t.grid, ts - 1);
      t.override = null;
      t.snoozeCount = 0;
      t.second = false;
      t.nextTime = t.grid[t.gridIndex] ?? null;
    }
    this.wakeUsed = false;
  }

  _fireAlert(types, now) {
    const t0 = this.timers[types[0]];
    const wake = !this.wakeUsed && types.some(t => this.timers[t].nextTime !== null) &&
      this._isAfternoonFirst(types, now);
    if (wake) this.wakeUsed = true;

    const alert = {
      id: 'alert-' + now + '-' + types.join('-'),
      ts: now,
      types: TYPES.filter(t => types.includes(t)),
      wake,
      second: types.filter(t => this.timers[t].second),
      expiresAt: this.config.presentation.auto_close_sec > 0
        ? now + this.config.presentation.auto_close_sec * 1000
        : null,
      snoozeAllowed: types.every(t => this.timers[t].snoozeCount < MAX_SNOOZE)
    };
    this.activeAlert = alert;
    this._evaluateState();
    this.onLog('info', 'alert.fired', { type: alert.types.join(',') });
    this.onAlert(alert);
  }

  _isAfternoonFirst(types, now) {
    const pmS = dateAt(this.workday, this._minutes(this.config.schedule.pm_start));
    if (now < pmS) return false;
    const firstAfternoon = this.schedule.find(e => e.segment === 'afternoon');
    if (!firstAfternoon) return false;
    return types.some(t => {
      const tObj = this.timers[t];
      return tObj.nextTime !== null && Math.abs(tObj.nextTime - firstAfternoon.ts) <= ALERT_MERGE_TOLERANCE_MS;
    });
  }

  /** 用户交互：complete / snooze / skip */
  resolve(action, alertId, silent = false) {
    if (!this.activeAlert) return false;
    if (alertId && this.activeAlert.id !== alertId) return false;
    const alert = this.activeAlert;
    const now = Date.now();
    this.now = now;

    const actions = action === 'snooze' && !alert.snoozeAllowed ? 'skip' : action;

    for (const type of alert.types) {
      const t = this.timers[type];
      if (!t) continue;

      if (!silent) {
        this.onEvent({
          ts: new Date(now).toISOString(),
          workday: workdayOf(now),
          type,
          event: actions === 'auto_close' ? 'auto_close' : actions,
          value: (actions === 'complete' && type === 'water')
            ? (this.config.cup_ml || 200)
            : null
        });
      }

      if (type === 'sit' && (actions === 'complete' || actions === 'skip')) {
        this.sitAnchor = now;
      }

      this._advance(t, actions, now);
    }

    this.activeAlert = null;
    this._evaluateState();
    return true;
  }

  _expireActiveAlert(action) {
    if (!this.activeAlert) return;
    const id = this.activeAlert.id;
    this.resolve(action, id);
  }

  /**
   * 弹窗自动关闭的悬停暂停：窗口层与引擎层各有一套到期计时，
   * 必须同步暂停，否则用户悬停阅读时窗口层停表、引擎层却按绝对时间
   * 到期清空 activeAlert，导致弹窗仍在但"已完成"点击失效。
   */
  setAlertHoverPaused(paused) {
    const a = this.activeAlert;
    if (!a || !a.expiresAt) return;
    const now = Date.now();
    if (paused && a.hoverPausedAt === undefined) {
      a.hoverPausedAt = now;
    } else if (!paused && a.hoverPausedAt !== undefined) {
      const pausedMs = now - a.hoverPausedAt;
      a.expiresAt += pausedMs;
      delete a.hoverPausedAt;
    }
  }

  _advance(t, action, now, silent = false) {
    const oldNext = t.nextTime;
    if (!silent) {
      if (action === 'complete') {
        t.override = now + t.P * MIN;
        t.gridIndex = this._firstGridAfter(t.grid, t.override);
        t.snoozeCount = 0;
        t.second = false;
      } else if (action === 'snooze') {
        t.override = now + SNOOZE_STEP_MIN * MIN;
        t.snoozeCount = Math.min(MAX_SNOOZE, t.snoozeCount + 1);
        if (t.type === 'sit') t.second = true;
      } else {
        // skip / auto_close：回到网格，下一次 = 原网格点 + P（仍在网格）
        t.override = null;
        const anchor = oldNext || now;
        t.gridIndex = this._firstGridAfter(t.grid, anchor);
        if (t.gridIndex >= t.grid.length) {
          t.gridIndex = this._firstGridAfter(t.grid, now);
        }
        t.snoozeCount = 0;
        t.second = false;
      }
    } else {
      const idx = this._firstGridAfter(t.grid, t.nextTime ?? now);
      t.gridIndex = idx;
      t.override = null;
    }
    t.nextTime = t.override !== null ? t.override : (t.grid[t.gridIndex] ?? null);

    // 越界丢弃：严格 < 段末
    const seg = this.currentSegment(t.nextTime ?? now);
    const lastSeg = this.segments && this.segments[this.segments.length - 1];
    if (t.nextTime !== null && lastSeg && t.nextTime >= lastSeg.end) {
      t.nextTime = null;
    }
    if (!seg && t.nextTime !== null && lastSeg && t.nextTime >= lastSeg.end) t.nextTime = null;
  }

  // ---------- 查询 ----------

  /** 预览按分钟缓存：网格是静态的，同一分钟内结果恒定，无需每秒重算 */
  _preview(now) {
    const minute = Math.floor(now / 60000);
    const c = this.previewCache;
    if (c.minute !== minute || c.scheduleRef !== this.schedule) {
      c.minute = minute;
      c.scheduleRef = this.schedule;
      c.value = previewNextHour(this.schedule || [], now, 60);
    }
    return c.value;
  }

  getSnapshot() {
    const now = this.now;
    const countdowns = {};
    for (const type of TYPES) {
      const t = this.timers[type];
      countdowns[type] = t && t.enabled && t.nextTime !== null
        ? Math.max(0, Math.ceil((t.nextTime - now) / 1000))
        : null;
    }
    const sitTimer = this.timers.sit;
    let sitWarn = false;
    if (sitTimer && sitTimer.enabled && this.sitAnchor !== null) {
      const elapsed = (now - this.sitAnchor) / MIN;
      sitWarn = elapsed >= SIT_WARN_MIN && elapsed < PERIODS.sit;
    }
    return {
      now,
      workday: this.workday,
      state: this.state,
      mode: this.mode,
      freezeReasons: Array.from(this.freezeReasons),
      countdowns,
      sitWarn,
      overtimeActive: this.overtimeActive,
      overtimeHours: this.overtimeHours,
      nextHour: this._preview(now),
      activeAlert: this.activeAlert
    };
  }

  setOvertime(hours) {
    this.overtimeHours = hours;
    this.overtimeActive = hours > 0;
    if (hours > 0) {
      this.onEvent({
        ts: new Date(this.now).toISOString(),
        workday: this.workday,
        type: 'system',
        event: 'overtime_start',
        mode: 'overtime',
        value: null
      });
    }
    this.rebuild();
  }

  endOvertime() {
    this.onEvent({
      ts: new Date(this.now).toISOString(),
      workday: this.workday,
      type: 'system',
      event: 'overtime_end',
      mode: 'overtime',
      value: null
    });
    this.overtimeHours = 0;
    this.overtimeActive = false;
    this.rebuild();
  }
}

module.exports = { TimerEngine };

'use strict';

const fs = require('fs');
const path = require('path');
const { app, ipcMain, BrowserWindow, dialog, Menu } = require('electron');

// 纯 2D 托盘工具：禁用 GPU 硬件加速，避免独显笔记本上的额外能耗。
// 必须在 app ready 之前调用；ELECTRON_RUN_AS_NODE=1 时 require('electron')
// 返回路径字符串、app 为空，需做防护以免顶层崩溃。
if (app && typeof app.disableHardwareAcceleration === 'function') {
  app.disableHardwareAcceleration();
}

const C = require('./constants');
const storage = require('./storage');
const scheduler = require('./scheduler');
const stats = require('./statistics');
const summaryMod = require('./summary');
const { TimerEngine } = require('./timerEngine');
const { IdleDetector } = require('./idleDetector');
const { WindowManager } = require('./windows');
const { TrayManager } = require('./tray');
const { isForegroundFullscreen } = require('./system');

const ICON = path.join(__dirname, '..', '..', 'assets', 'icons', 'app.png');

/**
 * 去掉 Electron 自带的 File / Edit / View / Window / Help 菜单。
 * Windows/Linux 直接置空；macOS 保留「应用 + 编辑 + 窗口」三项系统菜单，
 * 否则 Cmd+Q / Cmd+C / Cmd+V 这些系统级快捷键会失效。
 */
function installAppMenu() {
  if (!Menu || typeof Menu.setApplicationMenu !== 'function') return;
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'windowMenu' }
  ]));
}

let config;
let engine;
let idle;
let windows;
let tray;
let tickTimer = null;
let summaryTimer = null;
let muteTimer = null;
const modeTimers = new Map();
let firstRun = false;
let quitting = false;

// 下班小结状态（持久化到 summary-flags.json）
let summaryFlags = {};

// 倒计时归零到点提示：notice 弹窗关闭后串行弹出小结，避免两窗抢焦点
let pendingSummaryOnNoticeClose = null;
let noticeSummaryTimer = null;

function flagsPath() { return path.join(storage.getRoot(), 'summary-flags.json'); }

function loadFlags() {
  try {
    const f = flagsPath();
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch (e) { /* ignore */ }
  return {};
}

function saveFlags() {
  try { fs.writeFileSync(flagsPath(), JSON.stringify(summaryFlags), 'utf8'); } catch (e) { /* ignore */ }
}

/** 过期未弹的小结转为首页卡片（含加班待补弹），次日可见一次 */
function promotePendingSummaries() {
  const yesterday = scheduler.addDays(scheduler.workdayOf(Date.now()), -1);
  let changed = false;
  for (const k of Object.keys(summaryFlags)) {
    if (!k.startsWith('pending-')) continue;
    const day = k.slice('pending-'.length).replace(/-ot$/, '');
    if (day <= yesterday) {
      summaryFlags['yesterdayCard'] = true;
      delete summaryFlags[k];
      changed = true;
    }
  }
  if (changed) saveFlags();
}

function deepMerge(target, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) &&
        target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
      deepMerge(target[k], v);
    } else {
      target[k] = v;
    }
  }
  return target;
}

// 统计缓存：后台每秒 tick 时数据未变则直接复用，避免每秒读盘解析 NDJSON。
// 失效键覆盖：事件写入、跨天、作息/身体配置变化、加班时长变化。
// 用 Map 按日期/配置缓存，避免今日/昨日/上周/趋势多日期查询互相覆盖导致反复读盘。
const statsCache = new Map();
function todayStats(workday) {
  const wd = workday || engine.workday;
  // 加班兜底只对"今天"有意义；历史日的加班时长一律从事件推导，
  // 否则今天正在加班时查询历史日会被算上加班时长。
  const otHours = wd === engine.workday ? engine.overtimeHours : 0;
  const key = [wd, storage.getEventVersion(), otHours,
    config.schedule.am_start, config.schedule.am_end, config.schedule.pm_start, config.schedule.pm_end,
    config.body.height_cm, config.body.weight_kg, config.body.use_algorithm, config.body.manual_target_ml
  ].join('|');
  const cached = statsCache.get(key);
  if (cached !== undefined) return cached;
  const { events } = storage.readWorkdayEvents(wd);
  const value = stats.computeDayStats(events, config, wd, otHours);
  // 事件版本变化时旧键自然不再命中，控制缓存上限防止长期驻留累积
  if (statsCache.size > 60) statsCache.clear();
  statsCache.set(key, value);
  return value;
}

/** 月汇总落盘：跨天、每 10 分钟、退出时调用；损坏由 loadSummary 自动重建 */
function persistSummary(workday) {
  if (!engine || !storage.getRoot()) return;
  const wd = workday || engine.workday;
  const ym = wd.slice(0, 7);
  const map = storage.loadSummary(ym);
  map[wd] = todayStats(wd);
  storage.saveSummary(ym, map);
}

function showToast(text) {
  if (!config || config.presentation.balloon !== false) tray.showMessage(text);
  windows.sendToMain('toast', text);
}

// ---------- 倒计时归零统一提示 ----------

// 全屏动画特效：固定约 6 秒；场景 key -> 动画 key
const EFFECT_TOTAL_MS = 6000;
const EFFECT_ANIM = Object.freeze({
  start: 'start', startPm: 'start', eye: 'eye', water: 'water',
  sit: 'sit', end: 'end', overtimeEnd: 'end'
});

/**
 * 全屏特效抑制条件：只认「用户主动设置的免打扰」。
 *
 * 不包含 idle：空闲检测只是「系统判断人暂时没操作」，用户盯着倒计时等待时
 * 静止超过阈值（默认 3 分钟）是常态，若因此把归零动画一起吃掉，表现就是
 * 「倒计时结束没有触发全屏动画」。全屏动画 6 秒自动结束、主进程另有硬兜底，
 * 空闲时播一次不会打扰，也不会长期遮挡。
 */
function isEffectSuppressed() {
  return !engine || engine.mode === 'meeting' || engine.mode === 'focus' ||
    engine.mode === 'rest' || engine.hasFreeze('mute') || engine.hasFreeze('manual');
}

// 同一秒可能同时命中「下班归零」与「冻结期网格点归零」，两个特效会互相顶掉，
// 导致 end 动画被替换成护眼/补水动画。这里做 3 秒内的单一归零特效去重。
let lastCountdownEffectTs = 0;
function claimCountdownEffect(now) {
  if (now - lastCountdownEffectTs < 3000) return false;
  lastCountdownEffectTs = now;
  return true;
}

/** 构造全屏特效载荷：scenes 为动画序列，texts 按动画 key 提供静态文案（非字幕弹幕） */
function buildEffectPayload(keys, opts) {
  const o = opts || {};
  const scenes = [];
  const texts = {};
  for (const k of (keys && keys.length ? keys : ['eye'])) {
    const anim = EFFECT_ANIM[k] || 'eye';
    if (scenes.indexOf(anim) === -1) scenes.push(anim);
    texts[anim] = (C.COPY.effect && C.COPY.effect[k]) || C.COPY.effect.eye;
  }
  return {
    id: o.id || ('effect-' + Date.now()),
    scenes,
    texts,
    totalMs: o.totalMs || EFFECT_TOTAL_MS,
    sound: config.presentation.sound,
    volume: config.presentation.volume,
    // 全屏动效整体不透明度（0.2–1）：桌面透出多少由用户自己定
    opacity: Math.min(1, Math.max(0.2, (config.presentation.effect_opacity == null
      ? 80 : Number(config.presentation.effect_opacity)) / 100))
  };
}

/** 护眼/补水/久坐（可能三合一）：特效结束按 auto_close / complete 口径推进引擎 */
function showEffectForAlert(alert) {
  const keys = alert.types.filter(t => C.TYPE_LABEL[t]);
  const payload = buildEffectPayload(keys.length ? keys : ['eye'], { id: 'effect-' + alert.id });
  windows.showEffect(payload, (action) => {
    engine.resolve(action === 'complete' ? 'complete' : 'auto_close', alert.id);
    tray.setState({ sitWarn: false });
  });
}

/** 上班/下班等里程碑：纯展示，不写健康事件、不推进引擎计时 */
function showEffectForScene(keys, id, opts) {
  const o = opts || {};
  windows.showEffect(buildEffectPayload(keys, { id, totalMs: o.totalMs || EFFECT_TOTAL_MS }), () => {});
}

/**
 * 所有「倒计时归零」的统一提示出口。
 *  - 托盘气泡 + 主窗口 toast 为必发通道，且不受 balloon 开关约束：到点必须可感知；
 *  - 下班/加班结束额外播放全屏动画特效（完全替代右下角小弹窗，不写健康事件）；
 *  - 免打扰(会议/专注/休息/空闲)/全屏抑制只走气泡+toast，尊重用户「不弹窗」的意图。
 */
function notifyCountdownZero(kind, opts) {
  const copy = C.COPY.notice && C.COPY.notice[kind];
  if (!copy) return;
  const suppressed = isEffectSuppressed();
  const balloonOn = !config || config.presentation.balloon !== false;
  if (balloonOn || suppressed || kind === 'suppressed') {
    try { if (tray) tray.showMessage(copy.toast); } catch (e) { /* ignore */ }
  }
  if (windows) windows.sendToMain('toast', copy.toast);
  if (kind === 'suppressed' || !copy.title) return;

  if (opts && opts.summaryAfter) scheduleSummaryAfterNotice(opts.isOvertimeEnd);
  if (suppressed) { noticeClosed(); return; }
  // 与冻结期网格点归零共用同一去重窗口，避免两个特效互相顶掉（下班动画优先）
  if (!claimCountdownEffect(Date.now())) return;

  const id = 'effect-' + kind + '-' + Date.now();
  const payload = buildEffectPayload([kind === 'overtimeEnd' ? 'overtimeEnd' : 'end'], { id });
  if (windows) windows.showEffect(payload, () => noticeClosed());
}

/** 小结延后到 notice 弹窗关闭；20 秒兜底，避免用户不点按钮时小结永不出现 */
function scheduleSummaryAfterNotice(isOvertimeEnd) {
  pendingSummaryOnNoticeClose = { isOvertimeEnd: !!isOvertimeEnd };
  if (noticeSummaryTimer) clearTimeout(noticeSummaryTimer);
  noticeSummaryTimer = setTimeout(() => {
    noticeSummaryTimer = null;
    if (!pendingSummaryOnNoticeClose) return;
    // 只关自己的 notice 弹窗，别误关这 20 秒内新出现的普通提醒
    if (windows && windows.currentAlert && windows.currentAlert.notice) windows.closeAlert();
    noticeClosed();
  }, 20 * 1000);
}

function noticeClosed() {
  if (noticeSummaryTimer) { clearTimeout(noticeSummaryTimer); noticeSummaryTimer = null; }
  if (!pendingSummaryOnNoticeClose) return;
  const p = pendingSummaryOnNoticeClose;
  pendingSummaryOnNoticeClose = null;
  triggerSummary(p.isOvertimeEnd);
}

// ---------- 提醒弹窗载荷 ----------

function buildAlertPayload(alert) {
  const current = todayStats();
  const target = stats.waterTarget(config);
  const drunk = current.water_ml;
  const isWake = alert.wake;

  let title = alert.types.map(t => C.TYPE_LABEL[t]).join(' + ');
  const bodies = [];
  const guides = [];

  for (const type of alert.types) {
    if (isWake) {
      bodies.push(C.COPY.reminder.wake.body);
      guides.push(...C.COPY.reminder.wake.guide);
      continue;
    }
    if (type === 'sit' && alert.second.includes('sit')) {
      bodies.push(C.COPY.reminder.sitSecond.body);
      continue;
    }
    const src = C.COPY.reminder[type];
    let body = src.body;
    if (type === 'water') {
      body = body.replace('{target}', String(stats.roundMl(target)))
        .replace('{drunk}', String(stats.roundMl(drunk)));
      guides.push(
        '分摊提示：剩余 ' + String(stats.roundMl(Math.max(0, target - drunk))) + ' ml，' +
        '每次约 ' + splitAmount(target, drunk) + ' ml'
      );
    }
    bodies.push(body);
    guides.push(...src.guide);
  }

  // 三合一时正文 ≤3 行：每类一行；补水行保留真实目标与已喝数值（FR-03 AC2）
  if (alert.types.length === 3) {
    bodies.length = 0;
    for (const type of alert.types) {
      if (type === 'water') {
        bodies.push('到补水时间了。目标 ' + stats.roundMl(target) + ' ml，已喝 ' +
          stats.roundMl(drunk) + ' ml。');
      } else {
        const src = C.COPY.reminder[type];
        bodies.push((isWake ? C.COPY.reminder.wake.body : src.body).split('。')[0] + '。');
      }
    }
  }

  return {
    id: alert.id,
    title,
    headline: isWake ? '下午好，先唤醒一下身体' : title,
    bodies,
    guides: guides.slice(0, 8),
    snoozeAllowed: alert.snoozeAllowed,
    autoCloseSec: config.presentation.auto_close_sec,
    sound: config.presentation.sound,
    volume: config.presentation.volume
  };
}

function splitAmount(target, drunk) {
  const remain = Math.max(0, target - drunk);
  const left = Math.max(1, scheduler.remainingWaterCount(config, Date.now()));
  return stats.roundMl(remain / left);
}

// ---------- 下班小结触发 ----------

// 免打扰/空闲挂起的小结最长等待时间，超过即强制弹出（原逻辑最长可拖到 5 分钟且
// 不检查模式是否已解除，用户长时间留在会议/专注模式时容易以为「没有提示」）。
const SUMMARY_PENDING_MAX_MS = 60 * 1000;

function triggerSummary(isOvertimeEnd = false) {
  const wd = engine.workday;
  const key = wd + (isOvertimeEnd ? '-ot' : '');
  // 加班结束已代表当日收尾：标记普通小结已处理，
  // 否则预置加班场景下 overtimeHours 归零后每秒 tick 会再补弹一次普通小结。
  if (isOvertimeEnd) offWorkFired = true;
  if (summaryFlags[key]) return;

  const mode = engine.mode;
  if (summaryMod.isBlockingMode(mode) || engine.hasFreeze('idle')) {
    summaryFlags['pending-' + key] = Date.now();
    saveFlags();
    if (!summaryTimer) {
      summaryTimer = setInterval(() => {
        const pend = Object.keys(summaryFlags).filter(k => k.startsWith('pending-'));
        for (const p of pend) {
          const waiting = Date.now() - summaryFlags[p];
          const modeCleared = !summaryMod.isBlockingMode(engine.mode) && !engine.hasFreeze('idle');
          // 免打扰解除立即补弹；否则最多等待 SUMMARY_PENDING_MAX_MS 强制弹出。
          if (modeCleared || waiting >= SUMMARY_PENDING_MAX_MS) {
            delete summaryFlags[p];
            const base = p.slice('pending-'.length);
            summaryFlags[base] = Date.now();
            saveFlags();
            _presentSummary(base.endsWith('-ot'));
            break;
          }
        }
        if (!Object.keys(summaryFlags).some(k => k.startsWith('pending-'))) {
          clearInterval(summaryTimer);
          summaryTimer = null;
        }
      }, 30 * 1000);
    }
    return;
  }

  summaryFlags[key] = Date.now();
  saveFlags();
  _presentSummary(isOvertimeEnd);
}

/** 连续达标天数：基于近 90 天每日完成率，当日小结与昨日卡片共用同一口径 */
function consecutiveGoalDays(wd) {
  const sameDayStats = {};
  for (let i = 0; i < 90; i++) {
    const day = scheduler.addDays(wd, -i);
    const r = storage.readWorkdayEvents(day);
    if (r.events.length) sameDayStats[day] = stats.computeDayStats(r.events, config, day);
  }
  return stats.consecutiveGoalDays(sameDayStats, wd);
}

function _presentSummary(isOvertimeEnd) {
  const wd = engine.workday;
  const { events } = storage.readWorkdayEvents(wd);
  const s = todayStats(wd);
  const yesterdayWd = scheduler.addDays(wd, -1);
  const { events: yEvents } = storage.readWorkdayEvents(yesterdayWd);
  const yesterday = yEvents.length ? stats.computeDayStats(yEvents, config, yesterdayWd) : null;

  // 上周同星期
  const d = new Date(wd + 'T12:00:00');
  d.setDate(d.getDate() - 7);
  const lwWd = scheduler.localDateStr(d.getTime());
  const { events: lwEvents } = storage.readWorkdayEvents(lwWd);
  const lastWeek = lwEvents.length ? stats.computeDayStats(lwEvents, config, lwWd) : null;

  // 连续达标天数须基于每日完成率，而非"弹过小结"的记录
  const consecutive = consecutiveGoalDays(wd);

  const payload = summaryMod.buildSummary({
    stats: s,
    yesterday,
    lastWeek,
    config,
    events,
    workday: wd,
    overtimeHours: engine.overtimeHours,
    isOvertimeEnd,
    consecutiveDays: consecutive
  });
  windows.showSummary(payload);
}

// ---------- 应用生命周期 ----------

let offWorkFired = false;
let offWorkReachedFired = false; // 下班「到点提示」每工作日仅一次
let napWakeFired = false;
let persistTick = 0;
let lastTickWorkday = scheduler.workdayOf(Date.now());
let cachedAfternoonEnd = 0; // 下班时刻缓存，仅在跨天/改作息/改加班时刷新
let cachedWorkStarts = { am: 0, pm: 0 }; // 上午/下午开工时刻缓存
const workStartShown = new Set(); // 已播放过「上班」特效的 workday:am|pm

function refreshAfternoonEnd() {
  const segs = scheduler.buildSegments(config.schedule, engine.workday, 0);
  const afternoon = segs.find(s => s.name === 'afternoon');
  const morning = segs.find(s => s.name === 'morning');
  cachedAfternoonEnd = afternoon ? afternoon.end : 0;
  cachedWorkStarts = {
    am: morning ? morning.start : 0,
    pm: afternoon ? afternoon.start : 0
  };
}

/**
 * 卡片倒计时按「约定周期网格」下发，覆盖引擎内部被稍后/冻结推进的 nextTime。
 * 这样补水卡片不会出现 57:20 这类超出「每30分钟」承诺的值。
 * 久坐有独立的「起身后重新锚定 45 分钟」语义，保留引擎值。
 */
function withDisplayCountdowns(snap, now) {
  if (engine.isRestDay) return { ...snap, countdowns: { eye: null, water: null, sit: null } };
  const grid = scheduler.displayCountdowns(
    config.schedule, snap.workday, now, ['eye', 'water'], engine.overtimeHours);
  return { ...snap, countdowns: { ...snap.countdowns, ...grid } };
}

/** 下班倒计时：按当天实际段（含加班）计算剩余时间与进度，休息日/清晨不显示 */
function offWorkInfo(now) {
  if (engine.isRestDay) return null;
  const info = scheduler.offWorkProgress(
    config.schedule, engine.workday, engine.overtimeHours, now
  );
  if (!info) return null;
  return { ...info, overtime: engine.overtimeHours > 0 };
}

let bootEffectChecked = false;

/** 上班特效：到点触发；工作时段中途才启动应用时补播一次 */
function maybePlayWorkStartEffect(wd, now) {
  if (engine.isRestDay || isEffectSuppressed()) return;
  if (!cachedWorkStarts.am || (cachedAfternoonEnd && now >= cachedAfternoonEnd)) return;
  const WINDOW = 5 * 60 * 1000;
  if (!bootEffectChecked) {
    bootEffectChecked = true;
    if (now - cachedWorkStarts.am >= WINDOW) {
      workStartShown.add(wd + ':am');
      showEffectForScene(['start'], 'effect-' + wd + ':am');
      return;
    }
  }
  const marks = [
    { key: wd + ':am', ts: cachedWorkStarts.am, scenes: ['start'] },
    { key: wd + ':pm', ts: cachedWorkStarts.pm, scenes: ['startPm'] }
  ];
  for (const m of marks) {
    if (m.ts && !workStartShown.has(m.key) && now >= m.ts && now - m.ts < WINDOW) {
      workStartShown.add(m.key);
      showEffectForScene(m.scenes, 'effect-' + m.key);
      break;
    }
  }
}

function startTick() {
  if (tickTimer) clearInterval(tickTimer);
  refreshAfternoonEnd();
  tickTimer = setInterval(() => {
    try {
      const now = Date.now();
      const wd = scheduler.workdayOf(now);
      if (wd !== lastTickWorkday) {
        persistSummary(lastTickWorkday);
        promotePendingSummaries();
        lastTickWorkday = wd;
        offWorkFired = false;
        offWorkReachedFired = false;
        napWakeFired = false;
        workStartShown.clear();
        bootEffectChecked = false;
        refreshAfternoonEnd();
      }
      // 上班到点：上午开工 / 午休后下午开工，每工作日各一次全屏动画。
      // 工作时段中途才启动应用时补播一次，避免整天都看不到「上班」特效。
      maybePlayWorkStartEffect(wd, now);
      // 下班倒计时归零：无论当日是否延长加班，都先给一次明确的到点提示。
      // 小结按原口径延后（加班中推迟到加班结束），并串行到 notice 弹窗关闭后，
      // 避免到点提示与小结窗口同时抢焦点。
      const offReached = scheduler.shouldFireOffWorkReached({
        isRestDay: engine.isRestDay, offWorkReachedFired,
        nowTs: now, afternoonEnd: cachedAfternoonEnd
      });
      if (offReached) {
        offWorkReachedFired = true;
        const inOvertime = (Number(engine.overtimeHours) || 0) > 0;
        notifyCountdownZero('offwork', { summaryAfter: !inOvertime, isOvertimeEnd: false });
        if (inOvertime) showToast('已到约定下班时间，加班结束后生成今日小结');
      }
      // 到达下午下班时间且用户在位 -> 下班小结
      // 休息日无工作记录、加班期间均不弹；加班结束单独走 triggerSummary(true)
      if (scheduler.shouldFireOffWorkSummary({
        isRestDay: engine.isRestDay, offWorkFired,
        overtimeHours: engine.overtimeHours, nowTs: now, afternoonEnd: cachedAfternoonEnd
      })) {
        offWorkFired = true;
        // 到点提示已接管本次小结（notice 关闭后串行弹出），此处不重复弹
        if (!offReached) triggerSummary(false);
      }
      engine.tick(now);
      // 午休唤醒：到下午上班时仍冻结，仅托盘轻闪 10 秒（FR-09）
      if (config.scene.nap_wake && !napWakeFired && engine.state === C.TIMER_STATES.FROZEN) {
        const pmS = scheduler.parseMinutes(config.schedule.pm_start);
        const pmStart = pmS === null ? 0 : scheduler.dateAt(engine.workday, pmS);
        if (now >= pmStart && now - pmStart < 2000) {
          napWakeFired = true;
          tray.flash(10000);
        }
      }
      const snap = engine.getSnapshot();
      tray.setState({
        sitWarn: snap.sitWarn,
        idle: engine.hasFreeze('idle'),
        overtime: snap.overtimeActive,
        mode: snap.mode
      });
      // 主窗口隐藏/未创建时跳过整条 IPC 与统计计算链——托盘常驻态下这是主要空闲开销。
      if (windows.isMainVisible()) {
        windows.sendToMain('tick', {
          snapshot: withDisplayCountdowns(snap, now),
          stats: todayStats(snap.workday),
          preview: snap.nextHour,
          offWork: offWorkInfo(now)
        });
      }
      if (++persistTick >= 600) { persistTick = 0; persistSummary(); }
    } catch (e) {
      storage.log('error', 'tick.failed', { errorCode: 'E_TICK' });
    }
  }, 1000);
}

function registerIPC() {
  ipcMain.handle('alert:get-payload', () => windows.getPendingPayload());
  ipcMain.handle('effect:get-payload', () => windows.getPendingEffectPayload());
  ipcMain.handle('effect:close', (e, action, id) => {
    const cur = windows.getPendingEffectPayload();
    // 已被替换/关闭的旧特效窗口发来的请求必须忽略，否则会误关当前新特效
    if (!cur || (id && cur.id !== id)) return false;
    windows.closeEffect(action, id);
    return true;
  });
  ipcMain.on('alert-hover', (e, paused) => {
    windows.setHover(paused);
    // 引擎层兜底计时与窗口层同步暂停，避免悬停阅读时状态被提前清空
    engine.setAlertHoverPaused(paused);
  });
  ipcMain.on('alert-drag', (e, dx, dy) => windows.moveAlert(dx, dy));

  ipcMain.handle('state:get', () => {
    const snap = engine.getSnapshot();
    const { partialCorrupt } = storage.readWorkdayEvents(snap.workday);
    return {
      snapshot: withDisplayCountdowns(snap, Date.now()),
      config,
      stats: todayStats(snap.workday),
      preview: snap.nextHour,
      offWork: offWorkInfo(Date.now()),
      firstRun,
      summaryFlags,
      partialCorrupt,
      isRestDay: engine.isRestDay,
      content: {
        disclaimers: C.DISCLAIMERS,
        healthBasis: C.HEALTH_BASIS,
        evidence: C.EVIDENCE_LEVELS
      }
    };
  });

  ipcMain.handle('estimate:count', (e, schedule) =>
    scheduler.estimateTodayCount({ ...config, schedule }, Date.now()));

  ipcMain.handle('summary:yesterday', () => {
    const wd = scheduler.addDays(engine.workday, -1);
    const r = storage.readWorkdayEvents(wd);
    const s = stats.computeDayStats(r.events, config, wd);
    const { events: yEvents } = storage.readWorkdayEvents(scheduler.addDays(wd, -1));
    const yesterday = yEvents.length
      ? stats.computeDayStats(yEvents, config, scheduler.addDays(wd, -1)) : null;
    const lw = scheduler.addDays(wd, -7);
    const { events: lwEvents } = storage.readWorkdayEvents(lw);
    const lastWeek = lwEvents.length ? stats.computeDayStats(lwEvents, config, lw) : null;
    return summaryMod.buildSummary({
      stats: s, yesterday, lastWeek, config, events: r.events,
      workday: wd, overtimeHours: 0, isOvertimeEnd: false,
      consecutiveDays: consecutiveGoalDays(wd)
    });
  });

  ipcMain.handle('config:get', () => config);

  ipcMain.handle('config:set', (e, patch) => {
    const candidate = JSON.parse(JSON.stringify(config));
    deepMerge(candidate, patch);
    const check = storage.validateConfig(candidate);
    if (!check.ok) return { ok: false, error: check.message };
    const scheduleChanged = JSON.stringify(config.schedule) !== JSON.stringify(candidate.schedule);
    config = candidate;
    storage.saveConfig(config);
    engine.config = config;
    if (idle) idle.config = config;
    if (windows) windows.config = config;   // 确认框等窗口按最新主题着色
    app.setLoginItemSettings({ openAtLogin: !!config.system.autostart });
    engine.rebuild();
    refreshAfternoonEnd();
    // 改了作息后，若新的下班时刻尚未到达，允许再次给一次到点提示；
    // 上班特效按新作息重新判定
    if (scheduleChanged) {
      offWorkReachedFired = Date.now() >= cachedAfternoonEnd;
      workStartShown.clear();
      bootEffectChecked = false;
    }
    if (tray) tray.setState({}); // 加班步长变更需立即重建托盘菜单
    if (scheduleChanged) showToast(C.COPY.toast.scheduleUpdated);
    return { ok: true, config };
  });

  ipcMain.handle('setup:complete', (e, form) => {
    deepMerge(config, form);
    config.setup_done = true;
    storage.saveConfig(config);
    firstRun = false;
    engine = newEngine();
    engine.start();
    if (!tickTimer) startTick();
    if (!idle) setupIdle();
    showToast(C.COPY.toast.started);
    if (!config.system.start_minimized) windows.showMain();
    return { ok: true, config };
  });

  ipcMain.handle('action:alert', (e, action, id) => {
    const isNotice = !!(windows.currentAlert && windows.currentAlert.notice);
    // notice 是「倒计时到点提示」，不是健康提醒：不写事件、不推进引擎计时
    const ok = isNotice ? true : engine.resolve(action, id);
    windows.closeAlert();
    if (isNotice) noticeClosed();
    return ok;
  });

  ipcMain.handle('action:mute', () => {
    toggleMute();
    return tray.muted;
  });

  ipcMain.handle('mode:set', (e, mode, minutes) => applyMode(mode, minutes));

  ipcMain.handle('overtime:set', (e, hours) => {
    engine.setOvertime(hours);
    tray.setState({ overtime: true });
    showToast('已延长加班 ' + hours + ' 小时');
    return true;
  });

  ipcMain.handle('overtime:end', () => {
    engine.endOvertime();
    tray.setState({ overtime: false });
    // 加班结束即代表当日收尾，先置位阻止 17:40 后每秒 tick 补弹普通小结
    offWorkFired = true;
    notifyCountdownZero('overtimeEnd', { summaryAfter: true, isOvertimeEnd: true });
    return true;
  });

  ipcMain.handle('water:manual', (e, ml) => {
    const value = Math.max(50, Math.min(1000, Number(ml) || config.cup_ml));
    storage.appendEvent({
      ts: new Date().toISOString(),
      workday: engine.workday,
      type: 'water',
      event: 'manual_water',
      value
    });
    showEffectForScene(['water'], 'effect-manual-water-ml');
    return todayStats();
  });

  ipcMain.handle('manual:mark', (e, type) => {
    storage.appendEvent({
      ts: new Date().toISOString(),
      workday: engine.workday,
      type,
      event: 'complete',
      value: type === 'water' ? config.cup_ml : null
    });
    if (C.TYPE_LABEL[type]) showEffectForScene([type], 'effect-manual-' + type);
    return todayStats();
  });

  ipcMain.handle('stats:get', (e, workday) => todayStats(workday));

  ipcMain.handle('stats:timeline', () => {
    const wd = engine.workday;
    const { events } = storage.readWorkdayEvents(wd);
    const intervals = stats.buildModeIntervals(events, wd).all;
    const sitMarks = events
      .filter(e => e.type === 'sit' && e.event === 'complete')
      .map(e => new Date(e.ts).getTime());
    return { intervals, sitMarks };
  });

  ipcMain.handle('stats:range', () => {
    const wds = stats.rollingWorkdays(engine.workday);
    return wds.map(wd => {
      const { events } = storage.readWorkdayEvents(wd);
      return stats.computeDayStats(events, config, wd);
    });
  });

  ipcMain.handle('export:csv', async () => {
    const wds = stats.rollingWorkdays(engine.workday);
    const csv = storage.exportCSV(wds);
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '导出记录 CSV',
      defaultPath: 'desk-health-records.csv',
      filters: [{ name: 'CSV 文件', extensions: ['csv'] }]
    });
    if (canceled || !filePath) return { ok: false };
    fs.writeFileSync(filePath, csv, 'utf8');
    return { ok: true, filePath };
  });

  ipcMain.handle('export:config', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '导出配置',
      defaultPath: 'desk-health-config.json',
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    });
    if (canceled || !filePath) return { ok: false };
    fs.writeFileSync(filePath, storage.exportConfig(), 'utf8');
    return { ok: true, filePath };
  });

  ipcMain.handle('import:config', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: '导入配置',
      properties: ['openFile'],
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    });
    if (canceled || !filePaths.length) return { ok: false, canceled: true };
    const ok = await windows.confirm({
      title: '导入配置',
      message: '导入将覆盖当前配置，确定继续吗？',
      detail: '当前的身高体重、提醒间隔与作息设置都会被文件里的内容替换。',
      confirmText: '覆盖导入',
      tone: 'danger'
    });
    if (!ok) return { ok: false, canceled: true };
    try {
      const imported = storage.importConfig(fs.readFileSync(filePaths[0], 'utf8'));
      config = imported;
      engine.config = config;
      if (idle) idle.config = config;
      if (windows) windows.config = config;
      engine.rebuild();
      refreshAfternoonEnd();
      app.setLoginItemSettings({ openAtLogin: !!config.system.autostart });
      if (tray) tray.setState({});
      return { ok: true, config };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('data:clear', async (e, scope) => {
    const ok = await windows.confirm({
      title: scope === 'today' ? '清空今日记录' : '清空全部记录',
      message: scope === 'today' ? '确定清空今日记录吗？' : '确定清空全部历史记录吗？',
      detail: scope === 'today'
        ? '今日的饮水、起身、护眼记录会归零，配置不受影响。'
        : '此操作不可撤销，历史统计与今日记录都会被删除。',
      confirmText: '清空',
      tone: 'danger'
    });
    if (!ok) return false;
    storage.clearData(scope);
    storage.log('info', 'data.cleared', { result: scope });
    return true;
  });

  ipcMain.handle('summary:close', () => {
    windows.closeSummary();
    return true;
  });

  ipcMain.handle('summary:card-dismiss', () => {
    summaryFlags['yesterdayCard'] = false;
    saveFlags();
    return true;
  });

  ipcMain.handle('diagnostics:export', async () => {
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '导出诊断日志',
      defaultPath: 'desk-health-diagnostics.log',
      filters: [{ name: '日志文件', extensions: ['log', 'txt'] }]
    });
    if (canceled || !filePath) return { ok: false };
    const ok = await windows.confirm({
      title: '导出诊断日志',
      message: '导出内容仅含时间戳、状态切换、错误码与配置项名，不含身高、体重、饮水毫升值与作息时间原值。',
      confirmText: '确认导出'
    });
    if (!ok) return { ok: false };
    fs.writeFileSync(filePath, storage.readDiagnosticsLog(), 'utf8');
    return { ok: true, filePath };
  });
}

function newEngine() {
  return new TimerEngine({
    config,
    onAlert: (alert) => {
      // 会议/专注/休息：不弹窗，但本次倒计时归零仍必须留一次可感知提示；
      // 且必须 resolve 清掉 activeAlert，否则状态机会一直悬挂、后续提醒全部不再触发。
      if (engine.mode === 'meeting' || engine.mode === 'focus' || engine.mode === 'rest') {
        engine.resolve('skip', alert.id, true);
        notifyCountdownZero('suppressed');
        return;
      }
      isForegroundFullscreen((fullscreen) => {
        if (fullscreen) {
          // 全屏视频/演示/游戏：不弹窗，但发托盘气泡 + 主窗口 toast，不再静默丢弃
          engine.resolve('skip', alert.id, true);
          tray.setState({ sitWarn: false });
          notifyCountdownZero('suppressed');
          return;
        }
        // 常规提醒（护眼/补水/久坐，可能三合一）统一改为全屏动画特效
        showEffectForAlert(alert);
      });
    },
    onStateChange: (state) => { storage.log('info', 'engine.state', { state }); },
    onFrozenDue: (types, now) => {
      // 空闲/午休这类系统冻结不属于用户主动免打扰：倒计时归零仍要播全屏动画。
      // 纯展示不 resolve 引擎——冻结期网格点由 leaveIdle / 下午重锚统一校正。
      if (isEffectSuppressed() || !claimCountdownEffect(now)) return;
      showEffectForScene(types, 'effect-frozen-' + now);
    },
    onEvent: (event) => storage.appendEvent(event),
    onMessage: showToast,
    onLog: (level, code, meta) => storage.log(level, code, meta)
  });
}

function setupIdle() {
  idle = new IdleDetector({
    config,
    onIdle: (since) => engine.enterIdle(since),
    onActive: (now) => engine.leaveIdle(now),
    onSuspend: () => engine.handleSuspend(),
    onResume: () => engine.handleResume()
  });
  idle.start();
}

function onTrayAction(action, value) {
  switch (action) {
    case 'toggle-main': windows.toggleMain(); break;
    case 'open-main': windows.showMain(); break;
    case 'open-settings': windows.showMain('settings'); break;
    case 'open-about': windows.showMain('about'); break;
    case 'mode':
      applyMode((value === 'focus' || value === 'meeting') && engine.mode === value ? 'normal' : value);
      break;
    case 'preview-effect':
      // 手动预览：五场景轮播，时长放宽到 10 秒便于逐个看清
      showEffectForScene(['start', 'eye', 'water', 'sit', 'end'], 'effect-preview', { totalMs: 10000 });
      break;
    case 'manual-water':
      storage.appendEvent({
        ts: new Date().toISOString(), workday: engine.workday,
        type: 'water', event: 'manual_water', value: config.cup_ml
      });
      showEffectForScene(['water'], 'effect-manual-water');
      break;
    case 'manual-eye':
    case 'manual-sit': {
      const t = action === 'manual-eye' ? 'eye' : 'sit';
      storage.appendEvent({
        ts: new Date().toISOString(), workday: engine.workday,
        type: t, event: 'complete', value: null
      });
      showEffectForScene([t], 'effect-manual-' + t);
      break;
    }
    case 'overtime': engine.setOvertime(value); tray.setState({ overtime: true }); break;
    case 'overtime-end': engine.endOvertime(); tray.setState({ overtime: false }); triggerSummary(true); break;
    case 'quit': app.quit(); break;
    default: break;
  }
}

/** 统一模式切换入口：手动切换会取消旧定时器，时长取配置（可显式覆盖） */
function applyMode(mode, minutes) {
  for (const timer of modeTimers.values()) clearTimeout(timer);
  modeTimers.clear();
  engine.setMode(mode);
  tray.setState({ mode: engine.mode });
  const duration = minutes || (mode === 'focus' ? config.scene.focus_min
    : mode === 'meeting' ? config.scene.meeting_min : 0);
  if ((mode === 'focus' || mode === 'meeting') && duration > 0) {
    modeTimers.set(mode, setTimeout(() => {
      modeTimers.delete(mode);
      if (engine.mode === mode) applyMode('normal');
    }, duration * 60 * 1000));
  }
  return engine.mode;
}

// 托盘静音与 IPC 共用同一实现
function toggleMute() {
  tray.setState({ muted: !tray.muted });
  if (tray.muted) {
    engine.addFreeze('mute');
    if (muteTimer) clearTimeout(muteTimer);
    muteTimer = setTimeout(() => {
      tray.setState({ muted: false });
      engine.removeFreeze('mute');
      muteTimer = null;
    }, 60 * 60 * 1000);
  } else {
    engine.removeFreeze('mute');
    if (muteTimer) { clearTimeout(muteTimer); muteTimer = null; }
  }
}

app.on('ready', () => {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  storage.init();
  installAppMenu();
  firstRun = !fs.existsSync(storage.configPath());
  config = storage.loadConfig();
  summaryFlags = loadFlags();
  promotePendingSummaries();

  storage.cleanup();
  storage.log('info', 'app.started', {});

  app.setLoginItemSettings({ openAtLogin: !!config.system.autostart });

  windows = new WindowManager({
    config,
    icon: ICON,
    onAlertAction: (action, id) => {
      const isNotice = !!(windows.currentAlert && windows.currentAlert.notice);
      if (!isNotice) engine.resolve(action, id);
      windows.closeAlert();
      if (isNotice) noticeClosed();
    },
    onSummaryClosed: () => saveFlags()
  });

  tray = new TrayManager({
    getConfig: () => config,
    confirm: (opts) => (windows ? windows.confirm(opts) : Promise.resolve(false)),
    onAction: (action, value) => {
      if (action === 'mute') toggleMute();
      else onTrayAction(action, value);
    }
  });
  tray.create();

  engine = newEngine();
  registerIPC();

  if (firstRun || !config.setup_done) {
    windows.showMain('setup');
  } else {
    engine.start();
    startTick();
    setupIdle();
    if (!config.system.start_minimized) windows.showMain();
    else showToast('已开始运行，已最小化到托盘');
  }

  app.on('second-instance', () => windows.showMain());
});

app.on('window-all-closed', (e) => {
  // 托盘常驻，不因窗口关闭退出
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) windows.showMain();
});

app.on('before-quit', () => {
  quitting = true;
  if (windows) windows.setQuitting();
  if (tickTimer) clearInterval(tickTimer);
  for (const timer of modeTimers.values()) clearTimeout(timer);
  persistSummary();
  if (idle) idle.stop();
  storage.log('info', 'app.stopped', {});
});

'use strict';

const fs = require('fs');
const path = require('path');
const { app, ipcMain, BrowserWindow, dialog } = require('electron');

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
let statsCache = { key: '', value: null };
function todayStats(workday) {
  const wd = workday || engine.workday;
  const key = [wd, storage.getEventVersion(), engine.overtimeHours,
    config.schedule.am_start, config.schedule.am_end, config.schedule.pm_start, config.schedule.pm_end,
    config.body.height_cm, config.body.weight_kg, config.body.use_algorithm, config.body.manual_target_ml
  ].join('|');
  if (statsCache.key === key && statsCache.value) return statsCache.value;
  const { events } = storage.readWorkdayEvents(wd);
  const value = stats.computeDayStats(events, config, wd, engine.overtimeHours);
  statsCache = { key, value };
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

function triggerSummary(isOvertimeEnd = false) {
  const wd = engine.workday;
  const key = wd + (isOvertimeEnd ? '-ot' : '');
  if (summaryFlags[key]) return;

  const mode = engine.mode;
  if (summaryMod.isBlockingMode(mode) || engine.hasFreeze('idle')) {
    summaryFlags['pending-' + key] = Date.now();
    saveFlags();
    if (!summaryTimer) {
      summaryTimer = setInterval(() => {
        const pend = Object.keys(summaryFlags).filter(k => k.startsWith('pending-'));
        for (const p of pend) {
          if (Date.now() - summaryFlags[p] >= C.MIN_SUMMARY_INTERVAL_MS) {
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
let napWakeFired = false;
let persistTick = 0;
let lastTickWorkday = scheduler.workdayOf(Date.now());
let cachedAfternoonEnd = 0; // 下班时刻缓存，仅在跨天/改作息/改加班时刷新

function refreshAfternoonEnd() {
  const afternoon = scheduler.buildSegments(config.schedule, engine.workday, 0)
    .find(s => s.name === 'afternoon');
  cachedAfternoonEnd = afternoon ? afternoon.end : 0;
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
        napWakeFired = false;
        refreshAfternoonEnd();
      }
      // 到达下午下班时间且用户在位 -> 下班小结
      if (cachedAfternoonEnd && now >= cachedAfternoonEnd && !offWorkFired && engine.overtimeHours === 0) {
        offWorkFired = true;
        triggerSummary(false);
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
          snapshot: snap,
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
  ipcMain.on('alert-hover', (e, paused) => windows.setHover(paused));
  ipcMain.on('alert-drag', (e, dx, dy) => windows.moveAlert(dx, dy));

  ipcMain.handle('state:get', () => {
    const snap = engine.getSnapshot();
    const { partialCorrupt } = storage.readWorkdayEvents(snap.workday);
    return {
      snapshot: snap,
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
    app.setLoginItemSettings({ openAtLogin: !!config.system.autostart });
    engine.rebuild();
    refreshAfternoonEnd();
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
    const ok = engine.resolve(action, id);
    windows.closeAlert();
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
    triggerSummary(true);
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
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['取消', '确认覆盖'],
      defaultId: 0,
      message: '导入将覆盖当前配置，确定继续吗？'
    });
    if (response !== 1) return { ok: false, canceled: true };
    try {
      const imported = storage.importConfig(fs.readFileSync(filePaths[0], 'utf8'));
      config = imported;
      engine.config = config;
      if (idle) idle.config = config;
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
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['取消', '确认清空'],
      defaultId: 0,
      message: scope === 'today' ? '确定清空今日记录吗？' : '确定清空全部历史记录吗？此操作不可撤销。'
    });
    if (response !== 1) return false;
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
    const { response } = await dialog.showMessageBox({
      type: 'info',
      buttons: ['取消', '确认导出'],
      message: '导出内容仅含时间戳、状态切换、错误码与配置项名，不含身高、体重、饮水毫升值与作息时间原值。'
    });
    if (response !== 1) return { ok: false };
    fs.writeFileSync(filePath, storage.readDiagnosticsLog(), 'utf8');
    return { ok: true, filePath };
  });
}

function newEngine() {
  return new TimerEngine({
    config,
    onAlert: (alert) => {
      // 场景模式优先级：会议/专注/休息 => 不弹窗
      if (engine.mode === 'meeting' || engine.mode === 'focus' || engine.mode === 'rest') return;
      isForegroundFullscreen((fullscreen) => {
        if (fullscreen) {
          // 全屏视频/演示/游戏：仅托盘变色，丢弃本次提醒
          engine.resolve('skip', alert.id, true);
          tray.setState({ sitWarn: false });
          return;
        }
        const payload = buildAlertPayload(alert);
        windows.showAlert(alert, payload);
      });
    },
    onStateChange: (state) => { storage.log('info', 'engine.state', { state }); },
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
    case 'manual-water':
      storage.appendEvent({
        ts: new Date().toISOString(), workday: engine.workday,
        type: 'water', event: 'manual_water', value: config.cup_ml
      });
      break;
    case 'manual-eye':
    case 'manual-sit':
      storage.appendEvent({
        ts: new Date().toISOString(), workday: engine.workday,
        type: action === 'manual-eye' ? 'eye' : 'sit', event: 'complete', value: null
      });
      break;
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
      engine.resolve(action, id);
      windows.closeAlert();
    },
    onSummaryClosed: () => saveFlags()
  });

  tray = new TrayManager({
    getConfig: () => config,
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

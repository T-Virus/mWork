'use strict';

const assert = require('assert');
const path = require('path');

const C = require('../src/main/constants');
const scheduler = require('../src/main/scheduler');
const stats = require('../src/main/statistics');
const summary = require('../src/main/summary');
const { TimerEngine } = require('../src/main/timerEngine');
const storage = require('../src/main/storage');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log('  PASS  ' + name);
    passed++;
  } catch (e) {
    console.log('  FAIL  ' + name);
    console.log('        ' + (e && e.message ? e.message : e));
    failed++;
  }
}

const cfg = JSON.parse(JSON.stringify(C.DEFAULT_CONFIG));

console.log('\n=== V1.2 核心算法验证 ===\n');

// ---------- 附录 A ----------
test('附录 A：默认作息全天 33 条初始时刻表', () => {
  const list = scheduler.buildInitialSchedule(cfg, '2026-12-08');
  assert.strictEqual(list.length, 33);
  const expected = [
    '09:20|eye', '09:30|water', '09:40|eye', '09:45|sit',
    '10:00|eye+water', '10:20|eye', '10:30|water+sit', '10:40|eye',
    '11:00|eye+water', '11:15|sit', '11:20|eye', '11:30|water', '11:40|eye',
    '13:50|eye', '14:00|water', '14:10|eye', '14:15|sit', '14:30|eye+water',
    '14:50|eye', '15:00|water+sit', '15:10|eye', '15:30|eye+water', '15:45|sit',
    '15:50|eye', '16:00|water', '16:10|eye', '16:30|eye+water+sit', '16:50|eye',
    '17:00|water', '17:10|eye', '17:15|sit', '17:30|eye+water', '17:50|eye'
  ];
  const actual = list.map(e => e.minuteLabel + '|' + e.types.join('+'));
  assert.deepStrictEqual(actual, expected);
});

test('附录 A：16:30 三合一 + 13:50 唤醒标记', () => {
  const list = scheduler.buildInitialSchedule(cfg, '2026-12-08');
  const triple = list.find(e => e.minuteLabel === '16:30');
  assert.strictEqual(triple.types.length, 3);
  assert.deepStrictEqual(triple.types, ['eye', 'water', 'sit']);
  const wake = list.filter(e => e.wake);
  assert.strictEqual(wake.length, 1);
  assert.strictEqual(wake[0].minuteLabel, '13:50');
});

test('原始触发 42 次，合并减少 9 次', () => {
  const list = scheduler.buildInitialSchedule(cfg, '2026-12-08');
  const raw = list.reduce((n, e) => n + e.types.length, 0);
  assert.strictEqual(raw, 42);
  assert.strictEqual(raw - list.length, 9);
});

// ---------- 中途启动 ----------
test('10:15 启动：护眼 10:20，补水/久坐 10:30 合并', () => {
  const t = scheduler.dateAt('2026-12-08', 10 * 60 + 15);
  const list = scheduler.buildInitialSchedule(cfg, '2026-12-08');
  const next = {};
  for (const type of C.TYPES) {
    const times = [];
    for (const e of list) if (e.types.includes(type) && e.ts >= t) times.push(e.minuteLabel);
    next[type] = times[0];
  }
  assert.strictEqual(next.eye, '10:20');
  assert.strictEqual(next.water, '10:30');
  assert.strictEqual(next.sit, '10:30');
});

test('越界丢弃：不生成晚于 18:00 的提醒', () => {
  const list = scheduler.buildInitialSchedule(cfg, '2026-12-08');
  const end = scheduler.dateAt('2026-12-08', 18 * 60);
  assert.ok(list.every(e => e.ts < end));
  assert.strictEqual(list[list.length - 1].minuteLabel, '17:50');
});

test('下午段只剩 10 分钟时不生成越界提醒', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  c.schedule.pm_start = '17:50';
  c.schedule.pm_end = '18:00';
  const list = scheduler.buildInitialSchedule(c, '2026-12-08');
  assert.strictEqual(list.filter(e => e.segment === 'afternoon').length, 0);
  assert.ok(list.every(e => e.ts < scheduler.dateAt('2026-12-08', 18 * 60)));
});

// ---------- 校验 ----------
test('跨零点作息被拒绝', () => {
  const r = scheduler.validateSchedule({
    am_start: '22:00', am_end: '23:30', pm_start: '00:00', pm_end: '06:00'
  });
  // 22:00 起，pmE=360 <= amS=1320 -> cross_midnight
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'cross_midnight');
});

test('正常作息校验通过', () => {
  assert.strictEqual(scheduler.validateSchedule(cfg.schedule).ok, true);
});

// ---------- 饮水量算法 ----------
test('FR-07 四示例：2450 / 1750 / 1500 / 3000 ml', () => {
  const mk = (h, w) => {
    const c = JSON.parse(JSON.stringify(cfg));
    c.body.height_cm = h;
    c.body.weight_kg = w;
    c.body.use_algorithm = true;
    return stats.waterTarget(c);
  };
  assert.strictEqual(mk(175, 70), 2450);
  assert.strictEqual(mk(160, 50), 1750);
  assert.strictEqual(mk(155, 40), 1500);
  assert.strictEqual(mk(180, 95), 3000);
});

test('BMI 边界：24 取 37.5，28 取 40', () => {
  const mk = (h, w) => {
    const c = JSON.parse(JSON.stringify(cfg));
    c.body.height_cm = h; c.body.weight_kg = w; c.body.use_algorithm = true;
    return stats.waterTarget(c);
  };
  // 身高 170，体重 69.36 -> BMI 24.0
  assert.strictEqual(mk(170, 69.36), Math.round(69.36 * 37.5 / 50) * 50);
  // 身高 170，体重 80.92 -> BMI 28.0，raw 3236.8 超过上限 3000
  assert.strictEqual(mk(170, 80.92), 3000);
});

test('手动目标不被算法覆盖', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  c.body.use_algorithm = false;
  c.body.manual_target_ml = 2200;
  assert.strictEqual(stats.waterTarget(c), 2200);
});

// ---------- 工作日分界 ----------
test('今日饮水量：补水完成 + 手动加水，不重复计数', () => {
  const ev = [
    { ts: new Date(scheduler.dateAt('2026-12-08', 9 * 60 + 30)).toISOString(),
      workday: '2026-12-08', type: 'water', event: 'complete', value: 200 },
    { ts: new Date(scheduler.dateAt('2026-12-08', 10 * 60)).toISOString(),
      workday: '2026-12-08', type: 'water', event: 'manual_water', value: 200 }
  ];
  const s = stats.computeDayStats(ev, cfg, '2026-12-08');
  assert.strictEqual(s.water_ml, 400);
});

test('04:00 分界：0:30 归前一天，4:00 归当天', () => {
  const d0 = scheduler.dateAt('2026-12-09', 30);
  const d4 = scheduler.dateAt('2026-12-09', 4 * 60);
  assert.strictEqual(scheduler.workdayOf(d0), '2026-12-08');
  assert.strictEqual(scheduler.workdayOf(d4), '2026-12-09');
});

// ---------- 统计口径 ----------
test('最长连续久坐 / 专注口径', () => {
  const ev = [];
  const push = (time, type, event, value = null) => ev.push({
    ts: new Date(scheduler.dateAt('2026-12-08', time)).toISOString(),
    workday: '2026-12-08', type, event, value
  });
  push(9 * 60 + 45, 'sit', 'complete');
  push(10 * 60 + 30, 'sit', 'complete');
  // 下午段按网格起身，避免 13:30–18:00 整段被计为一次久坐
  [14 * 60 + 15, 15 * 60, 15 * 60 + 45, 16 * 60 + 30, 17 * 60 + 15]
    .forEach(t => push(t, 'sit', 'complete'));
  const s = stats.computeDayStats(ev, cfg, '2026-12-08');
  // 上午段 09:00-12:00：09:00→09:45(45), 09:45→10:30(45), 10:30→12:00(90)
  assert.strictEqual(s.max_sit_min, 90);
  assert.strictEqual(s.sit_cnt, 7);
});

test('空闲不打断久坐但不计入时长', () => {
  const ev = [{
    ts: new Date(scheduler.dateAt('2026-12-08', 9 * 60)).toISOString(),
    workday: '2026-12-08', type: 'system', event: 'mode_change', mode: 'idle', value: null
  }, {
    ts: new Date(scheduler.dateAt('2026-12-08', 10 * 60)).toISOString(),
    workday: '2026-12-08', type: 'system', event: 'mode_change', mode: 'active', value: null
  }];
  [14 * 60 + 15, 15 * 60, 15 * 60 + 45, 16 * 60 + 30, 17 * 60 + 15]
    .forEach(t => ev.push({
      ts: new Date(scheduler.dateAt('2026-12-08', t)).toISOString(),
      workday: '2026-12-08', type: 'sit', event: 'complete', value: null
    }));
  const s = stats.computeDayStats(ev, cfg, '2026-12-08');
  // 09:00-12:00 中 09:00-10:00 空闲：净久坐 120 分钟
  assert.strictEqual(s.max_sit_min, 120);
  assert.ok(Math.abs(s.idle_min - 60) <= 1);
});

// ---------- 计时器状态机 ----------
function withFrozenNow(ts, fn) {
  const real = Date.now;
  Date.now = () => ts;
  try { fn(); } finally { Date.now = real; }
}

test('FR-02 AC5：点已完成后该类型下一次 = 当前时刻 + 周期', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const t = scheduler.dateAt('2026-12-08', 9 * 60 + 20);
  withFrozenNow(t, () => {
    const eng = new TimerEngine({ config: c });
    eng.start();
    assert.strictEqual(eng.timers.eye.nextTime, t);
    eng.activeAlert = { id: 'a1', types: ['eye'] };
    eng.resolve('complete', 'a1');
    assert.strictEqual(eng.timers.eye.nextTime, t + 20 * 60 * 1000);
    // 其余类型不受影响
    assert.strictEqual(eng.timers.water.nextTime, scheduler.dateAt('2026-12-08', 9 * 60 + 30));
  });
});

test('FR-04 AC1：稍后最多 2 次，第 3 次无稍后', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const t = scheduler.dateAt('2026-12-08', 9 * 60 + 20);
  let clock = t;
  const real = Date.now;
  Date.now = () => clock;
  try {
    const eng = new TimerEngine({ config: c });
    eng.start();
    eng.activeAlert = { id: 'a1', types: ['eye'], snoozeAllowed: true };
    eng.resolve('snooze', 'a1');
    assert.strictEqual(eng.timers.eye.snoozeCount, 1);
    clock += 5 * 60 * 1000;
    eng.activeAlert = { id: 'a2', types: ['eye'], snoozeAllowed: true };
    eng.resolve('snooze', 'a2');
    assert.strictEqual(eng.timers.eye.snoozeCount, 2);
    assert.strictEqual(eng.timers.eye.nextTime, clock + 5 * 60 * 1000);
    // 第三次到点不再提供稍后
    clock += 5 * 60 * 1000;
    eng.tick(clock);
    assert.strictEqual(eng.activeAlert.snoozeAllowed, false);
  } finally {
    Date.now = real;
  }
});

test('跳过回到网格：下一次 = 原网格点 + P', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const t = scheduler.dateAt('2026-12-08', 9 * 60 + 20);
  withFrozenNow(t, () => {
    const eng = new TimerEngine({ config: c });
    eng.start();
    eng.activeAlert = { id: 'a1', types: ['eye'] };
    eng.resolve('skip', 'a1');
    assert.strictEqual(eng.timers.eye.nextTime, scheduler.dateAt('2026-12-08', 9 * 60 + 40));
  });
});

test('FR-06 策略 A：空闲后久坐重置为 45 分钟', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const t = scheduler.dateAt('2026-12-08', 10 * 60 + 15);
  withFrozenNow(t, () => {
    const eng = new TimerEngine({ config: c });
    eng.start();
    eng.enterIdle(t - 3 * 60 * 1000);
    eng.leaveIdle(t);
    assert.strictEqual(eng.timers.sit.nextTime, t + 45 * 60 * 1000);
    // 护眼/补水续跑剩余
    assert.ok(eng.timers.eye.nextTime >= t);
  });
});

// ---------- 下班小结建议 ----------
test('FR-17：加班 ≥2 小时只给恢复类建议', () => {
  const s = {
    water_ml: 900, eye_cnt: 3, sit_cnt: 2,
    max_sit_min: 70, max_focus_min: 100,
    completion_rate: 0.5, overtime_min: 180
  };
  const r = summary.buildSummary({
    stats: s, yesterday: null, lastWeek: null,
    config: cfg, events: [], workday: '2026-12-08',
    overtimeHours: 3, isOvertimeEnd: true
  });
  assert.ok(r.isOvertime);
  assert.ok(r.modules.advice.some(a => a.includes('拉伸')));
  assert.ok(r.modules.advice.some(a => a.includes('提前入睡')));
  assert.ok(!r.modules.advice.some(a => a.includes('快走'))); // 不叠加运动强度
  assert.ok(r.modules.overtime);
});

test('FR-17：完成率 ≥80% 只给肯定 + 保持建议', () => {
  const s = {
    water_ml: 2000, eye_cnt: 10, sit_cnt: 5,
    max_sit_min: 30, max_focus_min: 40,
    completion_rate: 0.85, overtime_min: 0
  };
  const r = summary.buildSummary({
    stats: s, yesterday: null, lastWeek: null,
    config: cfg, events: [], workday: '2026-12-08'
  });
  assert.strictEqual(r.modules.advice.length, 1);
  assert.ok(r.modules.advice[0].includes('保持'));
});

// ---------- 全量核查补充覆盖 ----------
test('休息日判定：周末默认休息，可按周配置', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  assert.strictEqual(scheduler.isWorkday(c, '2026-12-12'), false); // 周六
  assert.strictEqual(scheduler.isWorkday(c, '2026-12-13'), false); // 周日
  assert.strictEqual(scheduler.isWorkday(c, '2026-12-08'), true);  // 周二
  c.rest_days.workdays = [1, 2, 3, 4, 5, 6, 7];
  assert.strictEqual(scheduler.isWorkday(c, '2026-12-12'), true);
});

test('休息日引擎全冻结，不触发任何提醒', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const t = scheduler.dateAt('2026-12-12', 9 * 60 + 20);
  let fired = 0;
  withFrozenNow(t, () => {
    const eng = new TimerEngine({ config: c, onAlert: () => fired++ });
    eng.start();
    assert.strictEqual(eng.state, C.TIMER_STATES.IDLE);
    eng.tick(scheduler.dateAt('2026-12-12', 10 * 60));
    assert.strictEqual(fired, 0);
  });
});

test('空闲进出写入 mode_change 事件，统计区间可闭合', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const evs = [];
  const t = scheduler.dateAt('2026-12-08', 10 * 60 + 15);
  withFrozenNow(t, () => {
    const eng = new TimerEngine({ config: c, onEvent: e => evs.push(e) });
    eng.start();
    eng.enterIdle(t - 3 * 60 * 1000);
    eng.leaveIdle(t);
  });
  assert.ok(evs.some(e => e.event === 'mode_change' && e.mode === 'idle'));
  assert.ok(evs.some(e => e.event === 'mode_change' && e.mode === 'active'));
});

test('休眠恢复按策略 A 重置久坐计时', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const t = scheduler.dateAt('2026-12-08', 10 * 60 + 15);
  let clock = t;
  const real = Date.now;
  Date.now = () => clock;
  try {
    const eng = new TimerEngine({ config: c });
    eng.start();
    eng.handleSuspend();
    clock += 2 * 60 * 60 * 1000;
    eng.handleResume();
    assert.strictEqual(eng.timers.sit.nextTime, clock + 45 * 60 * 1000);
  } finally {
    Date.now = real;
  }
});

test('分摊提示按实际剩余补水网格次数计算', () => {
  const t = scheduler.dateAt('2026-12-08', 10 * 60 + 30);
  assert.ok(scheduler.remainingWaterCount(cfg, t) > 0);
  assert.strictEqual(scheduler.remainingWaterCount(cfg, scheduler.dateAt('2026-12-08', 18 * 60)), 0);
});

test('连续达标天数基于完成率统计', () => {
  const map = {
    '2026-12-08': { reached_goal: true },
    '2026-12-07': { reached_goal: true },
    '2026-12-06': { reached_goal: false }
  };
  assert.strictEqual(stats.consecutiveGoalDays(map, '2026-12-08'), 2);
});

// ---------- 性能优化回归（确保缓存不改变可见行为） ----------

test('预览分钟缓存：同一分钟内复用，跨分钟自动刷新', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const t = scheduler.dateAt('2026-12-08', 9 * 60 + 10);
  const real = Date.now;
  Date.now = () => t;
  try {
    const eng = new TimerEngine({ config: c });
    eng.start();
    const a = eng.getSnapshot().nextHour;
    eng.now = t + 15000;          // 同一分钟内
    const b = eng.getSnapshot().nextHour;
    assert.strictEqual(a, b, '同分钟应命中缓存返回同一引用');
    eng.now = t + 61000;          // 跨分钟
    const d = eng.getSnapshot().nextHour;
    assert.notStrictEqual(a, d, '跨分钟应重算');
  } finally {
    Date.now = real;
  }
});

test('预览分钟缓存结果与直接计算完全一致', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const t = scheduler.dateAt('2026-12-08', 14 * 60 + 5);
  const real = Date.now;
  Date.now = () => t;
  try {
    const eng = new TimerEngine({ config: c });
    eng.start();
    const cached = eng.getSnapshot().nextHour;
    const direct = scheduler.previewNextHour(eng.schedule, t, 60);
    assert.deepStrictEqual(cached, direct);
  } finally {
    Date.now = real;
  }
});

test('作息变更后缓存的下一小时预览随网格更新', () => {
  const c = JSON.parse(JSON.stringify(cfg));
  const t = scheduler.dateAt('2026-12-08', 9 * 60 + 10);
  const real = Date.now;
  Date.now = () => t;
  try {
    const eng = new TimerEngine({ config: c });
    eng.start();
    const before = eng.getSnapshot().nextHour.length;
    c.schedule.pm_start = '15:00';
    eng.config = c;
    eng.rebuild();
    const after = eng.getSnapshot().nextHour.length;
    assert.strictEqual(before, after, '上午段预览不受下午作息改动影响');
    assert.ok(eng.previewCache.scheduleRef === eng.schedule, '缓存绑定当前网格引用');
  } finally {
    Date.now = real;
  }
});

// ---------- 全量核查修复回归 ----------
test('三合一点一次跳过，跳过率按弹窗计为 100% 而非 300%', () => {
  const ts = new Date(scheduler.dateAt('2026-12-08', 9 * 60 + 20)).toISOString();
  const ev = ['eye', 'water', 'sit'].map(t => ({
    ts, workday: '2026-12-08', type: t, event: 'skip', value: null
  }));
  const s = stats.computeDayStats(ev, cfg, '2026-12-08');
  assert.strictEqual(s.skip_cnt, 3);
  assert.strictEqual(s.alert_count, 1);
  assert.strictEqual(s.skip_rate, 1);
});

test('稍后不算跳过：snooze 后完成不拉高跳过率', () => {
  const ev = [{
    ts: new Date(scheduler.dateAt('2026-12-08', 9 * 60 + 20)).toISOString(),
    workday: '2026-12-08', type: 'eye', event: 'snooze', value: null
  }, {
    ts: new Date(scheduler.dateAt('2026-12-08', 9 * 60 + 25)).toISOString(),
    workday: '2026-12-08', type: 'eye', event: 'complete', value: null
  }];
  const s = stats.computeDayStats(ev, cfg, '2026-12-08');
  assert.strictEqual(s.skip_rate, 0);
});

test('FR-17：加班 ≥2 小时且完成率高，仍保留恢复建议', () => {
  const s = {
    water_ml: 2000, eye_cnt: 10, sit_cnt: 5,
    max_sit_min: 30, max_focus_min: 40,
    completion_rate: 0.85, overtime_min: 180
  };
  const r = summary.buildSummary({
    stats: s, yesterday: null, lastWeek: null,
    config: cfg, events: [], workday: '2026-12-08'
  });
  assert.ok(r.modules.advice.some(a => a.includes('提前入睡')),
    '恢复建议不得被"保持节奏"覆盖');
  assert.ok(r.modules.advice.some(a => a.includes('保持')));
});

test('配置校验：非法作息/身体/场景字段被拒绝，导入路径同样生效', () => {
  assert.strictEqual(storage.validateConfig(cfg).ok, true);
  const badSchedule = JSON.parse(JSON.stringify(cfg));
  badSchedule.schedule.pm_start = '19:00';
  assert.strictEqual(storage.validateConfig(badSchedule).ok, false);
  const badBody = JSON.parse(JSON.stringify(cfg));
  badBody.body.height_cm = 999;
  assert.strictEqual(storage.validateConfig(badBody).ok, false);
  const badScene = JSON.parse(JSON.stringify(cfg));
  badScene.scene.focus_min = -1;
  assert.strictEqual(storage.validateConfig(badScene).ok, false);
  const badVolume = JSON.parse(JSON.stringify(cfg));
  badVolume.presentation.volume = 200;
  assert.strictEqual(storage.validateConfig(badVolume).ok, false);
  assert.throws(() => storage.importConfig(JSON.stringify(badSchedule)));
});

test('下班倒计时：剩余秒数与进度基于实际工作段', () => {
  const at10 = scheduler.dateAt('2026-12-08', 10 * 60);
  const r = scheduler.offWorkProgress(cfg.schedule, '2026-12-08', 0, at10);
  assert.strictEqual(r.endAt, scheduler.dateAt('2026-12-08', 18 * 60));
  assert.strictEqual(r.remainSec, 8 * 3600);
  assert.ok(r.progress > 0 && r.progress < 100);
  assert.strictEqual(r.finished, false);
  // 加班 2 小时：结束时刻顺延，进度回退
  const ot = scheduler.offWorkProgress(cfg.schedule, '2026-12-08', 2, at10);
  assert.strictEqual(ot.endAt, scheduler.dateAt('2026-12-08', 20 * 60));
  assert.strictEqual(ot.remainSec, 10 * 3600);
  assert.ok(ot.progress < r.progress);
});

test('下班倒计时：到点后归零且进度封顶 100%', () => {
  const at19 = scheduler.dateAt('2026-12-08', 19 * 60);
  const r = scheduler.offWorkProgress(cfg.schedule, '2026-12-08', 0, at19);
  assert.strictEqual(r.remainSec, 0);
  assert.strictEqual(r.progress, 100);
  assert.strictEqual(r.finished, true);
});

test('下班倒计时：清晨上班前进度不为负', () => {
  const at7 = scheduler.dateAt('2026-12-08', 7 * 60);
  const r = scheduler.offWorkProgress(cfg.schedule, '2026-12-08', 0, at7);
  assert.strictEqual(r.progress, 0);
  assert.ok(r.remainSec > 0);
});

test('下班小结触发：休息日不弹、加班期间不弹、已弹不重复', () => {
  const end = scheduler.dateAt('2026-12-08', 18 * 60);
  const at19 = end + 60000;
  // 工作日 18:00 后应触发
  assert.strictEqual(scheduler.shouldFireOffWorkSummary({
    isRestDay: false, offWorkFired: false, overtimeHours: 0,
    nowTs: at19, afternoonEnd: end
  }), true);
  // 休息日：即使到点也不弹（无工作记录）
  assert.strictEqual(scheduler.shouldFireOffWorkSummary({
    isRestDay: true, offWorkFired: false, overtimeHours: 0,
    nowTs: at19, afternoonEnd: end
  }), false);
  // 加班期间：推迟到加班结束
  assert.strictEqual(scheduler.shouldFireOffWorkSummary({
    isRestDay: false, offWorkFired: false, overtimeHours: 1,
    nowTs: at19, afternoonEnd: end
  }), false);
  // 已弹过：不重复
  assert.strictEqual(scheduler.shouldFireOffWorkSummary({
    isRestDay: false, offWorkFired: true, overtimeHours: 0,
    nowTs: at19, afternoonEnd: end
  }), false);
  // 未到点：不弹
  assert.strictEqual(scheduler.shouldFireOffWorkSummary({
    isRestDay: false, offWorkFired: false, overtimeHours: 0,
    nowTs: end - 1, afternoonEnd: end
  }), false);
});

test('弹窗悬停暂停：窗口层停表时引擎兜底不提前清空 activeAlert', () => {
  const ev = [];
  let alert = null;
  const e = new TimerEngine({ config: JSON.parse(JSON.stringify(cfg)), onEvent: x => ev.push(x), onAlert: a => { alert = a; } });
  const t0 = Date.parse('2026-12-08T09:00:00');
  e.now = t0; e.lastTick = t0; e.rebuild();
  e.now = t0 + 21 * 60000; e.lastTick = e.now; e.tick(e.now);
  assert.ok(alert && e.activeAlert, '护眼提醒应触发');
  // 用户悬停：窗口层与引擎层同步暂停
  e.setAlertHoverPaused(true);
  e.now = t0 + 26 * 60000; e.lastTick = e.now; e.tick(e.now);
  assert.ok(e.activeAlert, '悬停超过自动关闭时间后 activeAlert 应仍在');
  assert.strictEqual(ev.filter(x => x.event === 'auto_close').length, 0, '不应写出 auto_close');
  // 用户此刻点完成：应成功记录
  assert.strictEqual(e.resolve('complete', alert.id), true, '悬停后点完成应生效');
  const done = ev.filter(x => x.event === 'complete');
  assert.strictEqual(done.length, 1, '应恰好记录一次完成');
  // 离开悬停后过期时间顺延，仍不误触发
  e.setAlertHoverPaused(false);
  assert.strictEqual(e.activeAlert, null);
});

test('静音冻结：期间到点逐点续跑，解冻后不集中补弹三合一', () => {
  const ev = [];
  let alert = null;
  const e = new TimerEngine({ config: JSON.parse(JSON.stringify(cfg)), onEvent: x => ev.push(x), onAlert: a => { alert = a; } });
  const t0 = Date.parse('2026-12-08T09:00:00');
  e.now = t0; e.lastTick = t0; e.rebuild();
  e.addFreeze('mute');
  // 静音跨越 09:20/09:30/09:45 三个网格点
  for (const m of [21, 31, 46]) {
    e.now = t0 + m * 60000; e.lastTick = e.now; e.tick(e.now);
  }
  assert.strictEqual(alert, null, '静音期间不应弹窗');
  // 解冻后下一秒：各计时器应已续跑到未来，不出现过期点合并补弹
  e.removeFreeze('mute');
  e.now = t0 + 47 * 60000; e.lastTick = e.now; e.tick(e.now);
  assert.strictEqual(alert, null, '解冻瞬间不应集中补弹');
  for (const type of ['eye', 'water', 'sit']) {
    assert.ok(e.timers[type].nextTime === null || e.timers[type].nextTime > e.now,
      type + ' 的 nextTime 应在未来');
  }
});

// FR: 卡片倒计时按约定周期网格计算，不超过各自周期（修复补水 57:20 > 30 分钟）
test('卡片倒计时按约定网格且封顶一个周期', () => {
  const cfg = JSON.parse(JSON.stringify(C.DEFAULT_CONFIG));
  cfg.schedule = { am_start: '08:30', am_end: '11:20', pm_start: '14:00', pm_end: '17:40' };
  // 截图时刻 16:02:40：补水应显示到下一网格 16:30 = 27:20，而非 57:20
  const now = Date.parse('2026-12-08T16:02:40');
  const c = scheduler.displayCountdowns(cfg.schedule, '2026-12-08', now);
  assert.ok(c.water <= 30 * 60 && c.water > 0, '补水倒计时应在 (0, 30min] 内，实际=' + c.water);
  assert.ok(c.eye <= 20 * 60 && c.eye > 0, '护眼倒计时应在 (0, 20min] 内');
  assert.ok(c.sit <= 45 * 60 && c.sit > 0, '久坐倒计时应在 (0, 45min] 内');
  // 恰好在网格点上：倒计时回到一个完整周期
  const onGrid = scheduler.displayCountdowns(cfg.schedule, '2026-12-08',
    Date.parse('2026-12-08T16:00:00'));
  assert.strictEqual(onGrid.water, 30 * 60, '16:00 网格点补水应显示满 30:00');
  // 下班后无非空倒计时
  const after = scheduler.displayCountdowns(cfg.schedule, '2026-12-08',
    Date.parse('2026-12-08T18:00:00'));
  assert.strictEqual(after.water, null, '下班后补水倒计时应为空');
  assert.strictEqual(after.eye, null);
});

// FR: 加班时长从事件推导，历史日不被"今天正在加班"的引擎状态污染
test('历史日统计不被当前加班状态污染，加班口径统一', () => {
  const cfg = JSON.parse(JSON.stringify(C.DEFAULT_CONFIG));
  const hist = '2026-12-01';
  const plain = [{ ts: hist + 'T10:00:00', workday: hist, type: 'water', event: 'complete', value: 200 }];
  // 查询历史日时外部加班参数应为 0；即便误传，也无事件时才会兜底
  const clean = stats.computeDayStats(plain, cfg, hist, 0);
  assert.strictEqual(clean.overtime_min, 0, '无加班事件的历史日加班时长应为 0');
  assert.strictEqual(clean.work_min, 450, '工作时长为上午+下午纯时段');

  // 历史加班日：有 start/end 事件，不依赖外部参数即可推导
  const otEvents = [
    { ts: hist + 'T18:00:00', workday: hist, type: 'system', event: 'overtime_start' },
    { ts: hist + 'T19:30:00', workday: hist, type: 'system', event: 'overtime_end' }
  ];
  const derived = stats.computeDayStats(otEvents, cfg, hist, 0);
  assert.strictEqual(derived.overtime_min, 90, '加班时长应从事件推导为 90 分钟');
  assert.strictEqual(derived.work_min, 540, 'work_min 应含加班段：450+90');
  // 外部参数与事件不一致时以事件为准（事件是真实记录）
  const withStaleParam = stats.computeDayStats(otEvents, cfg, hist, 5);
  assert.strictEqual(withStaleParam.overtime_min, 90, '事件已闭合时忽略外部加班参数');

  // 今天加班中：start 未闭合，用外部加班时长兜底
  const today = '2026-12-08';
  const ongoing = [{ ts: today + 'T18:00:00', workday: today, type: 'system', event: 'overtime_start' }];
  const ongoingStats = stats.computeDayStats(ongoing, cfg, today, 2);
  assert.strictEqual(ongoingStats.overtime_min, 120, '未闭合加班用外部时长兜底为 120 分钟');
});

// FR: 加班时段内卡片倒计时仍按加班网格显示，不提前消失
test('加班时段卡片倒计时含加班网格且封顶周期', () => {
  const cfg = JSON.parse(JSON.stringify(C.DEFAULT_CONFIG));
  cfg.schedule = { am_start: '08:30', am_end: '11:20', pm_start: '14:00', pm_end: '17:40' };
  const inOt = Date.parse('2026-12-08T17:45:00');
  const g = scheduler.displayCountdowns(cfg.schedule, '2026-12-08', inOt, ['eye', 'water'], 1);
  assert.ok(g.eye !== null && g.eye <= 20 * 60, '加班中护眼倒计时应在周期内');
  assert.ok(g.water !== null && g.water <= 30 * 60, '加班中补水倒计时应在周期内');
  // 加班结束后归 null
  const afterOt = scheduler.displayCountdowns(cfg.schedule, '2026-12-08',
    Date.parse('2026-12-08T18:45:00'), ['eye', 'water'], 1);
  assert.strictEqual(afterOt.eye, null, '加班结束后护眼倒计时为空');
  assert.strictEqual(afterOt.water, null, '加班结束后补水倒计时为空');
});

// FR: 渲染层局部变量名不得与 contextBridge 注入的全局属性同名。
// 历史 bug：alert.js 写 `const alertAPI = window.alertAPI`，与不可配置的
// window.alertAPI 冲突抛 SyntaxError，导致整段脚本不执行（文案空白、按钮失效）。
test('渲染层脚本顶层声明不与 contextBridge 全局名冲突', () => {
  const fs = require('fs');
  const root = path.join(__dirname, '..');
  const preloadDir = path.join(root, 'src/main');
  const globalNames = new Set();
  for (const f of fs.readdirSync(preloadDir).filter(f => f.startsWith('preload-') && f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(preloadDir, f), 'utf8');
    for (const m of src.matchAll(/exposeInMainWorld\(\s*['"]([^'"]+)['"]/g)) globalNames.add(m[1]);
  }
  assert.ok(globalNames.size >= 2, '应能解析出 preload 暴露的全局名');
  for (const [global, file] of [['alertAPI', 'alert.js'], ['deskAPI', 'app.js'], ['deskAPI', 'summary.js']]) {
    const src = fs.readFileSync(path.join(root, 'src/renderer', file), 'utf8');
    for (const m of src.matchAll(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
      assert.ok(!globalNames.has(m[1]),
        file + ' 顶层声明 `' + m[1] + '` 与 contextBridge 全局名冲突，会导致整段脚本不执行');
    }
    assert.ok(src.includes('window.' + global), file + ' 应通过 window.' + global + ' 取 API');
  }
});

// ---------- 倒计时归零提示（本轮修复守卫） ----------

// 下班「到点提示」与「小结」解耦：延长加班时小结推迟，但到点必须提示
test('下班到点提示：加班中仍触发、每天仅一次、休息日/未到点不触发', () => {
  const ts = (h, m) => new Date(2026, 11, 8, h, m, 0, 0).getTime();
  const end = ts(17, 40);
  const base = { isRestDay: false, offWorkReachedFired: false, nowTs: end, afternoonEnd: end };
  assert.strictEqual(scheduler.shouldFireOffWorkReached(base), true);
  assert.strictEqual(scheduler.shouldFireOffWorkReached({ ...base, overtimeHours: 1 }), true,
    '延长加班不能让 17:40 到点完全静默');
  assert.strictEqual(scheduler.shouldFireOffWorkReached({ ...base, offWorkReachedFired: true }), false);
  assert.strictEqual(scheduler.shouldFireOffWorkReached({ ...base, isRestDay: true }), false);
  assert.strictEqual(scheduler.shouldFireOffWorkReached({ ...base, nowTs: ts(17, 39) }), false);
  assert.strictEqual(scheduler.shouldFireOffWorkReached({ ...base, afternoonEnd: 0 }), false);
  // 小结原语义必须保持
  assert.strictEqual(scheduler.shouldFireOffWorkSummary({ isRestDay: false, offWorkFired: false,
    overtimeHours: 1, nowTs: end, afternoonEnd: end }), false);
  assert.strictEqual(scheduler.shouldFireOffWorkSummary({ isRestDay: false, offWorkFired: false,
    overtimeHours: 0, nowTs: end, afternoonEnd: end }), true);
});

// 静态接线守卫：抑制分支不静默丢弃、不悬挂 activeAlert；归零分支有统一提示
test('倒计时归零接线：抑制分支 resolve+提示，下班/加班结束有到点提示', () => {
  const fs = require('fs');
  const root = path.join(__dirname, '..');
  const idx = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  const win = fs.readFileSync(path.join(root, 'src/main/windows.js'), 'utf8');
  const a = idx.indexOf('onAlert: (alert) =>');
  const b = idx.indexOf('onStateChange:', a);
  const block = a >= 0 && b > a ? idx.slice(a, b) : '';
  const cut = block.indexOf('isForegroundFullscreen');
  const modePart = cut >= 0 ? block.slice(0, cut) : block;
  const fsPart = cut >= 0 ? block.slice(cut) : '';
  assert.ok(/resolve\(/.test(modePart), '免打扰抑制分支必须 resolve，否则 activeAlert 悬挂');
  assert.ok(/notifyCountdownZero|showToast|tray\.showMessage/.test(modePart), '免打扰抑制分支必须留提示');
  assert.ok(/resolve\(/.test(fsPart), '全屏抑制分支必须 resolve');
  assert.ok(/notifyCountdownZero|showToast|tray\.showMessage/.test(fsPart), '全屏抑制分支必须留提示');
  assert.ok(/shouldFireOffWorkReached/.test(idx), '下班归零需独立到点判定');
  assert.ok(/notifyCountdownZero\('offwork'/.test(idx), '下班归零需弹到点提示');
  assert.ok(/notifyCountdownZero\('overtimeEnd'/.test(idx), '加班结束需弹到点提示');
  assert.ok(/SUMMARY_PENDING_MAX_MS/.test(idx), '挂起小结需超时兜底');
  const sw = win.slice(win.indexOf('showSummary(summary)'), win.indexOf('showSummary(summary)') + 700);
  assert.ok(/alwaysOnTop:\s*true/.test(sw), '小结窗口需置顶，避免被其它窗口长期遮挡');
});

// notice 弹窗：渲染层只保留「知道了」，点击不写健康事件
test('到点提示 notice：渲染层与 IPC 都不写健康事件', () => {
  const fs = require('fs');
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'src/renderer/alert.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'src/renderer/alert.js'), 'utf8');
  const idx = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  assert.ok(/data-normal-only/.test(html), '稍后/跳过/静音按钮需可隐藏');
  assert.ok(/noticeMode/.test(js) && /notice_close/.test(js), 'notice 模式需走独立 action');
  assert.ok(/isNotice \? true : engine\.resolve/.test(idx), 'IPC 收到 notice 动作时不得 resolve 引擎');
});

// 全屏动画特效：五时机覆盖、替代小弹窗、关闭通道安全
test('全屏动画特效：五时机覆盖、替代小弹窗、关闭通道安全', () => {
  const fs = require('fs');
  const root = path.join(__dirname, '..');
  const idx = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  const win = fs.readFileSync(path.join(root, 'src/main/windows.js'), 'utf8');
  const fx = fs.readFileSync(path.join(root, 'src/renderer/effect.js'), 'utf8');
  const pre = fs.readFileSync(path.join(root, 'src/main/preload-effect.js'), 'utf8');
  const a = idx.indexOf('onAlert: (alert) =>');
  const b = idx.indexOf('onStateChange:', a);
  const onAlert = a >= 0 && b > a ? idx.slice(a, b) : '';
  assert.ok(/showEffectForAlert\(alert\)/.test(idx) && !/windows\.showAlert\(/.test(onAlert),
    '护眼/补水/久坐必须改为全屏特效且不再弹右下角小窗');
  assert.ok(/maybePlayWorkStartEffect\(wd, now\)/.test(idx), '上班需要独立触发');
  assert.ok(/notifyCountdownZero\('offwork'/.test(idx) && /notifyCountdownZero\('overtimeEnd'/.test(idx),
    '下班/加班结束需要到点特效');
  assert.ok(/const api = window\.effectAPI/.test(fx) && !/const effectAPI\s*=/.test(fx) &&
    /exposeInMainWorld\('effectAPI'/.test(pre),
    '局部别名不得与 contextBridge 全局同名，否则整段脚本不执行');
  assert.ok(/cur\.id !== id/.test(idx) && /totalMs \+ 2500/.test(win) &&
    /engine\.resolve\(action === 'complete' \? 'complete' : 'auto_close'/.test(idx),
    '关闭通道需防误关、有硬兜底、且按口径 resolve 引擎');
  assert.ok(/fx\.hide\(\)/.test(win) && /fx\.show\(\)/.test(win),
    '退出确认框需临时隐藏全屏特效，避免按钮看得见点不动');
});

// 全屏动画关闭输入：只检测键盘，不检测鼠标
test('全屏动画关闭只检测键盘，不注册任何鼠标监听', () => {
  const fs = require('fs');
  const root = path.join(__dirname, '..');
  const fx = fs.readFileSync(path.join(root, 'src/renderer/effect.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src/renderer/effect.html'), 'utf8');
  const win = fs.readFileSync(path.join(root, 'src/main/windows.js'), 'utf8');
  const mouseListener = /addEventListener\(\s*['"](?:click|dblclick|mousedown|mouseup|mousemove|mouseover|mouseout|mouseenter|mouseleave|pointerdown|pointerup|pointermove|wheel|contextmenu)['"]|\.on(?:click|mousedown|mouseup|mousemove|wheel)\s*=/;
  assert.ok(!mouseListener.test(fx),
    'effect.js 不得注册鼠标/指针监听，否则点击、移动、滚轮会误关动画');
  assert.ok(/addEventListener\('keydown'/.test(fx) && /Escape/.test(fx) &&
    /e\.key === ' ' \|\| e\.key === 'Enter'/.test(fx) && /finish\('complete'\)/.test(fx),
    '关闭通道必须只由 keydown 驱动，且保留 ESC 跳过 / 空格回车完成打卡');
  assert.ok(!/点击/.test(html) && /ESC/.test(html) && /空格/.test(html),
    '界面提示需改为纯键盘说明，不得再提示点击任意处');
  // 窗口抢不到键盘焦点时（托盘菜单、Windows 前台锁定），keydown 永远收不到，
  // 必须有与焦点无关的全局 ESC 兜底，否则动画只能等自动结束。
  assert.ok(/globalShortcut\.register\('Escape'/.test(win) &&
    /_bindEffectEsc\(payload && payload\.id\)/.test(win) &&
    /closeEffect\(action, id, silent\) \{\s*this\._unbindEffectEsc\(\);/.test(win),
    '特效期间需注册全局 ESC，且关闭时必须立即注销，避免长期劫持系统按键');
  assert.ok(/effectBoundsTimer[\s\S]{0,600}webContents\.focus\(\)/.test(win),
    'bounds 二次校正后需把键盘焦点交给 webContents，保证空格/回车能进渲染层');
});

// ---------- 倒计时归零全屏动画（本轮修复守卫） ----------

test('全屏检测：最大化窗口不再被误判为全屏', () => {
  const { isFullscreenRect } = require('../src/main/system');
  const displays = [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }];
  assert.strictEqual(isFullscreenRect({ l: 0, t: 0, r: 1920, b: 1080 }, displays), true);
  // Windows 最大化窗口 RECT 外扩约 8px，旧判据 w>=width-2 && h>=height-2 会误判成全屏，
  // 导致每次倒计时归零的提醒都被静默抑制。
  assert.strictEqual(isFullscreenRect({ l: -8, t: -8, r: 1928, b: 1088 }, displays), false);
  assert.strictEqual(isFullscreenRect({ l: 100, t: 100, r: 1200, b: 800 }, displays), false);
  assert.strictEqual(isFullscreenRect({ l: NaN, t: 0, r: 1920, b: 1080 }, displays), false);
  const second = [{ bounds: { x: 1920, y: 0, width: 1080, height: 1920 } }];
  assert.strictEqual(isFullscreenRect({ l: 1920, t: 0, r: 3000, b: 1920 }, second), true);
});

test('冻结期归零：空闲不再抑制特效、主动免打扰仍抑制、到点有回调', () => {
  const fs = require('fs');
  const root = path.join(__dirname, '..');
  const idx = fs.readFileSync(path.join(root, 'src/main/index.js'), 'utf8');
  const eng = fs.readFileSync(path.join(root, 'src/main/timerEngine.js'), 'utf8');
  const sup = idx.slice(idx.indexOf('function isEffectSuppressed'),
    idx.indexOf('function claimCountdownEffect'));
  assert.ok(!/hasFreeze\('idle'\)/.test(sup), '空闲冻结不得再抑制全屏动画');
  assert.ok(/hasFreeze\('mute'\)/.test(sup), '静音属于主动免打扰，必须抑制');
  assert.ok(/onFrozenDue/.test(eng) && /onFrozenDue/.test(idx), '冻结期到点需有归零回调接线');
  assert.ok(/claimCountdownEffect/.test(idx), '下班与冻结归零特效需去重，避免互相顶掉');

  const realNow = Date.now;
  const ts = (h, m) => new Date(2026, 11, 9, h, m, 0, 0).getTime();
  let simNow = ts(8, 0);
  Date.now = () => simNow;
  try {
    const c = JSON.parse(JSON.stringify(cfg));
    c.schedule = { am_start: '08:30', am_end: '11:20', pm_start: '14:00', pm_end: '17:40' };
    c.presentation.auto_close_sec = 0;
    const due = [];
    const msgs = [];
    let e;
    e = new TimerEngine({
      config: c,
      onAlert: () => {}, onStateChange: () => {}, onEvent: () => {},
      onMessage: m => msgs.push({ ts: e.now, m }),
      onFrozenDue: (types, now) => due.push({ ts: now, types: types.slice() }),
      onLog: () => {}
    });
    e.now = ts(8, 0);
    e.rebuild();
    e.enterIdle(ts(8, 47)); // 用户盯着倒计时等待时静止超过空闲阈值
    for (let t = ts(8, 48); t <= ts(8, 52); t += 1000) { simNow = t; e.tick(t); }
    assert.ok(due.some(d => Math.abs(d.ts - ts(8, 50)) <= 1000 && d.types.indexOf('eye') >= 0),
      '空闲冻结下 08:50 护眼归零必须触发 onFrozenDue');
    assert.strictEqual(due.filter(d => Math.abs(d.ts - ts(8, 50)) <= 1000).length, 1,
      '同一网格点只触发一次，不得每秒重复');
    assert.ok(msgs.length > 0, '冻结期到点仍需留气泡/toast 提示');
    assert.ok(!e.activeAlert, '冻结期不得产生 activeAlert');
  } finally {
    Date.now = realNow;
  }
});

console.log('\n=== 结果：' + passed + ' 通过 / ' + failed + ' 失败 ===\n');
process.exit(failed > 0 ? 1 : 0);

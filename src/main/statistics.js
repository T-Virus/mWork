'use strict';

const { TYPES } = require('./constants');
const { buildSegments, parseMinutes, dateAt, addDays } = require('./scheduler');

const MIN = 60 * 1000;

// ---------- 推荐饮水量（FR-07） ----------

function waterTarget(config) {
  const b = config.body || {};
  if (!b.use_algorithm && Number.isFinite(b.manual_target_ml)) {
    return Math.max(1500, Math.min(3000, Math.round(b.manual_target_ml)));
  }
  const h = Number(b.height_cm) || 170;
  const w = Number(b.weight_kg) || 65;
  const bmi = w / Math.pow(h / 100, 2);
  let k;
  if (bmi < 18.5) k = 35;
  else if (bmi < 24) k = 35;
  else if (bmi < 28) k = 37.5;
  else k = 40;
  const raw = w * k;
  const clamped = Math.max(1500, Math.min(3000, raw));
  return Math.round(clamped / 50) * 50;
}

/** ml 取整到 10，不显示小数 */
function roundMl(v) {
  return Math.round((Number(v) || 0) / 10) * 10;
}

// ---------- 区间工具 ----------

function overlaps(aStart, aEnd, bStart, bEnd) {
  return Math.max(aStart, bStart) < Math.min(aEnd, bEnd);
}

function coveredMs(start, end, intervals) {
  let total = 0;
  for (const iv of intervals) {
    if (overlaps(start, end, iv.start, iv.end)) {
      total += Math.min(end, iv.end) - Math.max(start, iv.start);
    }
  }
  return total;
}

/**
 * 从 mode_change 事件构造区间。
 * 扩展：mode_change 事件带 mode 字段（normal/focus/meeting/rest/idle/active/overtime）。
 */
function buildModeIntervals(events, workday) {
  const idle = [];
  const rest = [];
  let idleStart = null;
  let restStart = null;

  for (const e of events) {
    if (e.event !== 'mode_change') continue;
    const ts = new Date(e.ts).getTime();
    const mode = e.mode;
    if (mode === 'idle') {
      if (idleStart === null) idleStart = ts;
      if (restStart !== null) { rest.push({ start: restStart, end: ts }); restStart = null; }
    } else if (mode === 'rest') {
      if (restStart === null) restStart = ts;
      if (idleStart !== null) { idle.push({ start: idleStart, end: ts }); idleStart = null; }
    } else {
      if (idleStart !== null) { idle.push({ start: idleStart, end: ts }); idleStart = null; }
      if (restStart !== null) { rest.push({ start: restStart, end: ts }); restStart = null; }
    }
  }
  // 未闭合区间延伸到下个工作日开头
  const dayEnd = dateAt(addDays(workday, 1), 4 * 60);
  if (idleStart !== null) idle.push({ start: idleStart, end: dayEnd });
  if (restStart !== null) rest.push({ start: restStart, end: dayEnd });

  return { idle, rest, all: idle.concat(rest).sort((a, b) => a.start - b.start) };
}

function lunchInterval(config, workday) {
  const amE = parseMinutes(config.schedule.am_end);
  const pmS = parseMinutes(config.schedule.pm_start);
  if (amE === null || pmS === null || pmS <= amE) return [];
  return [{ start: dateAt(workday, amE), end: dateAt(workday, pmS) }];
}

// ---------- 核心统计 ----------

/**
 * 计算某工作日统计。
 * @param {Array} events readWorkdayEvents(workday).events
 * @param {object} config
 * @param {string} workday
 * @param {number} overtimeHours 当日加班延长小时数
 */
function computeDayStats(events, config, workday, overtimeHours = 0) {
  // 加班时长一律从当日事件推导，外部 overtimeHours 仅在"今天正在加班且未闭合"时兜底。
  // 这样查询历史日时不会被"今天正在加班"的引擎状态污染，所有调用点口径一致。
  let overtimeMin = 0;
  let otStart = null;
  for (const e of events) {
    const ts = new Date(e.ts).getTime();
    if (e.event === 'overtime_start') otStart = ts;
    else if (e.event === 'overtime_end' && otStart !== null) {
      overtimeMin += (ts - otStart) / MIN;
      otStart = null;
    }
  }
  if (otStart !== null) {
    // 未闭合加班：只认外部传入的实时加班时长（今天正在加班时由引擎给出）。
    // 绝不能用 Date.now() - otStart 兜底：历史日一条未闭合 start 会被算成
    // "从那天到现在"的巨大值（实测 30 天 → 43116 分钟），污染统计页与趋势。
    // 历史日外部传 0，未闭合段按 0 处理，保守且不污染。
    overtimeMin += Math.max(0, Number(overtimeHours) || 0) * 60;
  }
  if (overtimeMin === 0 && (Number(overtimeHours) || 0) > 0) overtimeMin = overtimeHours * 60;

  // 工作段按实际加班时长构建，保证 work_min 与 overtime_min 口径一致
  const effectiveOtHours = overtimeMin > 0 ? overtimeMin / 60 : 0;
  const segments = buildSegments(config.schedule, workday, effectiveOtHours);
  const workSegments = segments.filter(s => s.name !== 'overtime');
  const otSegment = segments.find(s => s.name === 'overtime');

  const intervals = buildModeIntervals(events, workday);
  const lunch = lunchInterval(config, workday);
  const frozen = intervals.all.concat(lunch);

  // --- 基础计数 ---
  let waterMl = 0;
  let eyeCnt = 0;
  let sitCnt = 0;
  let skipCnt = 0;
  let snoozeCnt = 0;
  let autoCloseCnt = 0;
  let idleDiscardCnt = 0;

  for (const e of events) {
    const ts = new Date(e.ts).getTime();
    if (e.type === 'water' && e.event === 'complete') waterMl += Number(e.value) || 0;
    if (e.event === 'manual_water') waterMl += Number(e.value) || 0;
    if (e.type === 'eye' && e.event === 'complete') eyeCnt++;
    if (e.type === 'sit' && e.event === 'complete') sitCnt++;
    if (e.event === 'skip') skipCnt++;
    if (e.event === 'snooze') snoozeCnt++;
    if (e.event === 'auto_close') autoCloseCnt++;
    if (e.event === 'idle_discard') idleDiscardCnt++;
  }

  // --- 最长连续久坐：以起身完成/段起点/段末切分，空闲不打断但不计入 ---
  let maxSitMin = 0;
  for (const seg of workSegments) {
    const boundaries = [seg.start];
    for (const e of events) {
      if (e.type !== 'sit' || e.event !== 'complete') continue;
      const ts = new Date(e.ts).getTime();
      if (ts > seg.start && ts < seg.end) boundaries.push(ts);
    }
    boundaries.push(seg.end);
    boundaries.sort((a, b) => a - b);
    for (let i = 0; i < boundaries.length - 1; i++) {
      const a = boundaries[i];
      const b = boundaries[i + 1];
      const net = (b - a) - coveredMs(a, b, intervals.idle);
      maxSitMin = Math.max(maxSitMin, net / MIN);
    }
  }

  // --- 最长连续专注：任何交互 + 午休 + 空闲均截断 ---
  const interactionTs = events
    .filter(e => ['complete', 'skip', 'snooze', 'auto_close'].includes(e.event))
    .map(e => new Date(e.ts).getTime())
    .sort((a, b) => a - b);

  let maxFocusMin = 0;
  for (const seg of workSegments) {
    const cuts = [seg.start, seg.end];
    for (const ts of interactionTs) {
      if (ts > seg.start && ts < seg.end) cuts.push(ts);
    }
    for (const iv of frozen) {
      if (iv.end > seg.start && iv.start < seg.end) {
        cuts.push(Math.max(iv.start, seg.start));
        cuts.push(Math.min(iv.end, seg.end));
      }
    }
    cuts.sort((a, b) => a - b);
    for (let i = 0; i < cuts.length - 1; i++) {
      const a = cuts[i];
      const b = cuts[i + 1];
      if (b <= a) continue;
      // 该区间必须完全不在冻结区间内
      const inFrozen = frozen.some(iv => overlaps(a, b, iv.start, iv.end));
      if (!inFrozen) maxFocusMin = Math.max(maxFocusMin, (b - a) / MIN);
    }
  }

  // --- 工作时长 / 空闲时长 ---
  let workMin = 0;
  let idleMin = 0;
  for (const seg of segments) {
    workMin += (seg.end - seg.start) / MIN;
  }
  for (const iv of intervals.idle) {
    for (const seg of segments) {
      if (overlaps(iv.start, iv.end, seg.start, seg.end)) {
        idleMin += (Math.min(iv.end, seg.end) - Math.max(iv.start, seg.start)) / MIN;
      }
    }
  }

  // --- 应触发数 / 完成率（弹窗级口径） ---
  // 按分钟聚合：同一分钟的多个 type 事件视为一个合并弹窗
  const groups = new Map();
  for (const e of events) {
    if (!['complete', 'skip', 'snooze', 'auto_close'].includes(e.event)) continue;
    const d = new Date(e.ts);
    const key = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate() + '-' +
      d.getHours() + '-' + d.getMinutes();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const alertCount = groups.size;
  let completedAlerts = 0;
  let skippedAlerts = 0;
  for (const list of groups.values()) {
    const typesInAlert = new Set(list.map(e => e.type).filter(t => TYPES.includes(t)));
    const completedTypes = new Set(list.filter(e => e.event === 'complete').map(e => e.type));
    if (typesInAlert.size > 0 && Array.from(typesInAlert).every(t => completedTypes.has(t))) {
      completedAlerts++;
    }
    // 跳过率按弹窗计：一次三合一点"跳过"产生 3 条事件，但只算 1 次跳过。
    // snooze 不算跳过——稍后仍会再弹，最终以 complete/skip/auto_close 收口。
    if (list.some(e => e.event === 'skip' || e.event === 'auto_close')) skippedAlerts++;
  }

  const target = waterTarget(config);
  const completionRate = alertCount > 0 ? completedAlerts / alertCount : 0;
  const skipRate = alertCount > 0 ? skippedAlerts / alertCount : 0;

  return {
    date: workday,
    water_ml: roundMl(waterMl),
    water_target: target,
    eye_cnt: eyeCnt,
    sit_cnt: sitCnt,
    max_sit_min: Math.round(maxSitMin),
    max_focus_min: Math.round(maxFocusMin),
    skip_cnt: skipCnt,
    snooze_cnt: snoozeCnt,
    auto_close_cnt: autoCloseCnt,
    idle_discard_cnt: idleDiscardCnt,
    work_min: Math.round(workMin),
    idle_min: Math.round(idleMin),
    overtime_min: Math.round(overtimeMin),
    alert_count: alertCount,
    completed_alerts: completedAlerts,
    completion_rate: completionRate,
    skip_rate: skipRate,
    reached_goal: completionRate >= 0.6
  };
}

/** 近 7 天滚动窗口（含今日） */
function rollingWorkdays(todayWorkday) {
  const out = [];
  for (let i = 6; i >= 0; i--) out.push(addDays(todayWorkday, -i));
  return out;
}

/** 连续达标天数（向前回溯） */
function consecutiveGoalDays(sameDayStats, todayWorkday) {
  let n = 0;
  let day = todayWorkday;
  for (let i = 0; i < 90; i++) {
    const s = sameDayStats[day];
    if (!s || !s.reached_goal) break;
    n++;
    day = addDays(day, -1);
  }
  return n;
}

module.exports = {
  waterTarget,
  roundMl,
  buildModeIntervals,
  computeDayStats,
  rollingWorkdays,
  consecutiveGoalDays,
  MIN
};

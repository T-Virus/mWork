'use strict';

const { PERIODS, TYPES, TYPE_LABEL } = require('./constants');

// ---------- 时间工具 ----------

/** "HH:MM" -> 当日分钟数；非法返回 null */
function parseMinutes(str) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** 分钟数 -> "HH:MM" */
function formatMinutes(total) {
  const m = ((total % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

function localDateStr(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

/** 按 04:00 工作日分界归属业务日期 */
function workdayOf(ts) {
  const d = new Date(ts);
  if (d.getHours() < 4) d.setDate(d.getDate() - 1);
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function addDays(dateStr, delta) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, mo - 1, d + delta);
  return dt.getFullYear() + '-' +
    String(dt.getMonth() + 1).padStart(2, '0') + '-' +
    String(dt.getDate()).padStart(2, '0');
}

/** dateStr + 分钟 -> 绝对毫秒时间戳 */
function dateAt(dateStr, minutes) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Date(y, mo - 1, d, Math.floor(minutes / 60), minutes % 60, 0, 0).getTime();
}

// ---------- 配置校验 ----------

/**
 * 校验作息时间。返回 {ok, code, message}
 * code: empty | order | cross_midnight
 */
function validateSchedule(schedule) {
  const amS = parseMinutes(schedule.am_start);
  const amE = parseMinutes(schedule.am_end);
  const pmS = parseMinutes(schedule.pm_start);
  const pmE = parseMinutes(schedule.pm_end);
  if ([amS, amE, pmS, pmE].some(v => v === null)) {
    return { ok: false, code: 'empty', message: '请填写完整的上下班时间' };
  }
  if (amE <= amS || pmE <= pmS) {
    return { ok: false, code: 'order', message: '时间顺序不正确，请检查上下班时间' };
  }
  if (pmE <= amS) {
    return { ok: false, code: 'cross_midnight', message: '暂不支持跨零点作息，请检查上下班时间' };
  }
  if (amE > pmS) {
    return { ok: false, code: 'order', message: '上午下班时间不能晚于下午上班时间' };
  }
  return { ok: true };
}

// ---------- 段与网格 ----------

/**
 * 生成当日工作段（绝对时间戳）。
 * @param {object} schedule config.schedule
 * @param {string} workday 业务日期 YYYY-MM-DD
 * @param {number} overtimeHours 加班延长小时数（0 表示无）
 */
function buildSegments(schedule, workday, overtimeHours = 0) {
  const amS = parseMinutes(schedule.am_start);
  const amE = parseMinutes(schedule.am_end);
  const pmS = parseMinutes(schedule.pm_start);
  const pmE = parseMinutes(schedule.pm_end);
  const segments = [];

  // 加班若跨零点（pmE + 时长 >= 1440），按 04:00 分界仍归本工作日，时间戳顺延即可
  if (amE > amS) {
    segments.push({
      name: 'morning',
      label: '上午',
      start: dateAt(workday, amS),
      end: dateAt(workday, amE),
      startMin: amS,
      endMin: amE
    });
  }
  if (pmE > pmS) {
    segments.push({
      name: 'afternoon',
      label: '下午',
      start: dateAt(workday, pmS),
      end: dateAt(workday, pmE),
      startMin: pmS,
      endMin: pmE
    });
  }
  const otEndMin = pmE + Math.max(0, Number(overtimeHours) || 0) * 60;
  if (otEndMin > pmE && overtimeHours > 0) {
    segments.push({
      name: 'overtime',
      label: '加班',
      start: dateAt(workday, pmE),
      end: dateAt(workday, otEndMin),
      startMin: pmE,
      endMin: otEndMin
    });
  }
  return segments;
}

/**
 * 对单个工作段生成某类型的网格：t_k = start + k*P (k=1,2,...)，仅保留 t_k < end。
 */
function generateGrid(segment, periodMinutes) {
  const out = [];
  const step = periodMinutes * 60 * 1000;
  let t = segment.start + step;
  while (t < segment.end) {
    out.push(t);
    t += step;
  }
  return out;
}

/**
 * 生成完整初始时刻表（网格 + 同分钟合并）。
 * @returns {Array<{ts, minuteLabel, types, segment, wake, count}>}
 */
function buildInitialSchedule(config, workday, overtimeHours = 0) {
  const segments = buildSegments(config.schedule, workday, overtimeHours);
  const enabled = TYPES.filter(t => config.toggles[t] !== false);

  const byTs = new Map();
  for (const seg of segments) {
    for (const type of enabled) {
      const grid = generateGrid(seg, PERIODS[type]);
      for (const ts of grid) {
        if (!byTs.has(ts)) {
          byTs.set(ts, { ts, types: [], segment: seg.name, wake: false, segments: new Set() });
        }
        const entry = byTs.get(ts);
        entry.types.push(type);
        entry.segments.add(seg.name);
      }
    }
  }

  const list = Array.from(byTs.values()).sort((a, b) => a.ts - b.ts);

  // 下午段首条（含与加班段同点）标为唤醒型
  const firstAfternoon = list.find(e => e.segment === 'afternoon');
  if (firstAfternoon) firstAfternoon.wake = true;

  return list.map(e => ({
    ts: e.ts,
    minuteLabel: formatMinutes(new Date(e.ts).getHours() * 60 + new Date(e.ts).getMinutes()),
    types: TYPES.filter(t => e.types.includes(t)), // 固定顺序：护眼/补水/久坐
    segment: e.segment,
    wake: e.wake,
    count: e.types.length
  }));
}

/**
 * 首页"下一小时预览"：从 fromTs 起 60 分钟内（含边界）的预计提醒。
 */
function previewNextHour(schedule, fromTs, windowMin = 60) {
  const until = fromTs + windowMin * 60 * 1000;
  return schedule
    .filter(e => e.ts >= fromTs && e.ts <= until)
    .map(e => ({
      time: e.minuteLabel,
      types: e.types,
      label: e.types.map(t => TYPE_LABEL[t]).join(' + '),
      wake: e.wake
    }));
}

/**
 * 首次配置页"今日预计提醒 N 次"：
 * 只计当前时刻之后的条目；若已过部分时段则注明"（含今日剩余时段）"。
 */
function estimateTodayCount(config, nowTs) {
  const workday = workdayOf(nowTs);
  const full = buildInitialSchedule(config, workday);
  const remaining = full.filter(e => e.ts >= nowTs);
  const isPartial = remaining.length < full.length;
  return {
    count: remaining.length,
    fullCount: full.length,
    partial: isPartial,
    label: '今日预计提醒 ' + remaining.length + ' 次' + (isPartial ? '（含今日剩余时段）' : '')
  };
}

/** 休息日判定：workdays 使用 1=周一 … 7=周日（与设置页一致） */
function isWorkday(config, workday) {
  const cfg = config.rest_days || {};
  if (cfg.mode !== 'weekly') return true;
  const days = Array.isArray(cfg.workdays) ? cfg.workdays : [1, 2, 3, 4, 5];
  const [y, mo, d] = String(workday).split('-').map(Number);
  const jsDay = new Date(y, mo - 1, d).getDay();
  return days.includes(jsDay === 0 ? 7 : jsDay);
}

/**
 * 下班倒计时：按当天实际工作段（含加班）计算剩余秒数与进度百分比。
 * 返回 null 表示该日无可展示的排班（如配置异常）。
 */
function offWorkProgress(schedule, workday, overtimeHours, nowTs) {
  const segs = buildSegments(schedule, workday, overtimeHours);
  if (!segs.length) return null;
  const start = segs[0].start;
  const end = segs[segs.length - 1].end;
  const total = end - start;
  return {
    endAt: end,
    remainSec: Math.max(0, Math.ceil((end - nowTs) / 1000)),
    progress: total > 0
      ? Math.min(100, Math.max(0, Math.round((nowTs - start) / total * 100)))
      : 0,
    finished: nowTs >= end
  };
}

/**
 * 卡片倒计时：按约定周期网格计算「距下一个约定时刻还有多久」。
 * 与引擎内部 nextTime 解耦——稍后/静音冻结会把 nextTime 推后，
 * 导致补水卡片出现 57:20 这类超过「每30分钟」承诺的值。
 * 返回值不超过一个周期；当前段已无可提醒网格时返回 null。
 * @param {string[]} types 需要按网格重算的类型；久坐有独立起身后锚点，不应传
 * @param {number} overtimeHours 当前加班时长，与引擎/下班倒计时同基准
 */
function displayCountdowns(schedule, workday, nowTs, types, overtimeHours = 0) {
  const segs = buildSegments(schedule, workday, overtimeHours);
  const list = Array.isArray(types) ? types : ['eye', 'water', 'sit'];
  const out = {};
  for (const type of list) {
    const P = PERIODS[type];
    let best = null;
    for (const seg of segs) {
      for (const t of generateGrid(seg, P)) {
        if (t > nowTs && (best === null || t < best)) best = t;
        if (t > nowTs) break; // 网格有序，取每段首个即可
      }
    }
    out[type] = best === null
      ? null
      : Math.min(P * 60, Math.ceil((best - nowTs) / 1000)); // 封顶一个周期
  }
  return out;
}

/**
 * 是否应触发「普通下班小结」。
 * 休息日不排班无工作记录，不应弹；加班期间推迟到加班结束小结，
 * 且加班结束已置 offWorkFired，避免随后每秒 tick 再补一次普通小结。
 */
function shouldFireOffWorkSummary(opts) {
  const { isRestDay, offWorkFired, overtimeHours, nowTs, afternoonEnd } = opts || {};
  return !!afternoonEnd && nowTs >= afternoonEnd && !offWorkFired &&
    !isRestDay && (Number(overtimeHours) || 0) === 0;
}

/**
 * 是否应触发「下班倒计时归零」到点提示。
 *
 * 与 shouldFireOffWorkSummary 刻意解耦：小结在延长加班时要推迟到加班结束，
 * 但「约定下班时刻到了」这件事必须让用户感知到，不能因为加班而整个静默。
 * 因此本函数只看配置里的默认下班时刻（afternoonEnd，不含加班），
 * 且每个工作日仅触发一次（offWorkReachedFired 由调用方持有并跨天重置）。
 */
function shouldFireOffWorkReached(opts) {
  const { isRestDay, offWorkReachedFired, nowTs, afternoonEnd } = opts || {};
  return !!afternoonEnd && nowTs >= afternoonEnd && !offWorkReachedFired && !isRestDay;
}

/** 当前时刻之后剩余的补水网格次数（FR-07 分摊提示口径） */
function remainingWaterCount(config, nowTs) {
  const segs = buildSegments(config.schedule, workdayOf(nowTs), 0);
  let count = 0;
  for (const seg of segs) {
    if (seg.end <= nowTs) continue;
    for (const ts of generateGrid(seg, PERIODS.water)) {
      if (ts >= nowTs) count++;
    }
  }
  return count;
}

module.exports = {
  parseMinutes,
  formatMinutes,
  localDateStr,
  workdayOf,
  addDays,
  dateAt,
  validateSchedule,
  buildSegments,
  generateGrid,
  buildInitialSchedule,
  previewNextHour,
  estimateTodayCount,
  isWorkday,
  offWorkProgress,
  shouldFireOffWorkSummary,
  shouldFireOffWorkReached,
  displayCountdowns,
  remainingWaterCount
};

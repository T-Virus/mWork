'use strict';

const { ADVICE_RULES, COPY, DISCLAIMERS } = require('./constants');
const { buildSegments } = require('./scheduler');
const { waterTarget, roundMl } = require('./statistics');

/**
 * 生成下班健康小结内容（全部来自本地已有数据）。
 * @param {object} p
 * @param {object} p.stats            当日统计（statistics.computeDayStats）
 * @param {object|null} p.yesterday   昨日统计
 * @param {object|null} p.lastWeek    上周同星期统计
 * @param {object} p.config
 * @param {Array} p.events            当日事件
 * @param {string} p.workday
 * @param {number} p.overtimeHours    加班延长小时数
 * @param {boolean} p.isOvertimeEnd   是否由加班结束触发
 */
function buildSummary(p) {
  const {
    stats, yesterday, lastWeek, config, events = [],
    workday, overtimeHours = 0, isOvertimeEnd = false,
    consecutiveDays = 0
  } = p;

  const target = waterTarget(config);
  const isOvertime = isOvertimeEnd || (stats.overtime_min || 0) > 0;

  // 加班段内次数：按加班段时间窗口过滤事件
  let otSit = 0;
  let otWater = 0;
  if (isOvertime) {
    const segs = buildSegments(config.schedule, workday, overtimeHours);
    const ot = segs.find(s => s.name === 'overtime');
    if (ot) {
      for (const e of events) {
        const ts = new Date(e.ts).getTime();
        if (ts < ot.start || ts >= ot.end) continue;
        if (e.type === 'sit' && e.event === 'complete') otSit++;
        if (e.type === 'water' && e.event === 'complete') otWater++;
      }
    }
  }

  // 正向对比：一律正向措辞，无历史时隐藏
  const comparisons = [];
  if (yesterday) {
    const diff = roundMl(stats.water_ml - yesterday.water_ml);
    if (diff > 0) comparisons.push('比昨天多喝了 ' + diff + ' ml');
    else if (diff < 0) comparisons.push('比昨天少喝了 ' + Math.abs(diff) + ' ml，明天可以再补一点');
  }
  if (lastWeek) {
    const diff = stats.sit_cnt - lastWeek.sit_cnt;
    if (diff > 0) comparisons.push('起身次数比上周同天多 ' + diff + ' 次');
    else if (diff < 0) comparisons.push('起身次数比上周同天少 ' + Math.abs(diff) + ' 次');
  }
  if (consecutiveDays >= 2) comparisons.push('已连续 ' + consecutiveDays + ' 天达到今日目标');

  // 下班后建议：按 6.7 挑 2–3 条
  const expectedSit = Math.max(1, Math.round((stats.work_min || 0) / 45));
  const adviceCtx = {
    expectedSit,
    eyeRate: stats.alert_count > 0 ? (stats.eye_cnt || 0) / Math.max(1, stats.alert_count) : 1,
    overtimeMin: stats.overtime_min || 0,
    completionRate: stats.completion_rate || 0
  };
  const recovering = adviceCtx.overtimeMin >= 120;
  const advice = [];
  for (const rule of ADVICE_RULES) {
    if (advice.length >= 3) break;
    // 加班 ≥2 小时只给恢复类建议，不叠加运动强度
    if (recovering && rule.id !== 'overtime' && rule.id !== 'good') continue;
    if (rule.test(stats, adviceCtx)) advice.push(rule.text);
  }
  // 完成率 ≥80% 时收敛为肯定 + 保持，但加班 ≥2 小时的恢复建议必须保留：
  // FR-17 要求加班场景"只给恢复类建议"，不能被"保持节奏"整体覆盖。
  if (adviceCtx.completionRate >= 0.8) {
    const keep = [];
    if (recovering) {
      const overtime = ADVICE_RULES.find(r => r.id === 'overtime');
      if (overtime && overtime.test(stats, adviceCtx)) keep.push(overtime.text);
    }
    const good = ADVICE_RULES.find(r => r.id === 'good');
    if (good) keep.push(good.text);
    advice.length = 0;
    advice.push(...keep);
  }
  if (advice.length === 0) {
    advice.push('今晚给自己留 10 分钟放松，早点休息。');
  }

  const overtimeHoursText = isOvertime
    ? (Math.round((stats.overtime_min || 0) / 6) / 10).toFixed(1)
    : '0';

  return {
    title: isOvertime ? COPY.summary.overtimeTitle : COPY.summary.title,
    isOvertime,
    modules: {
      today: {
        water: roundMl(stats.water_ml),
        target: target,
        sit: stats.sit_cnt,
        eye: stats.eye_cnt
      },
      risk: {
        maxSit: stats.max_sit_min,
        maxFocus: stats.max_focus_min
      },
      overtime: isOvertime ? {
        hours: overtimeHoursText,
        sit: otSit,
        water: otWater
      } : null,
      comparisons,
      advice,
      disclaimer: DISCLAIMERS[DISCLAIMERS.length - 1].text
    }
  };
}

/** 判断当前是否处于会议/专注（用于补弹延迟） */
function isBlockingMode(mode) {
  return mode === 'meeting' || mode === 'focus';
}

module.exports = {
  buildSummary,
  isBlockingMode
};

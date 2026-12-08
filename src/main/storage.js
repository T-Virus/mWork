'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const {
  DEFAULT_CONFIG,
  WORKDAY_CUTOFF_HOUR
} = require('./constants');
const { addDays, localDateStr, workdayOf, validateSchedule } = require('./scheduler');

let ROOT = null;
let DATA_DIR = null;
let LOG_DIR = null;
let BACKUP_DIR = null;
let eventVersion = 0; // 事件写入/清空时递增，供上层按需失效统计缓存

// ---------- 路径 ----------

function init() {
  // 显式固定到 %APPDATA%\DeskHealth\，与规格一致
  ROOT = path.join(app.getPath('appData'), 'DeskHealth');
  DATA_DIR = path.join(ROOT, 'data');
  LOG_DIR = path.join(ROOT, 'logs');
  BACKUP_DIR = path.join(ROOT, 'backup');
  for (const dir of [ROOT, DATA_DIR, LOG_DIR, BACKUP_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
  return ROOT;
}

function getRoot() { return ROOT; }
function configPath() { return path.join(ROOT, 'config.json'); }
function backupPath() { return path.join(BACKUP_DIR, 'config.bak'); }
function eventPath(naturalDay) { return path.join(DATA_DIR, 'events-' + naturalDay + '.ndjson'); }
function summaryPath(yearMonth) { return path.join(DATA_DIR, 'summary-' + yearMonth + '.json'); }
function logPath(naturalDay) { return path.join(LOG_DIR, 'app-' + naturalDay + '.log'); }

// ---------- 原子写 ----------

function atomicWrite(file, content) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Windows 个别情况下 rename 覆盖失败，退化为 copy + unlink
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
  }
}

function tsSuffix() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// ---------- 日志（白名单） ----------

const LOG_KEY_WHITELIST = new Set([
  'state', 'mode', 'event', 'configKey', 'errorCode', 'result', 'phase', 'type'
]);

/**
 * 仅记录时间戳、状态切换、错误码、配置项名。
 * 禁止记录身高/体重/饮水毫升/作息时间原值。
 */
function log(level, code, meta = {}) {
  try {
    const safe = {};
    for (const [k, v] of Object.entries(meta)) {
      if (!LOG_KEY_WHITELIST.has(k)) continue;
      if (typeof v === 'string' || typeof v === 'number') {
        safe[k] = String(v).slice(0, 40);
      }
    }
    const d = new Date();
    const line = JSON.stringify({
      ts: d.toISOString(),
      level: String(level).slice(0, 10),
      code: String(code).slice(0, 60),
      ...safe
    });
    fs.appendFileSync(logPath(localDateStr(d.getTime())), line + '\n', 'utf8');
  } catch (e) {
    // 日志失败不得影响主流程
  }
}

// ---------- 配置 ----------

function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }

function isPlainObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }

/** 用默认值补齐缺失字段（不覆盖已有值） */
function fillDefaults(target, defaults) {
  for (const [k, v] of Object.entries(defaults)) {
    if (!(k in target) || target[k] === undefined || target[k] === null) {
      target[k] = deepClone(v);
    } else if (isPlainObject(v) && isPlainObject(target[k])) {
      fillDefaults(target[k], v);
    }
  }
  return target;
}

/** 1 -> 2 迁移 */
function migrateConfig(cfg) {
  let c = deepClone(cfg);
  const v = Number(c.schema_version || 1);
  if (v === 1) {
    c.workday_cutoff = WORKDAY_CUTOFF_HOUR;
    if (!c.scene) c.scene = {};
    if (c.scene.overtime_hours === undefined) c.scene.overtime_hours = 1;
    c.schema_version = 2;
    log('info', 'config.migrated', { result: '1to2' });
  }
  return c;
}

function loadConfig() {
  const cp = configPath();
  if (!fs.existsSync(cp)) {
    const fresh = deepClone(DEFAULT_CONFIG);
    atomicWrite(cp, JSON.stringify(fresh, null, 2));
    return fresh;
  }
  let raw = null;
  try {
    raw = fs.readFileSync(cp, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) throw new Error('not object');
    const version = Number(parsed.schema_version || 1);
    if (version > 2) {
      log('warn', 'config.higher_version', { result: 'fallback_default' });
      return deepClone(DEFAULT_CONFIG);
    }
    const migrated = migrateConfig(parsed);
    return fillDefaults(migrated, DEFAULT_CONFIG);
  } catch (e) {
    log('warn', 'config.parse_failed', { errorCode: 'E_CONFIG_PARSE' });
    // 回滚到 config.bak
    const bp = backupPath();
    if (fs.existsSync(bp)) {
      try {
        const bak = JSON.parse(fs.readFileSync(bp, 'utf8'));
        const migrated = migrateConfig(bak);
        const restored = fillDefaults(migrated, DEFAULT_CONFIG);
        atomicWrite(cp, JSON.stringify(restored, null, 2));
        return restored;
      } catch (e2) {
        log('warn', 'config.backup_failed', { errorCode: 'E_BACKUP_PARSE' });
      }
    }
    // 无有效备份：损坏文件改名，使用默认配置
    try {
      fs.renameSync(cp, path.join(BACKUP_DIR, 'corrupt-' + tsSuffix() + '.bak'));
    } catch (e3) { /* ignore */ }
    const fresh = deepClone(DEFAULT_CONFIG);
    atomicWrite(cp, JSON.stringify(fresh, null, 2));
    return fresh;
  }
}

/** 保存配置：先备份上次有效配置，再原子写 */
function saveConfig(config) {
  const cp = configPath();
  if (fs.existsSync(cp)) {
    try { fs.copyFileSync(cp, backupPath()); } catch (e) { /* ignore */ }
  }
  atomicWrite(cp, JSON.stringify(config, null, 2));
  log('info', 'config.saved', { configKey: 'config' });
  return true;
}

/**
 * 配置有效性校验。设置页保存与配置导入共用同一套规则，
 * 避免导入路径绕过校验后写入非法作息/身体数据导致引擎重建异常。
 */
function validateConfig(cfg) {
  if (!isPlainObject(cfg)) return { ok: false, message: '配置格式不正确' };
  const sc = validateSchedule(cfg.schedule || {});
  if (!sc.ok) return sc;

  const b = cfg.body || {};
  if (!(b.height_cm >= 120 && b.height_cm <= 230) ||
      !(b.weight_kg >= 30 && b.weight_kg <= 200)) {
    return { ok: false, message: '身高需 120–230 cm，体重需 30–200 kg' };
  }
  const inRange = (v, lo, hi) => {
    const n = Number(v);
    return v !== null && v !== undefined && v !== '' && Number.isFinite(n) && n >= lo && n <= hi;
  };
  if (b.manual_target_ml !== null && b.manual_target_ml !== undefined &&
      !inRange(b.manual_target_ml, 1500, 3000)) {
    return { ok: false, message: '手动目标需 1500–3000 ml' };
  }
  if (!inRange(cfg.cup_ml, 50, 1000)) return { ok: false, message: '单杯容量需 50–1000 ml' };

  const p = cfg.presentation || {};
  if (!inRange(p.volume, 0, 100)) return { ok: false, message: '音量需 0–100' };
  if (!inRange(p.auto_close_sec, 0, 600)) return { ok: false, message: '弹窗自动关闭时间需 0–600 秒' };
  if (p.effect_opacity !== undefined && !inRange(p.effect_opacity, 20, 100)) {
    return { ok: false, message: '动画透明度需 20–100' };
  }
  if (!['builtin1', 'builtin2', 'builtin3'].includes(p.sound)) {
    return { ok: false, message: '提示音选项无效' };
  }

  const i = cfg.idle || {};
  if (!inRange(i.threshold_min, 1, 60)) return { ok: false, message: '空闲阈值需 1–60 分钟' };
  if (!['A', 'B'].includes(i.strategy)) return { ok: false, message: '离开策略无效' };

  const s = cfg.scene || {};
  if (!inRange(s.focus_min, 1, 240) || !inRange(s.meeting_min, 1, 240) ||
      !inRange(s.overtime_hours, 1, 8)) {
    return { ok: false, message: '场景时长需 1–240 分钟，加班步长需 1–8 小时' };
  }

  const r = cfg.rest_days || {};
  if (!Array.isArray(r.workdays) ||
      r.workdays.some(d => !Number.isInteger(Number(d)) || Number(d) < 1 || Number(d) > 7)) {
    return { ok: false, message: '工作日设置无效' };
  }
  return { ok: true };
}

/** 导入配置（校验版本与内容，高版本拒绝） */
function importConfig(jsonText) {
  const parsed = JSON.parse(jsonText);
  if (!isPlainObject(parsed)) throw new Error('配置格式不正确');
  const version = Number(parsed.schema_version || 1);
  if (version > 2) throw new Error('配置来自更高版本，无法导入');
  const migrated = migrateConfig(parsed);
  const normalized = fillDefaults(migrated, DEFAULT_CONFIG);
  const check = validateConfig(normalized);
  if (!check.ok) throw new Error(check.message);
  saveConfig(normalized);
  return normalized;
}

function exportConfig() {
  return fs.readFileSync(configPath(), 'utf8');
}

// ---------- 事件 NDJSON ----------

/**
 * 追加一条事件。单行 < 4KB，O_APPEND 天然原子，同步写即 flush。
 */
function appendEvent(event) {
  const naturalDay = localDateStr(event.ts ? new Date(event.ts).getTime() : Date.now());
  const line = JSON.stringify(event);
  if (Buffer.byteLength(line, 'utf8') > 4000) {
    log('warn', 'event.too_large', { event: String(event.event || '') });
  }
  fs.appendFileSync(eventPath(naturalDay), line + '\n', 'utf8');
  eventVersion++;
}

function getEventVersion() { return eventVersion; }

/**
 * 读取某个自然日的 NDJSON，逐行解析；坏行跳过并记日志。
 * @returns {{events:Array, badLines:number, totalLines:number}}
 */
function readEventFile(naturalDay) {
  const file = eventPath(naturalDay);
  if (!fs.existsSync(file)) return { events: [], badLines: 0, totalLines: 0 };
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.trim().length > 0);
  const events = [];
  let badLines = 0;
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (isPlainObject(obj) && obj.ts) events.push(obj);
      else badLines++;
    } catch (e) {
      badLines++;
    }
  }
  if (badLines > 0) {
    log('warn', 'ndjson.bad_lines', { errorCode: 'E_NDJSON_LINE', result: String(badLines) });
  }
  return { events, badLines, totalLines: lines.length };
}

/**
 * 读取某工作日归属的全部事件。
 * 0:00–4:00 归前一天：需读 工作日当天 + 次日 两个自然日文件。
 */
function readWorkdayEvents(workday) {
  const nextDay = addDays(workday, 1);
  const a = readEventFile(workday);
  const b = readEventFile(nextDay);
  const all = a.events.concat(b.events).filter(e => {
    if (!e.workday) return true; // 兼容旧数据
    return e.workday === workday;
  });
  all.sort((x, y) => new Date(x.ts) - new Date(y.ts));

  const totalBad = a.badLines + b.badLines;
  const totalLines = a.totalLines + b.totalLines;
  const ratio = totalLines > 0 ? totalBad / totalLines : 0;
  if (ratio > 0.1) {
    log('warn', 'ndjson.quarantine', { errorCode: 'E_NDJSON_RATIO' });
  }
  return { events: all, partialCorrupt: ratio > 0.1, badRatio: ratio };
}

// ---------- 月汇总 ----------

function loadSummary(yearMonth) {
  const file = summaryPath(yearMonth);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPlainObject(parsed) ? parsed : {};
  } catch (e) {
    log('warn', 'summary.parse_failed', { errorCode: 'E_SUMMARY_PARSE' });
    return rebuildMonth(yearMonth);
  }
}

function saveSummary(yearMonth, summaryMap) {
  atomicWrite(summaryPath(yearMonth), JSON.stringify(summaryMap, null, 2));
}

/** 由当月 NDJSON 重建汇总（损坏恢复用） */
function rebuildMonth(yearMonth) {
  const result = {};
  const [y, mo] = yearMonth.split('-').map(Number);
  const days = new Date(y, mo, 0).getDate();
  for (let d = 1; d <= days; d++) {
    const day = yearMonth + '-' + String(d).padStart(2, '0');
    const { events } = readWorkdayEvents(day);
    if (events.length === 0) continue;
    // 仅做基础重建；精确口径由 statistics.js 计算后覆盖
    const water = events.filter(e => e.type === 'water' && e.event === 'complete')
      .reduce((sum, e) => sum + (Number(e.value) || 0), 0);
    result[day] = {
      date: day,
      water_ml: water,
      eye_cnt: events.filter(e => e.type === 'eye' && e.event === 'complete').length,
      sit_cnt: events.filter(e => e.type === 'sit' && e.event === 'complete').length,
      max_sit_min: 0,
      max_focus_min: 0,
      skip_cnt: 0,
      snooze_cnt: 0,
      work_min: 0,
      idle_min: 0,
      overtime_min: 0
    };
  }
  saveSummary(yearMonth, result);
  return result;
}

// ---------- CSV 导出 ----------

function exportCSV(workdays) {
  const rows = ['date,type,event,time,value'];
  for (const workday of workdays) {
    const { events } = readWorkdayEvents(workday);
    for (const e of events) {
      const d = new Date(e.ts);
      const time = String(d.getHours()).padStart(2, '0') + ':' +
        String(d.getMinutes()).padStart(2, '0') + ':' +
        String(d.getSeconds()).padStart(2, '0');
      const value = e.value === undefined || e.value === null ? '' : String(e.value);
      const esc = v => '"' + String(v).replace(/"/g, '""') + '"';
      rows.push([esc(e.workday || workday), esc(e.type || ''), esc(e.event || ''), esc(time), esc(value)].join(','));
    }
  }
  // UTF-8 BOM，Excel 中文正确
  return '\uFEFF' + rows.join('\r\n') + '\r\n';
}

// ---------- 清理 ----------

function cleanup() {
  try {
    const now = Date.now();
    const cutoffEvents = now - 90 * 24 * 3600 * 1000;
    const cutoffLogs = now - 7 * 24 * 3600 * 1000;
    for (const dir of [DATA_DIR, LOG_DIR]) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        const prefix = dir === DATA_DIR ? 'events-' : 'app-';
        if (!name.startsWith(prefix)) continue;
        const m = /(\d{4}-\d{2}-\d{2})/.exec(name);
        if (!m) continue;
        const [y, mo, d] = m[1].split('-').map(Number);
        const ts = new Date(y, mo - 1, d).getTime();
        const cutoff = dir === DATA_DIR ? cutoffEvents : cutoffLogs;
        if (ts < cutoff) {
          try { fs.unlinkSync(path.join(dir, name)); } catch (e) { /* ignore */ }
        }
      }
    }
  } catch (e) {
    log('warn', 'cleanup.failed', { errorCode: 'E_CLEANUP' });
  }
}

/** 汇总近 7 天日志（导出诊断用，内容仍受日志白名单约束） */
function readDiagnosticsLog() {
  const parts = [];
  for (let i = 6; i >= 0; i--) {
    const file = logPath(localDateStr(Date.now() - i * 24 * 3600 * 1000));
    if (fs.existsSync(file)) parts.push(fs.readFileSync(file, 'utf8'));
  }
  return parts.join('');
}

function clearData(scope) {
  if (scope === 'today') {
    // 与 readWorkdayEvents 口径一致：0:00–4:00 归属前一工作日，
    // 必须按工作日本身而非自然日清理，否则凌晨清空会清错日期。
    const day = workdayOf(Date.now());
    for (const f of [eventPath(day), eventPath(addDays(day, 1))]) {
      if (fs.existsSync(f)) fs.writeFileSync(f, '', 'utf8');
    }
  } else if (scope === 'all') {
    for (const name of fs.readdirSync(DATA_DIR)) {
      try { fs.unlinkSync(path.join(DATA_DIR, name)); } catch (e) { /* ignore */ }
    }
  }
  eventVersion++;
}

module.exports = {
  init, getRoot, configPath, backupPath, eventPath, summaryPath, logPath,
  atomicWrite, log, loadConfig, saveConfig, validateConfig, importConfig, exportConfig,
  appendEvent, getEventVersion, readEventFile, readWorkdayEvents,
  loadSummary, saveSummary, rebuildMonth,
  exportCSV, cleanup, clearData, readDiagnosticsLog
};

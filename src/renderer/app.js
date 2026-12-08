'use strict';

const api = window.deskAPI;
let state = null;
let currentPage = 'home';
let toastTimer = null;

const $ = sel => document.querySelector(sel);
const $$ = sel => Array.from(document.querySelectorAll(sel));

// 关于页的数据目录按平台显示（Windows %APPDATA% / macOS Application Support）
if (api.platform === 'darwin') {
  const el = $('#data-path');
  if (el) el.textContent = '~/Library/Application Support/DeskHealth/';
}

function getPath(obj, p) {
  return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, p, v) {
  const parts = p.split('.');
  let o = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!o[parts[i]]) o[parts[i]] = {};
    o = o[parts[i]];
  }
  o[parts[parts.length - 1]] = v;
}

function showToast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

function fmtDuration(sec) {
  if (sec === null || sec === undefined) return '—';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function fmtMin(minutes) {
  const m = Math.round(minutes || 0);
  if (m < 60) return m + ' 分钟';
  const h = Math.floor(m / 60);
  return h + ' 小时 ' + (m % 60) + ' 分';
}

function fmtClock(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

// 下班倒计时走独立轻量路径，每秒更新但不触发首页整块重绘
function renderOffWork(off) {
  const card = $('#offwork-card');
  if (!card) return;
  const remain = $('#offwork-remain');
  const bar = $('#offwork-bar');
  const sub = $('#offwork-sub');
  if (!off) {
    remain.textContent = '休息日';
    remain.className = 'offwork-remain done';
    bar.style.width = '0%';
    sub.textContent = '休息日不排班，好好放松';
    $('#offwork-start').textContent = '—';
    $('#offwork-end').textContent = '—';
    return;
  }
  if (off.finished) {
    remain.textContent = off.overtime ? '加班已结束' : '已下班';
    remain.className = 'offwork-remain done';
    bar.style.width = '100%';
    sub.textContent = off.overtime ? '辛苦了，记得早点休息' : '今天辛苦了，好好休息';
  } else {
    remain.textContent = fmtDuration(off.remainSec);
    remain.className = 'offwork-remain' + (off.remainSec <= 300 ? ' urgent' : '');
    bar.style.width = off.progress + '%';
    sub.textContent = off.overtime ? '加班中 · 结束即可下班' : '坚持一下，快下班了';
  }
  if (off.endAt) {
    const cfg = (state && state.config) || { schedule: {} };
    const first = (cfg.schedule && cfg.schedule.am_start) || '09:00';
    $('#offwork-start').textContent = '上班 ' + first;
    $('#offwork-end').textContent = '下班 ' + fmtClock(off.endAt);
  }
}

// ---------- 导航 ----------

function navigate(page) {
  currentPage = page;
  $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.page === page));
  $$('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + page));
  if (page === 'home' && state) renderHome();
  if (page === 'stats') renderStats();
  if (page === 'settings') renderSettings();
  if (page === 'about') renderAbout();
}

$$('.nav-btn').forEach(btn => btn.addEventListener('click', () => navigate(btn.dataset.page)));
api.onNavigate(navigate);
api.onToast(showToast);

// ---------- 首次配置 ----------

function parseHM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s || '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function readSetupForm() {
  return {
    am_start: $('#s-amStart').value,
    am_end: $('#s-amEnd').value,
    pm_start: $('#s-pmStart').value,
    pm_end: $('#s-pmEnd').value
  };
}

function validateSetup() {
  const f = readSetupForm();
  const vals = Object.values(f).map(parseHM);
  const h = Number($('#s-height').value);
  const w = Number($('#s-weight').value);
  let msg = '';
  if (vals.some(v => v === null) || !h || !w) msg = '请填写完整的作息时间与身高体重';
  else if (vals[1] <= vals[0] || vals[3] <= vals[2]) msg = '时间顺序不正确，请检查上下班时间';
  else if (vals[3] <= vals[0]) msg = '暂不支持跨零点作息，请检查上下班时间';
  else if (vals[1] > vals[2]) msg = '上午下班时间不能晚于下午上班时间';
  else if (h < 120 || h > 230) msg = '身高需在 120–230 cm 之间';
  else if (w < 30 || w > 200) msg = '体重需在 30–200 kg 之间';
  $('#setup-error').textContent = msg;
  $('#setup-start').disabled = !!msg;
  return !msg ? f : null;
}

async function estimateSetupCount() {
  const f = readSetupForm();
  const v = Object.values(f).map(parseHM);
  if (v.some(x => x === null) || v[1] <= v[0] || v[3] <= v[2] || v[3] <= v[0] || v[1] > v[2]) {
    $('#setup-preview').textContent = '请填写有效的作息时间';
    return;
  }
  // 预览口径由主进程排布引擎统一计算，避免渲染层重复实现
  const r = await api.estimateCount(f);
  $('#setup-preview').textContent = r.label;
}

['s-amStart', 's-amEnd', 's-pmStart', 's-pmEnd', 's-height', 's-weight']
  .forEach(id => $('#' + id).addEventListener('input', () => { validateSetup(); estimateSetupCount(); }));

$('#setup-start').addEventListener('click', async () => {
  const schedule = validateSetup();
  if (!schedule) return;
  const form = {
    schedule,
    body: {
      height_cm: Number($('#s-height').value),
      weight_kg: Number($('#s-weight').value)
    }
  };
  await api.setupComplete(form);
  await refresh();
  navigate('home');
});

// ---------- 首页 ----------

// 数据签名：仅当非倒计时的区块数据真正变化时才重建这些 DOM。
// 倒计时每秒变化走轻量路径，避免每秒重建整个首页 innerHTML。
let homeDataSignature = '';
const COUNTDOWN_DEFS = [
  { type: 'eye', label: '护眼', foot: '每 20 分钟 · 远眺 20 秒' },
  { type: 'water', label: '补水', foot: '每 30 分钟 · 少量分次' },
  { type: 'sit', label: '久坐', foot: '每 45 分钟 · 起身活动' }
];

function _renderCountdowns(s) {
  const host = $('#countdowns');
  if (!host.firstElementChild) {
    host.innerHTML = COUNTDOWN_DEFS.map(x => `<div class="countdown ${x.type}" data-cd="${x.type}">
      <div class="label">${x.label}</div>
      <div class="value">—</div>
      <div class="unit"></div>
      <div class="foot">${x.foot}</div>
    </div>`).join('');
  }
  for (const x of COUNTDOWN_DEFS) {
    const el = host.querySelector(`[data-cd="${x.type}"]`);
    if (!el) continue;
    const v = s.countdowns[x.type];
    const valEl = el.querySelector('.value');
    const next = fmtDuration(v);
    if (valEl.textContent !== next) valEl.textContent = next;
    const warn = x.type === 'sit' && s.sitWarn;
    const label = x.label + (warn ? ' · 预警' : '');
    const labelEl = el.querySelector('.label');
    if (labelEl.textContent !== label) labelEl.textContent = label;
    const unit = v === null || v === undefined ? '本段已结束' : '后提醒';
    const unitEl = el.querySelector('.unit');
    if (unitEl.textContent !== unit) unitEl.textContent = unit;
  }
}

function renderHome() {
  const s = state.snapshot;
  const d = state.stats;
  const cfg = state.config;

  $('#home-date').textContent = s.workday + ' · ' +
    (s.state === 'FROZEN' ? '已冻结' : s.state === 'IDLE' ? '非工作时段' : '运行中') +
    (state.isRestDay ? ' · 休息日' : '') +
    (s.overtimeActive ? ' · 加班中' : '');

  _renderCountdowns(s);
  renderOffWork(state.offWork);

  const sig = [d.water_ml, d.water_target, d.sit_cnt, d.eye_cnt, d.max_sit_min,
    d.max_focus_min, d.skip_rate, JSON.stringify(state.preview),
    state.summaryFlags && state.summaryFlags['yesterdayCard'], cfg.cup_ml,
    cfg.scene && cfg.scene.overtime_hours
  ].join('|');
  if (sig === homeDataSignature) return;
  homeDataSignature = sig;

  // 按钮文案随配置变化：单杯容量与加班步长不是创建时一次的静态值
  const otStep = Number((cfg.scene || {}).overtime_hours) || 1;
  $$('#page-home [data-ot]').forEach(b => {
    b.textContent = '延长 ' + (Number(b.dataset.ot) * otStep) + ' 小时';
  });
  const waterBtn = $('#quick-actions [data-quick="water"]');
  if (waterBtn) waterBtn.textContent = '记一杯水（' + cfg.cup_ml + ' ml）';

  const target = d.water_target || 2100;
  const pct = Math.min(100, Math.round((d.water_ml / target) * 100));
  // 三块主瓦片 + 一行紧凑指标：720×520 的默认窗口里不必滚动就能看全
  $('#today-data').innerHTML = `
    <div class="data-item"><div class="k">今日饮水</div><div class="v">${d.water_ml}<small> / ${target} ml</small></div><div class="progress"><i style="width:${pct}%"></i></div></div>
    <div class="data-item"><div class="k">起身次数</div><div class="v">${d.sit_cnt}<small> 次</small></div></div>
    <div class="data-item"><div class="k">护眼完成</div><div class="v">${d.eye_cnt}<small> 次</small></div></div>
    <div class="data-meta">
      <span>最长连续久坐<b>${d.max_sit_min}</b>分钟</span>
      <span>最长连续专注<b>${d.max_focus_min}</b>分钟</span>
      <span>跳过率<b>${Math.round((d.skip_rate || 0) * 100)}</b>%</span>
    </div>`;

  const preview = state.preview || [];
  $('#preview-list').innerHTML = preview.length
    ? preview.map(p => `<span class="preview-chip ${p.wake ? 'wake' : ''}">${p.time} ${p.label}${p.wake ? ' · 唤醒' : ''}</span>`).join('')
    : '<span class="hint">未来 60 分钟内暂无预计提醒</span>';

  $$('#mode-row .btn').forEach(b => b.classList.toggle('active', b.dataset.mode === s.mode));

  // 昨日下班小结卡片：仅在未读时出现
  const showCard = state.summaryFlags && state.summaryFlags['yesterdayCard'];
  $('#yesterday-card').innerHTML = showCard
    ? `<div class="yesterday-card"><div><strong>昨日下班小结（点击查看）</strong><div class="hint" style="margin-top:4px">看看昨天身体状态与下班后建议</div></div><button class="btn sm" id="view-card">查看</button></div>`
    : '';
  const viewBtn = $('#view-card');
  if (viewBtn) viewBtn.addEventListener('click', async () => {
    await api.yesterdaySummary();
    await api.dismissCard();
    $('#yesterday-card').innerHTML = '';
  });

  // 首页手动打卡
  if (!$('#quick-actions')) {
    const div = document.createElement('div');
    div.id = 'quick-actions';
    div.className = 'card';
    div.innerHTML = `<h3 class="card-title">快捷打卡</h3><div class="mode-row">
      <button class="btn sm" data-quick="water">记一杯水（${cfg.cup_ml} ml）</button>
      <button class="btn sm" data-quick="eye">立即护眼</button>
      <button class="btn sm" data-quick="sit">立即起身</button>
      <button class="btn sm" id="btn-mute">静音 1 小时</button>
    </div>`;
    $('#page-home').appendChild(div);
    div.querySelectorAll('[data-quick]').forEach(b => b.addEventListener('click', async () => {
      await api.manualMark(b.dataset.quick);
      await refresh();
      showToast('已记录');
    }));
    $('#btn-mute').addEventListener('click', async () => {
      const muted = await api.toggleMute();
      showToast(muted ? '已静音 1 小时' : '已取消静音');
    });
  }
}

$$('#mode-row .btn').forEach(b => b.addEventListener('click', async () => {
  await api.setMode(b.dataset.mode);
  await refresh();
}));
$$('#page-home [data-ot]').forEach(b => b.addEventListener('click', async () => {
  const step = Number((state.config.scene || {}).overtime_hours) || 1;
  const hours = Number(b.dataset.ot) * step;
  await api.setOvertime(hours);
  await refresh();
  showToast('已延长加班 ' + hours + ' 小时');
}));
$('#ot-end').addEventListener('click', async () => {
  await api.endOvertime();
  await refresh();
});

// ---------- 统计 ----------

async function renderStats() {
  const s = await api.getStats();
  const range = await api.getRange();
  const d = s;
  $('#stats-today').innerHTML = `
    <div class="data-item"><div class="k">饮水</div><div class="v">${d.water_ml}<small> / ${d.water_target} ml</small></div></div>
    <div class="data-item"><div class="k">护眼</div><div class="v">${d.eye_cnt}<small> 次</small></div></div>
    <div class="data-item"><div class="k">起身</div><div class="v">${d.sit_cnt}<small> 次</small></div></div>
    <div class="data-item"><div class="k">最长久坐</div><div class="v">${d.max_sit_min}<small> 分</small></div></div>
    <div class="data-item"><div class="k">最长专注</div><div class="v">${d.max_focus_min}<small> 分</small></div></div>
    <div class="data-item"><div class="k">完成率</div><div class="v">${Math.round((d.completion_rate || 0) * 100)}<small> %</small></div></div>
    <div class="data-item"><div class="k">跳过率</div><div class="v">${Math.round((d.skip_rate || 0) * 100)}<small> %</small></div></div>`;

  // 时间线：真实空闲区间 + 久坐超时区段，不用总量伪造位置
  const cfg = state.config;
  const toMin = v => { const m = /^(\d{1,2}):(\d{2})$/.exec(v); return m ? +m[1] * 60 + +m[2] : 0; };
  // 时间线映射到当日 00:00–24:00 轴。工作日以 04:00 分界：
  // 次日 00:00–04:00 属于本工作日尾部，映射到轴末端 1440（超出部分由 seg 裁剪），
  // 否则跨日空闲区间（如 23:30→次日01:30）的 end 会被当成当天01:30(90分)画到左端而消失。
  const CUTOFF_MIN = 4 * 60;
  const minuteOf = ts => {
    const x = new Date(ts);
    const m = x.getHours() * 60 + x.getMinutes();
    return m < CUTOFF_MIN ? 1440 : m;
  };
  const amS = toMin(cfg.schedule.am_start), amE = toMin(cfg.schedule.am_end);
  const pmS = toMin(cfg.schedule.pm_start), pmE = toMin(cfg.schedule.pm_end);
  const otEnd = pmE + (state.snapshot.overtimeHours || 0) * 60;
  const seg = (a, b, cls) => {
    const lo = Math.max(0, Math.min(a, 1440));
    const hi = Math.max(lo, Math.min(b, 1440));
    return `<div class="timeline-seg ${cls}" style="left:${lo / 1440 * 100}%;width:${(hi - lo) / 1440 * 100}%"></div>`;
  };
  let html = seg(amS, amE, 'work') + seg(pmS, pmE, 'work');
  if (otEnd > pmE) html += seg(pmE, otEnd, 'over');
  const tl = await api.getTimeline();
  for (const iv of tl.intervals) html += seg(minuteOf(iv.start), minuteOf(iv.end), 'idle');
  for (const [s, e] of [[amS, amE], [pmS, pmE]]) {
    const marks = [s, ...tl.sitMarks.filter(t => {
      const m = minuteOf(t); return m > s && m < e;
    }).map(minuteOf), e].sort((a, b) => a - b);
    for (let i = 0; i < marks.length - 1; i++) {
      if (marks[i + 1] - marks[i] > 45) html += seg(marks[i] + 45, marks[i + 1], 'over');
    }
  }
  $('#timeline').innerHTML = `<div class="timeline-track">${html}</div>`;

  // 折线图（纯 SVG，无外部依赖）
  const W = 800, H = 170, pad = 28;
  const series = [
    { key: 'water_ml', color: '#2a9d8f', scale: v => v / 100 },
    { key: 'sit_cnt', color: '#e9c46a', scale: v => v },
    { key: 'eye_cnt', color: '#5b8db8', scale: v => v }
  ];
  const maxV = Math.max(10, ...series.flatMap(sr => range.map(r => sr.scale(r[sr.key] || 0))));
  const x = i => pad + i * (W - pad * 2) / Math.max(1, range.length - 1);
  const y = v => H - pad - (v / maxV) * (H - pad * 2);
  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">`;
  for (let g = 0; g <= 4; g++) {
    const gy = pad + g * (H - pad * 2) / 4;
    svg += `<line x1="${pad}" y1="${gy}" x2="${W - pad}" y2="${gy}" stroke="rgba(120,150,148,.22)" stroke-width="1"/>`;
  }
  for (const sr of series) {
    const pts = range.map((r, i) => `${x(i)},${y(sr.scale(r[sr.key] || 0))}`).join(' ');
    svg += `<polyline points="${pts}" fill="none" stroke="${sr.color}" stroke-width="2" stroke-linejoin="round"/>`;
    range.forEach((r, i) => {
      svg += `<circle cx="${x(i)}" cy="${y(sr.scale(r[sr.key] || 0))}" r="2.5" fill="${sr.color}"/>`;
    });
  }
  range.forEach((r, i) => {
    svg += `<text x="${x(i)}" y="${H - 8}" font-size="10" fill="rgba(140,160,165,.9)" text-anchor="middle">${r.date.slice(5)}</text>`;
  });
  svg += '</svg>';
  $('#chart').innerHTML = svg;

  const good = range.filter(r => r.reached_goal).length;
  $('#trend-hint').textContent = range.length
    ? `近 7 天有 ${good} 天达到今日目标。保持节奏就好，不需要额外加任务。`
    : '暂无历史数据。';
}

$('#export-csv').addEventListener('click', async () => {
  const r = await api.exportCSV();
  if (r.ok) showToast('已导出到 ' + r.filePath);
});

// ---------- 设置 ----------

function toggleRow(label, path, value, hint = '') {
  return `<div class="toggle-row"><div><div>${label}</div>${hint ? `<div class="hint" style="margin-top:2px">${hint}</div>` : ''}</div>
    <button class="switch ${value ? 'on' : ''}" data-toggle="${path}"></button></div>`;
}

function bindToggles() {
  $$('[data-toggle]').forEach(btn => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', async () => {
      const path = btn.dataset.toggle;
      const next = !btn.classList.contains('on');
      btn.classList.toggle('on', next);
      const patch = {};
      setPath(patch, path, next);
      const r = await api.setConfig(patch);
      if (r && r.ok === false) { showToast(r.error); await refresh(); return; }
      await refresh();
    });
  });
}

const NUMERIC_CONFIG_PATHS = new Set([
  'body.height_cm', 'body.weight_kg', 'body.manual_target_ml',
  'presentation.volume', 'presentation.auto_close_sec', 'presentation.effect_opacity',
  'idle.threshold_min', 'cup_ml',
  'scene.overtime_hours', 'scene.focus_min', 'scene.meeting_min'
]);

function bindConfigInputs() {
  $$('[data-cfg]').forEach(el => {
    if (el.dataset.bound) return;
    el.dataset.bound = '1';
    const handler = async () => {
      const path = el.dataset.cfg;
      let value;
      if (el.value === '' && el.type === 'number') value = null;
      else if (NUMERIC_CONFIG_PATHS.has(path)) value = Number(el.value);
      else value = el.value;
      const patch = {};
      setPath(patch, path, value);
      const r = await api.setConfig(patch);
      if (r && r.ok === false) { showToast(r.error); await refresh(); return; }
      await refresh();
    };
    if (el.type === 'range') {
      // 拖拽时只更新读数，松手（change）才落盘，避免每滑一格写一次配置
      el.addEventListener('input', () => {
        const out = el.closest('.field') && el.closest('.field').querySelector('.range-val');
        if (out) out.textContent = el.value + '%';
      });
    }
    if (el.tagName === 'SELECT') el.addEventListener('change', handler);
    else el.addEventListener('change', handler);
  });
}

function renderSettings() {
  const cfg = state.config;
  $$('[data-cfg]').forEach(el => {
    const v = getPath(cfg, el.dataset.cfg);
    if (v === null || v === undefined) el.value = '';
    else el.value = String(v);
    if (el.type === 'range') {
      const out = el.closest('.field') && el.closest('.field').querySelector('.range-val');
      if (out) out.textContent = el.value + '%';
    }
  });

  $('#body-toggles').innerHTML = toggleRow('按身高体重自动计算目标', 'body.use_algorithm', cfg.body.use_algorithm);
  $('#toggle-types').innerHTML =
    toggleRow('护眼提醒（20 分钟）', 'toggles.eye', cfg.toggles.eye) +
    toggleRow('补水提醒（30 分钟）', 'toggles.water', cfg.toggles.water) +
    toggleRow('久坐提醒（45 分钟）', 'toggles.sit', cfg.toggles.sit);
  $('#presentation-toggles').innerHTML =
    toggleRow('气泡通知', 'presentation.balloon', cfg.presentation.balloon);
  $('#idle-toggles').innerHTML = toggleRow('启用空闲检测', 'idle.enabled', cfg.idle.enabled,
    '仅读取系统空闲时长，不读取输入内容');
  $('#scene-toggles').innerHTML = toggleRow('午休唤醒（默认关）', 'scene.nap_wake', cfg.scene.nap_wake,
    '仅托盘轻闪 10 秒，无弹窗、不计统计');
  $('#system-toggles').innerHTML =
    toggleRow('开机自启', 'system.autostart', cfg.system.autostart) +
    toggleRow('启动最小化到托盘', 'system.start_minimized', cfg.system.start_minimized) +
    toggleRow('深色主题', 'system.dark', cfg.system.dark);

  const names = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const wd = cfg.rest_days.workdays || [1, 2, 3, 4, 5];
  $('#workday-checks').innerHTML = names.map((n, i) =>
    `<label class="btn sm ${wd.includes(i + 1) ? 'active' : ''}" style="cursor:pointer">
      <input type="checkbox" value="${i + 1}" ${wd.includes(i + 1) ? 'checked' : ''} style="margin-right:5px">${n}</label>`).join('');
  $$('#workday-checks input').forEach(cb => cb.addEventListener('change', () => {
    cb.parentElement.classList.toggle('active', cb.checked);
  }));

  bindToggles();
  bindConfigInputs();
}

$$('#group-nav button').forEach(b => b.addEventListener('click', () => {
  $$('#group-nav button').forEach(x => x.classList.toggle('active', x === b));
  $$('.group-panel').forEach(p => p.classList.toggle('active', p.dataset.panel === b.dataset.group));
}));

$('#cfg-save').addEventListener('click', async () => {
  const patch = {
    schedule: {
      am_start: $('[data-cfg="schedule.am_start"]').value,
      am_end: $('[data-cfg="schedule.am_end"]').value,
      pm_start: $('[data-cfg="schedule.pm_start"]').value,
      pm_end: $('[data-cfg="schedule.pm_end"]').value
    }
  };
  const r = await api.setConfig(patch);
  if (!r.ok) { $('#cfg-error').textContent = r.error || '保存失败'; return; }
  $('#cfg-error').textContent = '';
  showToast('作息已更新，今日后段提醒已重新排布');
  await refresh();
});

$('#save-workdays').addEventListener('click', async () => {
  const workdays = $$('#workday-checks input:checked').map(cb => Number(cb.value));
  await api.setConfig({ rest_days: { mode: 'weekly', workdays } });
  showToast('工作日设置已保存');
});

$('#export-config').addEventListener('click', async () => {
  const r = await api.exportConfig();
  if (r.ok) showToast('配置已导出');
});
$('#import-config').addEventListener('click', async () => {
  const r = await api.importConfig();
  if (r.ok) { await refresh(); showToast('配置已导入'); }
  else if (r.error) showToast(r.error);
  else if (!r.canceled) showToast('导入失败');
});
$('#clear-today').addEventListener('click', async () => {
  if (await api.clearData('today')) { showToast('今日记录已清空'); await refresh(); }
});
$('#clear-all').addEventListener('click', async () => {
  if (await api.clearData('all')) { showToast('全部历史已清空'); await refresh(); }
});

// ---------- 关于 ----------

function renderAbout() {
  // 文案唯一来源在主进程 constants.js，避免渲染层硬编码导致漂移
  const c = (state && state.content) || { disclaimers: [], healthBasis: [], evidence: [] };
  $('#health-basis').innerHTML = c.healthBasis.map(b =>
    `<div class="disclaimer"><h3>${b.name}</h3><p>${b.basis}</p></div>`).join('');
  $('#evidence').innerHTML = c.evidence.map(e =>
    `<div class="disclaimer"><h3>${e.level}</h3><p>${e.items}</p></div>`).join('') +
    '<div class="disclaimer"><h3>明确不写</h3><p>不写任何针对具体疾病的治疗/预防表述、补剂、用药或饮食处方。</p></div>';
  $('#disclaimers').innerHTML = c.disclaimers.map((d, i) =>
    `<div class="disclaimer"><h3>${i + 1}. ${d.title}</h3><p>${d.text}</p></div>`).join('');
}

$('#export-log').addEventListener('click', async () => {
  const r = await api.exportDiagnostics();
  if (r.ok) showToast('诊断日志已导出');
});

// ---------- 数据刷新 ----------

function applyTheme() {
  document.body.classList.toggle('dark', !!(state && state.config && state.config.system && state.config.system.dark));
}

async function refresh() {
  state = await api.getState();
  homeDataSignature = ''; // 强制全量重绘（配置/数据可能已变）
  applyTheme();
  if (state.partialCorrupt) showToast('记录文件部分损坏，已隔离异常行');
  if (state.firstRun || !state.config.setup_done) {
    navigate('setup');
    estimateSetupCount();
    return;
  }
  renderHome();
  if (currentPage === 'stats') await renderStats();
  if (currentPage === 'settings') renderSettings();
  if (currentPage === 'about') renderAbout();
}

api.onTick((data) => {
  if (!state) return;
  state.snapshot = data.snapshot;
  state.stats = data.stats;
  state.preview = data.preview;
  state.offWork = data.offWork;
  if (currentPage === 'home') {
    _renderCountdowns(data.snapshot);
    renderOffWork(data.offWork);
    // 模式高亮单独轻量更新，避免触发整页重建
    $$('#mode-row .btn').forEach(b =>
      b.classList.toggle('active', b.dataset.mode === data.snapshot.mode));
    const sig = [data.stats.water_ml, data.stats.water_target, data.stats.sit_cnt,
      data.stats.eye_cnt, data.stats.max_sit_min, data.stats.max_focus_min,
      data.stats.skip_rate, JSON.stringify(data.preview),
      state.summaryFlags && state.summaryFlags['yesterdayCard'], state.config.cup_ml
    ].join('|');
    if (sig !== homeDataSignature) renderHome();
  }
});

(async function init() {
  await refresh();
})();

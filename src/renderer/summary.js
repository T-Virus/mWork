'use strict';

const api = window.deskAPI;
const $ = s => document.querySelector(s);

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 一句话总评：只做正向/中性表述，不制造焦虑 */
function verdict(rate, sit, eye) {
  if (sit === 0 && eye === 0) return '今天还没有打卡记录，明天从一杯水开始。';
  if (rate >= 0.9) return '今天节奏很稳，饮水和起身都跟上了。';
  if (rate >= 0.6) return '今天基本达标，收尾阶段再补一杯水。';
  return '今天有点忙，明天把水杯放在伸手就能拿到的地方。';
}

api.onSummary(p => {
  const m = p.modules;
  const t = m.today;
  const rate = t.target > 0 ? t.water / t.target : 0;
  const pct = Math.round(Math.min(1, rate) * 100);

  $('#summary-title').textContent = p.title;
  $('#summary-lede').textContent = verdict(rate, t.sit, t.eye);

  // 核心指标：饮水带完成度进度，起身/护眼只给次数，横向一行读到底
  let html = `<div class="sum-metrics">
    <div class="sum-metric wide">
      <div class="sum-num"><b>${t.water}</b><i>ml</i></div>
      <div class="sum-bar"><i style="width:${pct}%"></i></div>
      <div class="sum-cap">饮水 · 目标 ${t.target} ml · 完成 ${pct}%</div>
    </div>
    <div class="sum-metric">
      <div class="sum-num"><b>${t.sit}</b><i>次</i></div>
      <div class="sum-cap">起身</div>
    </div>
    <div class="sum-metric">
      <div class="sum-num"><b>${t.eye}</b><i>次</i></div>
      <div class="sum-cap">护眼</div>
    </div>
  </div>`;

  html += `<section class="sum-section">
    <div class="sum-label">久坐与专注</div>
    <div class="sum-pairs">
      <div><b>${m.risk.maxSit}</b><i>分钟</i><span>最长连续久坐</span></div>
      <div><b>${m.risk.maxFocus}</b><i>分钟</i><span>最长连续专注</span></div>
    </div>
  </section>`;

  if (m.overtime) {
    html += `<section class="sum-section">
      <div class="sum-label">加班时段</div>
      <div class="sum-pairs">
        <div><b>${esc(m.overtime.hours)}</b><i>小时</i><span>今日加班</span></div>
        <div><b>${m.overtime.sit}</b><i>次</i><span>加班段起身</span></div>
        <div><b>${m.overtime.water}</b><i>次</i><span>加班段补水</span></div>
      </div>
    </section>`;
  }

  if (m.comparisons && m.comparisons.length) {
    html += `<section class="sum-section">
      <div class="sum-label">对比昨天</div>
      <ul class="sum-list">${m.comparisons.map(c => '<li>' + esc(c) + '</li>').join('')}</ul>
    </section>`;
  }

  html += `<section class="sum-section">
    <div class="sum-label">下班后建议</div>
    <ul class="sum-list">${m.advice.map(a => '<li>' + esc(a) + '</li>').join('')}</ul>
  </section>`;

  html += `<div class="sum-disclaimer">${esc(m.disclaimer)}</div>`;

  $('#summary-modules').innerHTML = html;

  // 窗口高度贴合内容：既不出现滚动条，也不会把「知道了」挤出屏幕
  requestAnimationFrame(() => {
    try { api.fitSummary(document.body.scrollHeight + 2); } catch (e) { /* 老版本主进程忽略即可 */ }
  });
});

$('#summary-close').addEventListener('click', () => api.closeSummary());

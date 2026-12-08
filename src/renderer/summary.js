'use strict';

const api = window.deskAPI;
const $ = s => document.querySelector(s);

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

api.onSummary(p => {
  $('#summary-title').textContent = p.title;
  const m = p.modules;
  let html = '';

  html += `<div class="card summary-module">
    <h4>今日完成</h4>
    <div class="summary-numbers">
      <div><div class="n">${m.today.water} / ${m.today.target}</div><div class="l">饮水 ml</div></div>
      <div><div class="n">${m.today.sit}</div><div class="l">起身次数</div></div>
      <div><div class="n">${m.today.eye}</div><div class="l">护眼次数</div></div>
    </div>
  </div>`;

  html += `<div class="card summary-module">
    <h4>温和提示</h4>
    <div class="summary-numbers">
      <div><div class="n">${m.risk.maxSit}</div><div class="l">最长连续久坐（分钟）</div></div>
      <div><div class="n">${m.risk.maxFocus}</div><div class="l">最长连续专注（分钟）</div></div>
    </div>
  </div>`;

  if (m.overtime) {
    html += `<div class="card summary-module">
      <h4>加班专属</h4>
      <div class="summary-numbers">
        <div><div class="n">${esc(m.overtime.hours)}</div><div class="l">今日加班（小时）</div></div>
        <div><div class="n">${m.overtime.sit}</div><div class="l">加班段起身</div></div>
        <div><div class="n">${m.overtime.water}</div><div class="l">加班段补水</div></div>
      </div>
    </div>`;
  }

  if (m.comparisons && m.comparisons.length) {
    html += `<div class="card summary-module"><h4>正向对比</h4>
      <ul class="summary-advice">${m.comparisons.map(c => '<li>' + esc(c) + '</li>').join('')}</ul></div>`;
  }

  html += `<div class="card summary-module"><h4>下班后建议</h4>
    <ul class="summary-advice">${m.advice.map(a => '<li>' + esc(a) + '</li>').join('')}</ul></div>`;

  html += `<div class="summary-disclaimer">${esc(m.disclaimer)}</div>`;

  $('#summary-modules').innerHTML = html;
});

$('#summary-close').addEventListener('click', () => api.closeSummary());

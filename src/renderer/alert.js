'use strict';

const alertAPI = window.alertAPI;
const $ = s => document.querySelector(s);

let dragging = false;
let lastX = 0;
let lastY = 0;

alertAPI.onPayload(p => {
  $('#alert-title').textContent = p.headline || p.title || '健康提醒';
  const lines = [];
  lines.push('<div class="headline">' + escapeHtml(p.title) + '</div>');
  for (const body of p.bodies || []) {
    lines.push('<div class="body-line">' + escapeHtml(body) + '</div>');
  }
  if (p.guides && p.guides.length) {
    lines.push('<div class="guide">' + p.guides.map(escapeHtml).join('<br>') + '</div>');
  }
  $('#alert-content').innerHTML = lines.join('');
  const snooze = $('#btn-snooze');
  snooze.disabled = !p.snoozeAllowed;
  snooze.title = p.snoozeAllowed ? '' : '同一周期内最多稍后 2 次';
});

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 拖动（不夺取键盘焦点）
const head = $('#alert-head');
head.addEventListener('mousedown', e => {
  dragging = true;
  lastX = e.screenX;
  lastY = e.screenY;
  e.preventDefault();
});
window.addEventListener('mousemove', e => {
  if (!dragging) return;
  const dx = e.screenX - lastX;
  const dy = e.screenY - lastY;
  lastX = e.screenX;
  lastY = e.screenY;
  alertAPI.drag(dx, dy);
});
window.addEventListener('mouseup', () => { dragging = false; });

// 鼠标悬停时暂停自动关闭计时
document.addEventListener('mouseenter', () => alertAPI.hover(true));
document.addEventListener('mouseleave', () => alertAPI.hover(false));

document.querySelectorAll('[data-action]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const action = btn.dataset.action;
    if (action === 'mute') {
      await alertAPI.mute();
      // 静音属于全局操作，随后关闭本次弹窗
      await alertAPI.action('skip');
    } else {
      await alertAPI.action(action);
    }
  });
});

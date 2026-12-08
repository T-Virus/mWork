'use strict';

/* 通用确认框（无边框透明窗口）：退出应用、清空数据、覆盖导入等都走这里，
 * 不再使用 Windows 原生 MessageBox，保证与主界面同一套视觉。 */
const api = window.confirmAPI;
const $ = s => document.querySelector(s);

let answered = false;
function answer(ok) {
  if (answered) return;
  answered = true;
  const r = api.answer(ok);
  if (r && r.catch) r.catch(() => {});
}

function render(p) {
  if (!p) return;
  document.body.classList.toggle('dark', p.theme === 'dark');
  document.body.dataset.tone = p.tone || 'primary';
  $('#confirm-title').textContent = p.title || '确认操作';
  $('#confirm-msg').textContent = p.message || '';
  const detail = $('#confirm-detail');
  detail.textContent = p.detail || '';
  detail.hidden = !p.detail;
  $('#confirm-ok').textContent = p.confirmText || '确定';
  $('#confirm-cancel').textContent = p.cancelText || '取消';
  const ok = $('#confirm-ok');
  ok.classList.toggle('danger', p.tone === 'danger');
  ok.classList.toggle('primary', p.tone !== 'danger');
  // 危险操作默认焦点落在「取消」，避免顺手回车就清空/退出
  (p.tone === 'danger' ? $('#confirm-cancel') : ok).focus();
}

$('#confirm-ok').addEventListener('click', () => answer(true));
$('#confirm-cancel').addEventListener('click', () => answer(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); answer(false); }
  else if (e.key === 'Enter') { e.preventDefault(); answer(true); }
});
// 点卡片外的透明区域 = 取消
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('.confirm-card')) answer(false);
});

api.onPayload(render);
api.getPayload().then(render).catch(() => {});

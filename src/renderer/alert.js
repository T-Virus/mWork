'use strict';

const alertAPI = window.alertAPI;
const $ = s => document.querySelector(s);

let dragging = false;
let lastX = 0;
let lastY = 0;

// 三种内置提示音：不同音阶组合，音量按配置百分比缩放（上限 0.3 避免刺耳）。
// 音频上下文在弹窗创建时惰性初始化，播放失败不影响提醒本身。
let audioCtx = null;
function playChime(sound, volume) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    audioCtx = audioCtx || new AudioCtx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const notes = {
      builtin1: [523.25, 659.25, 783.99],
      builtin2: [440.00, 554.37, 659.25],
      builtin3: [659.25, 830.61, 987.77]
    }[sound] || [523.25];
    const level = Math.max(0, Math.min(100, Number(volume) || 0)) / 100 * 0.3;
    if (level <= 0) return;
    const master = audioCtx.createGain();
    master.gain.value = level;
    master.connect(audioCtx.destination);
    const t0 = audioCtx.currentTime;
    notes.forEach((freq, i) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const start = t0 + i * 0.14;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(1, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.45);
      osc.connect(gain);
      gain.connect(master);
      osc.start(start);
      osc.stop(start + 0.5);
    });
  } catch (e) { /* 提示音失败不影响提醒本身 */ }
}

let renderedId = null;

function renderPayload(p) {
  if (!p || p.id === renderedId) return; // 推送与拉取都会到达，只渲染一次
  renderedId = p.id;
  playChime(p.sound, p.volume);
  $('#alert-title').textContent = p.headline || p.title || '健康提醒';
  const lines = [];
  lines.push('<div class="headline">' + escapeHtml(p.title) + '</div>');
  const bodies = p.bodies && p.bodies.length ? p.bodies : ['请按需活动一下，注意休息。'];
  for (const body of bodies) {
    lines.push('<div class="body-line">' + escapeHtml(body) + '</div>');
  }
  if (p.guides && p.guides.length) {
    lines.push('<div class="guide">' + p.guides.map(escapeHtml).join('<br>') + '</div>');
  }
  $('#alert-content').innerHTML = lines.join('');
  const snooze = $('#btn-snooze');
  snooze.disabled = !p.snoozeAllowed;
  snooze.title = p.snoozeAllowed ? '' : '同一周期内最多稍后 2 次';
}

alertAPI.onPayload(renderPayload);
// 主动拉取兜底：即使推送在监听注册前发出，也能拿到当前弹窗载荷
alertAPI.getPayload().then(renderPayload).catch(() => {});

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

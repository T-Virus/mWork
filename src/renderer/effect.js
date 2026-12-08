'use strict';

/* 全屏动画特效（纯图形动画，非字幕弹幕）
 * 五个场景各有独立 Canvas 动效：上班 / 护眼 / 补水 / 久坐 / 下班。
 * 多类型提醒按段轮播，总时长固定约 6 秒；自动结束、点击/ESC 跳过、空格完成打卡。
 * 注意：局部别名用 `api`，不可与 contextBridge 暴露的全局 `effectAPI` 同名。 */
const api = window.effectAPI;
const $ = s => document.querySelector(s);
const canvas = $('#stage');
const ctx = canvas.getContext('2d');

let W = 0, H = 0, DPR = 1;
function resize() {
  DPR = Math.min(2, window.devicePixelRatio || 1);
  W = window.innerWidth; H = window.innerHeight;
  canvas.width = Math.round(W * DPR);
  canvas.height = Math.round(H * DPR);
  canvas.style.width = W + 'px';
  canvas.style.height = H + 'px';
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
}
window.addEventListener('resize', resize);
resize();

// ---------- 提示音（与提醒弹窗同款，失败不影响动画） ----------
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
      osc.type = 'sine'; osc.frequency.value = freq;
      const start = t0 + i * 0.14;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(1, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.45);
      osc.connect(gain); gain.connect(master);
      osc.start(start); osc.stop(start + 0.5);
    });
  } catch (e) { /* 忽略 */ }
}

// ---------- 绘图工具 ----------
const PALETTES = {
  start: { a: '#ffbe6b', b: '#ff7a59', c: '#fff0c9' },
  eye:   { a: '#5fe0b0', b: '#4fb8f0', c: '#d8fff0' },
  water: { a: '#63c2ff', b: '#3a72d8', c: '#dff2ff' },
  sit:   { a: '#c39bff', b: '#ff8fb8', c: '#f0e2ff' },
  end:   { a: '#ffa06e', b: '#9a7bff', c: '#ffe6c4' }
};
const rgba = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
};
const rnd = (i, s) => { const v = Math.sin(i * 127.1 + s * 311.7) * 43758.5453; return v - Math.floor(v); };
const ease = t => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);

function glow(x, y, r, color, alpha) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, rgba(color, alpha));
  g.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
}
function circle(x, y, r, color, alpha) {
  ctx.fillStyle = rgba(color, alpha === undefined ? 1 : alpha);
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
}
function ring(x, y, r, color, alpha, w) {
  ctx.strokeStyle = rgba(color, alpha);
  ctx.lineWidth = w || 2;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
}
function line(x1, y1, x2, y2, color, alpha, w) {
  ctx.strokeStyle = rgba(color, alpha);
  ctx.lineWidth = w || 2;
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
}
function backdrop(p, t) {
  glow(W * 0.5, H * 0.44, Math.max(W, H) * 0.52, p.a, 0.10 + 0.05 * Math.sin(t * Math.PI * 2));
  glow(W * 0.16, H * 0.82, Math.max(W, H) * 0.30, p.b, 0.07);
  glow(W * 0.86, H * 0.20, Math.max(W, H) * 0.30, p.b, 0.07);
}

// ---------- 场景 1：上班（日出 + 光束 + 上升光点） ----------
function drawStart(t, p) {
  const cx = W * 0.5, horizon = H * 0.74;
  const sy = horizon + 130 - 250 * ease(t);
  glow(cx, sy, 230, p.a, 0.34);
  circle(cx, sy, 66, p.c, 0.95);
  circle(cx, sy, 92, p.a, 0.16);
  for (let i = 0; i < 14; i++) {
    const ang = i * Math.PI / 7 + t * 0.9;
    const r0 = 92, r1 = 190 + 34 * Math.sin(t * 6 + i);
    line(cx + Math.cos(ang) * r0, sy + Math.sin(ang) * r0,
         cx + Math.cos(ang) * r1, sy + Math.sin(ang) * r1, p.a, 0.20, 2);
  }
  // 地平线光带
  const g = ctx.createLinearGradient(0, horizon - 24, 0, horizon + 26);
  g.addColorStop(0, rgba(p.a, 0));
  g.addColorStop(0.5, rgba(p.a, 0.30));
  g.addColorStop(1, rgba(p.a, 0));
  ctx.fillStyle = g; ctx.fillRect(0, horizon - 24, W, 50);
  line(0, horizon, W, horizon, p.c, 0.35, 1.5);
  // 上升光点
  for (let i = 0; i < 46; i++) {
    const x = W * rnd(i, 1);
    const y = H * (1.06 - ((t * (0.5 + rnd(i, 2) * 0.8) + rnd(i, 3)) % 1) * 0.78);
    circle(x, y, 1.2 + rnd(i, 4) * 2.2, p.c, 0.18 + rnd(i, 5) * 0.45);
  }
}

// ---------- 场景 2：护眼（扩散波纹 + 大眼 + 远山） ----------
function drawEye(t, p) {
  const cx = W * 0.5, cy = H * 0.44;
  const maxR = Math.max(W, H) * 0.58;
  for (let i = 0; i < 6; i++) {
    const u = (t * 1.15 + i / 6) % 1;
    ring(cx, cy, 40 + u * maxR, p.a, 0.30 * (1 - u), 1.6);
  }
  glow(cx, cy, 190, p.b, 0.16);
  // 眼睛轮廓
  const ew = Math.min(230, W * 0.20), eh = Math.min(88, H * 0.13);
  ctx.strokeStyle = rgba(p.c, 0.85); ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.moveTo(cx - ew, cy);
  ctx.bezierCurveTo(cx - ew * 0.5, cy - eh * 1.7, cx + ew * 0.5, cy - eh * 1.7, cx + ew, cy);
  ctx.bezierCurveTo(cx + ew * 0.5, cy + eh * 1.7, cx - ew * 0.5, cy + eh * 1.7, cx - ew, cy);
  ctx.stroke();
  const px = cx + Math.sin(t * Math.PI * 2) * (ew * 0.10);
  circle(px, cy, 32, p.a, 0.92);
  circle(px, cy, 15, '#0b1b22', 1);
  circle(px - 9, cy - 9, 5, p.c, 0.9);
  // 远眺山峦剪影
  ctx.fillStyle = rgba(p.b, 0.16);
  ctx.beginPath(); ctx.moveTo(0, H);
  for (let x = 0; x <= W; x += W / 12) {
    ctx.lineTo(x, H * 0.80 - 34 * Math.abs(Math.sin(x * 0.006 + 1.2)));
  }
  ctx.lineTo(W, H); ctx.closePath(); ctx.fill();
  for (let i = 0; i < 30; i++) {
    const x = W * rnd(i, 8), y = H * (0.20 + rnd(i, 9) * 0.62);
    circle(x, y + Math.sin(t * 5 + i) * 8, 1 + rnd(i, 10) * 1.8, p.c, 0.28);
  }
}

// ---------- 场景 3：补水（落水滴 + 水杯水位 + 涟漪） ----------
function drawWater(t, p) {
  const cx = W * 0.5, cy = H * 0.56;
  // 下落水滴
  for (let i = 0; i < 12; i++) {
    const x = W * (0.10 + 0.80 * rnd(i, 11));
    const u = (t * (0.9 + rnd(i, 12) * 0.9) + rnd(i, 13)) % 1;
    const y = H * 0.06 + u * H * 0.44;
    ctx.fillStyle = rgba(p.c, 0.30 + 0.55 * (1 - u));
    ctx.beginPath();
    ctx.moveTo(x, y - 11);
    ctx.bezierCurveTo(x + 8, y - 1, x + 7, y + 8, x, y + 9);
    ctx.bezierCurveTo(x - 7, y + 8, x - 8, y - 1, x, y - 11);
    ctx.fill();
  }
  // 玻璃杯
  const gw = Math.min(120, W * 0.10), gh = Math.min(180, H * 0.25);
  const top = cy - gh / 2;
  ctx.strokeStyle = rgba(p.c, 0.65); ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(cx - gw / 2, top); ctx.lineTo(cx - gw / 2 + 8, top + gh);
  ctx.lineTo(cx + gw / 2 - 8, top + gh); ctx.lineTo(cx + gw / 2, top);
  ctx.stroke();
  // 水位上升
  const level = 0.18 + 0.62 * ease(t);
  const wy = top + gh * (1 - level);
  ctx.fillStyle = rgba(p.a, 0.30);
  ctx.beginPath(); ctx.moveTo(cx - gw / 2 + 4, wy);
  for (let x = 0; x <= gw - 8; x += 6) {
    ctx.lineTo(cx - gw / 2 + 4 + x, wy + Math.sin(x * 0.09 + t * 7) * 3.2);
  }
  ctx.lineTo(cx + gw / 2 - 4, top + gh); ctx.lineTo(cx - gw / 2 + 4, top + gh);
  ctx.closePath(); ctx.fill();
  glow(cx, cy + gh * 0.22, 130, p.a, 0.20);
  // 涟漪
  for (let i = 0; i < 4; i++) {
    const u = (t * 1.4 + i / 4) % 1;
    ring(cx, H * 0.86, 12 + u * W * 0.30, p.b, 0.28 * (1 - u), 1.6);
  }
  // 气泡
  for (let i = 0; i < 16; i++) {
    const x = cx + (rnd(i, 14) - 0.5) * (gw - 22);
    const u = (t * (0.7 + rnd(i, 15) * 0.8) + rnd(i, 16)) % 1;
    circle(x, top + gh - u * gh * level, 1 + rnd(i, 17) * 2.4, p.c, 0.45 * (1 - u));
  }
}

// ---------- 场景 4：久坐（坐姿→起立 + 上升箭头） ----------
function drawSit(t, p) {
  const cx = W * 0.5, base = H * 0.72;
  const k = ease(t);
  // 拉伸光线
  for (let i = 0; i < 9; i++) {
    const x = cx + (i - 4) * 46;
    const h = 60 + 150 * (0.35 + 0.65 * Math.abs(Math.sin(t * 4 + i * 0.7)));
    line(x, base - h, x, base - h - 26, p.c, 0.20, 2);
  }
  // 简笔人形：坐姿到站姿插值
  const hipY = base - (18 + 92 * k);
  const headY = hipY - 78;
  ctx.strokeStyle = rgba(p.c, 0.92); ctx.lineWidth = 5; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  circle(cx, headY, 20, p.c, 0.95);                       // 头
  ctx.beginPath(); ctx.moveTo(cx, headY + 20); ctx.lineTo(cx, hipY); ctx.stroke();  // 躯干
  const legY = base;
  const spread = 16 + 22 * k;
  ctx.beginPath(); ctx.moveTo(cx, hipY);
  ctx.lineTo(cx - spread, legY - (1 - k) * 26); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx, hipY);
  ctx.lineTo(cx + spread, legY - (1 - k) * 26); ctx.stroke();
  const armUp = k > 0.45;
  ctx.beginPath(); ctx.moveTo(cx, headY + 34);
  ctx.lineTo(cx - 44, armUp ? headY - 18 : headY + 62); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(cx, headY + 34);
  ctx.lineTo(cx + 44, armUp ? headY - 18 : headY + 62); ctx.stroke();
  // 椅子（坐姿时可见）
  if (k < 0.5) {
    ctx.strokeStyle = rgba(p.b, 0.6 * (1 - k * 2)); ctx.lineWidth = 3;
    ctx.strokeRect(cx - 40, base - 22, 80, 8);
    line(cx - 36, base - 14, cx - 36, base + 12, p.b, 0.5, 3);
    line(cx + 36, base - 14, cx + 36, base + 12, p.b, 0.5, 3);
  }
  // 上升箭头与粒子
  for (let i = 0; i < 5; i++) {
    const x = cx + (i - 2) * 96;
    const y = H * (0.62 - ((t * 0.9 + i * 0.2) % 1) * 0.42);
    line(x, y + 16, x, y - 12, p.a, 0.42, 2.5);
    line(x - 7, y - 4, x, y - 12, p.a, 0.42, 2.5);
    line(x + 7, y - 4, x, y - 12, p.a, 0.42, 2.5);
  }
  for (let i = 0; i < 34; i++) {
    const x = W * rnd(i, 21);
    const y = H * (1.02 - ((t * (0.6 + rnd(i, 22)) + rnd(i, 23)) % 1) * 0.86);
    circle(x, y, 1 + rnd(i, 24) * 2, p.b, 0.30);
  }
}

// ---------- 场景 5：下班（日落 + 星辰 + 城市剪影） ----------
function drawEnd(t, p) {
  const cx = W * 0.5;
  const sy = H * 0.34 + 170 * ease(t);
  glow(cx, sy, 240, p.a, 0.30);
  circle(cx, sy, 70, p.a, 0.90);
  circle(cx, sy, 104, p.a, 0.12);
  // 星辰逐渐浮现
  const starCount = Math.floor(80 * ease(t));
  for (let i = 0; i < starCount; i++) {
    const x = W * rnd(i, 31), y = H * 0.55 * rnd(i, 32);
    circle(x, y, 0.7 + rnd(i, 33) * 1.5, p.c, 0.25 + 0.55 * rnd(i, 34));
  }
  // 城市剪影
  ctx.fillStyle = rgba(p.b, 0.34);
  let x = 0;
  let i = 0;
  while (x < W) {
    const bw = 34 + rnd(i, 35) * 58;
    const bh = 40 + rnd(i, 36) * 130;
    ctx.fillRect(x, H * 0.80 - bh, bw - 5, bh);
    x += bw; i++;
  }
  ctx.fillStyle = rgba('#0a1020', 0.55);
  ctx.fillRect(0, H * 0.80, W, H * 0.20);
  // 归家光带（横向流动光点）
  const g = ctx.createLinearGradient(0, 0, W, 0);
  g.addColorStop(0, rgba(p.a, 0)); g.addColorStop(0.5, rgba(p.c, 0.22)); g.addColorStop(1, rgba(p.a, 0));
  ctx.fillStyle = g; ctx.fillRect(0, H * 0.815, W, 3);
  for (let j = 0; j < 26; j++) {
    const u = (t * 0.8 + rnd(j, 37)) % 1;
    circle(W * u, H * 0.817, 1.5 + rnd(j, 38) * 2.4, p.c, 0.55 * (1 - Math.abs(u - 0.5) * 1.4));
  }
  for (let j = 0; j < 18; j++) {
    const x = W * rnd(j, 39), y = H * (0.2 + rnd(j, 40) * 0.5);
    circle(x, y + Math.sin(t * 4 + j) * 6, 1 + rnd(j, 41) * 1.6, p.a, 0.22);
  }
}

const DRAW = { start: drawStart, eye: drawEye, water: drawWater, sit: drawSit, end: drawEnd };

// ---------- 播放控制 ----------
let payload = null;
let scenes = ['eye'];
let totalMs = 6000;
let raf = 0;
let finished = false;
let rendered = false;
let startAt = 0;
let lastIdx = -1;

function applySceneText(idx) {
  if (idx === lastIdx) return;
  lastIdx = idx;
  const key = scenes[idx];
  const p = PALETTES[key] || PALETTES.eye;
  document.documentElement.style.setProperty('--accent', p.a);
  const texts = (payload && payload.texts && payload.texts[key]) || {};
  $('#badge').textContent = texts.badge || '健康提醒';
  $('#scene-title').textContent = texts.title || '健康提醒';
  $('#scene-sub').textContent = texts.sub || '';
  const dots = $('#scene-dots');
  dots.innerHTML = scenes.map((_, i) => '<i class="' + (i === idx ? 'on' : '') + '"></i>').join('');
  // 重放标题入场动画
  const h = $('#scene-title');
  h.style.animation = 'none'; void h.offsetWidth; h.style.animation = '';
}

function frame() {
  if (finished || !payload) return;
  const elapsed = performance.now() - startAt;
  const u = Math.min(1, elapsed / totalMs);
  const idx = Math.min(scenes.length - 1, Math.floor(u * scenes.length));
  const local = Math.min(1, u * scenes.length - idx);
  applySceneText(idx);
  const key = scenes[idx];
  const p = PALETTES[key] || PALETTES.eye;
  ctx.clearRect(0, 0, W, H);
  backdrop(p, u);
  (DRAW[key] || drawEye)(local, p);
  $('#bar').style.width = (u * 100).toFixed(1) + '%';
  if (u >= 1) { finish('auto'); return; }
  raf = requestAnimationFrame(frame);
}

function finish(action) {
  if (finished) return;
  finished = true;
  cancelAnimationFrame(raf);
  try { const r = api.close(action); if (r && r.catch) r.catch(() => {}); } catch (e) { /* 主进程有硬兜底 */ }
}

function render(p) {
  if (!p || rendered) return; // 推送与拉取都会到达，只渲染一次
  rendered = true;
  payload = p;
  scenes = Array.isArray(p.scenes) && p.scenes.length ? p.scenes : ['eye'];
  totalMs = Math.max(1500, Number(p.totalMs) || 6000);
  playChime(p.sound, p.volume);
  startAt = performance.now();
  frame();
}

api.onPayload(render);
api.getPayload().then(render).catch(() => {});

// 点击任意处 = 跳过；空格/回车 = 完成打卡；ESC = 跳过
document.addEventListener('click', () => finish('skip'));
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); finish('skip'); }
  else if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); finish('complete'); }
});

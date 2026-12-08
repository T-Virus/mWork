'use strict';

/* 全屏动画特效（纯图形动画，非字幕弹幕）
 * 五个场景各有独立 Canvas 动效：上班 / 护眼 / 补水 / 久坐 / 下班。
 * 形态：整屏半透明蒙层（桌面仍可见），左侧玻璃文案板 + 右侧主图形，
 * 环境光、横向扫光与漂浮粒子横跨整屏，读作“全屏动效”而不是一张纯色海报。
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

// 主图形舞台：偏右，给左侧文案板留出位置
const stage = () => {
  const s = Math.min(W * 0.30, H * 0.40);
  return { cx: W * 0.685, cy: H * 0.52, s };
};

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
  start: { a: '#ffb877', b: '#ff8a5c', c: '#fff2da', sky: '#241a20' },
  eye:   { a: '#4fd8b6', b: '#3fa5e8', c: '#e6fff8', sky: '#0d1a24' },
  water: { a: '#4fb4ff', b: '#3a68cf', c: '#e2f5ff', sky: '#08131f' },
  sit:   { a: '#8b6cf5', b: '#ef7ba6', c: '#e9ddff', sky: '#151026' },
  end:   { a: '#ff9f6b', b: '#8d7bff', c: '#ffe3c4', sky: '#160f1e' }
};
const rgba = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
};
const rnd = (i, s) => { const v = Math.sin(i * 127.1 + s * 311.7) * 43758.5453; return v - Math.floor(v); };
const ease = t => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);
const easeInOut = t => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

function glow(x, y, r, color, alpha) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, rgba(color, alpha));
  g.addColorStop(0.55, rgba(color, alpha * 0.34));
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
  ctx.lineWidth = w || 1.5;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
}
function softDisc(x, y, r, color, alpha) {
  const g = ctx.createRadialGradient(x, y, r * 0.2, x, y, r);
  g.addColorStop(0, rgba(color, alpha));
  g.addColorStop(0.72, rgba(color, alpha * 0.92));
  g.addColorStop(1, rgba(color, alpha * 0.55));
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
}

/** 全屏氛围：三段光晕 + 一条缓慢横扫的高光，让整块屏幕都在动 */
function ambient(p, t) {
  const { cx, cy, s } = stage();
  const breathe = 1 + 0.06 * Math.sin(t * Math.PI * 2);
  glow(cx, cy, s * 2.4 * breathe, p.a, 0.10);
  glow(W * 0.10, H * 0.88, s * 1.7, p.b, 0.065);
  glow(W * 0.96, H * 0.08, s * 1.3, p.c, 0.045);

  // 舞台底衬：主图形周围一层极轻的暗雾，浅色桌面上图形也能立得住；
  // 半径远大于图形、边缘全透明，不会退化成“纯色背景”。透明度压到很低，避免吃掉动效亮度。
  const scrim = ctx.createRadialGradient(cx, cy, s * 0.25, cx, cy, s * 1.95);
  scrim.addColorStop(0, 'rgba(4,9,16,.16)');
  scrim.addColorStop(0.55, 'rgba(4,9,16,.055)');
  scrim.addColorStop(1, 'rgba(4,9,16,0)');
  ctx.fillStyle = scrim;
  ctx.fillRect(cx - s * 1.95, cy - s * 1.95, s * 3.9, s * 3.9);

  // 横向扫光：6 秒里从左到右扫一遍，边缘全透明，不产生硬边
  const sweep = ((t * 0.62) % 1) * 1.5 - 0.25;
  const sx = W * sweep;
  const half = W * 0.42;
  const g = ctx.createLinearGradient(sx - half, 0, sx + half, 0);
  g.addColorStop(0, rgba(p.c, 0));
  g.addColorStop(0.5, rgba(p.c, 0.05));
  g.addColorStop(1, rgba(p.c, 0));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
}

/** 漂浮尘埃：整屏分布，左侧文案区自动减淡，避免干扰阅读 */
function dust(p, t, count, seed) {
  for (let i = 0; i < count; i++) {
    const x = W * rnd(i, seed);
    const drift = Math.sin(t * 2 + i) * 14;
    const y = H * (1.04 - ((t * (0.20 + rnd(i, seed + 1) * 0.40) + rnd(i, seed + 2)) % 1) * 0.92);
    const a = (0.10 + rnd(i, seed + 3) * 0.28) * (x < W * 0.44 ? 0.30 : 1);
    circle(x + drift, y, 0.9 + rnd(i, seed + 4) * 1.6, p.c, a);
  }
}

// ---------- 场景 1：上班（升起的日轮 + 柔和光弧 + 地平光带） ----------
function drawStart(t, p) {
  const { cx, cy, s } = stage();
  const horizon = cy + s * 0.66;
  const rise = easeInOut(t);
  const sunY = horizon - s * 0.22 + s * 0.15 * (1 - rise);

  const sky = ctx.createRadialGradient(cx, sunY, s * 0.04, cx, sunY, s * 1.9);
  sky.addColorStop(0, rgba(p.a, 0.22));
  sky.addColorStop(0.42, rgba(p.b, 0.10));
  sky.addColorStop(1, rgba(p.b, 0));
  ctx.fillStyle = sky;
  ctx.fillRect(cx - s * 1.9, sunY - s * 1.9, s * 3.8, s * 3.8);

  glow(cx, sunY, s * 1.05, p.a, 0.28);

  const sunG = ctx.createRadialGradient(cx, sunY - s * 0.055, s * 0.01, cx, sunY, s * 0.175);
  sunG.addColorStop(0, '#fffdf6');
  sunG.addColorStop(0.5, '#ffe0b2');
  sunG.addColorStop(1, rgba(p.a, 0.92));
  ctx.fillStyle = sunG;
  ctx.beginPath(); ctx.arc(cx, sunY, s * 0.175, 0, Math.PI * 2); ctx.fill();

  ctx.save();
  ctx.filter = 'blur(' + Math.round(s * 0.05) + 'px)';
  ring(cx, sunY, s * 0.215, p.c, 0.45, s * 0.035);
  ctx.restore();

  // 三段缓慢旋转的细弧，给静态光晕一点生命感
  for (let k = 0; k < 3; k++) {
    const r = s * (0.32 + k * 0.12);
    const a0 = t * 0.5 + k * 2.1;
    ctx.strokeStyle = rgba(p.a, 0.26 - k * 0.06);
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(cx, sunY, r, a0, a0 + Math.PI * 1.15);
    ctx.stroke();
  }

  // 地平线光带：横跨整屏，两端淡出
  for (let i = 0; i < 3; i++) {
    const ly = horizon + i * s * 0.075;
    const half = W * (0.62 - i * 0.09);
    const g = ctx.createLinearGradient(cx - half, 0, cx + half, 0);
    g.addColorStop(0, rgba(p.a, 0));
    g.addColorStop(0.5, rgba(p.c, 0.20 - i * 0.055));
    g.addColorStop(1, rgba(p.a, 0));
    ctx.fillStyle = g;
    ctx.fillRect(cx - half, ly, half * 2, 1.6);
  }

  for (let i = 0; i < 34; i++) {
    const x = cx + (rnd(i, 5) - 0.5) * s * 2.4;
    const y = horizon - ((t * (0.5 + rnd(i, 6) * 0.7) + rnd(i, 7)) % 1) * s * 1.35;
    const a = 0.5 * Math.max(0, 1 - Math.abs(x - cx) / (s * 1.25));
    circle(x, y, 0.9 + rnd(i, 8) * 1.5, p.c, a * 0.75);
  }
}

// ---------- 场景 2：护眼（远眺：层叠山脊 + 薄雾 + 飞鸟） ----------
function ridgeLine(L, t) {
  const x0 = -W * 0.04, x1 = W * 1.04;
  for (let x = x0, i = 0; x <= x1; x += 16, i++) {
    const y = L.base
      + Math.sin(x * L.freq + t * L.speed + L.seed) * L.amp
      + Math.sin(x * L.freq * 0.42 - t * L.speed * 0.55 + L.seed * 2.3) * L.amp * 0.5;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
}

function drawEye(t, p) {
  const { cx, cy, s } = stage();

  // 远处的光：视线的落点，也是整幅画面的焦点
  const fx = cx + s * 0.62, fy = cy - s * 0.66;
  glow(fx, fy, s * 0.95, p.c, 0.20);
  ring(fx, fy, s * 0.078, p.c, 0.20, 1.2);
  softDisc(fx, fy, s * 0.042, p.c, 0.8);

  // 薄雾：两条横贯整屏的柔光带，慢慢横向漂移
  for (let i = 0; i < 2; i++) {
    const my = cy + s * (0.34 + i * 0.34);
    const shift = Math.sin(t * 0.8 + i * 2.2) * W * 0.05;
    const g = ctx.createLinearGradient(0, my - s * 0.12, 0, my + s * 0.12);
    g.addColorStop(0, rgba(p.c, 0));
    g.addColorStop(0.5, rgba(p.c, 0.055));
    g.addColorStop(1, rgba(p.c, 0));
    ctx.fillStyle = g;
    ctx.fillRect(shift - W * 0.1, my - s * 0.12, W * 1.2, s * 0.24);
  }

  // 三层山脊：越近越亮、漂移越快，形成纵深
  const layers = [
    { base: cy + s * 0.20, amp: s * 0.15, col: p.b, alpha: 0.15, seed: 1.7, speed: 0.10, freq: 0.0021 },
    { base: cy + s * 0.48, amp: s * 0.19, col: p.a, alpha: 0.19, seed: 4.3, speed: 0.17, freq: 0.0028 },
    { base: cy + s * 0.84, amp: s * 0.23, col: p.b, alpha: 0.26, seed: 8.1, speed: 0.26, freq: 0.0036 }
  ];
  layers.forEach((L, idx) => {
    ctx.beginPath();
    ctx.moveTo(-W * 0.04, H + 4);
    ridgeLine(L, t);
    ctx.lineTo(W * 1.04, H + 4);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, L.base - L.amp, 0, H);
    g.addColorStop(0, rgba(L.col, L.alpha));
    g.addColorStop(1, rgba(L.col, L.alpha * 0.14));
    ctx.fillStyle = g;
    ctx.fill();

    // 山脊受光边
    ctx.beginPath();
    ridgeLine(L, t);
    ctx.strokeStyle = rgba(idx === 1 ? p.c : p.a, 0.30 - idx * 0.06);
    ctx.lineWidth = 1.4;
    ctx.stroke();
  });

  // 飞鸟：三只，慢慢往左飞，翅膀轻微起伏
  for (let i = 0; i < 3; i++) {
    const u = (t * (0.10 + i * 0.03) + i * 0.29) % 1;
    const bx = cx + s * 1.0 - u * s * 2.3;
    const by = cy - s * (0.40 + i * 0.16) + Math.sin(t * 1.4 + i * 1.7) * s * 0.035;
    const w = s * 0.030 * (0.9 + 0.1 * Math.sin(t * 7 + i));
    const a = 0.55 * Math.sin(Math.PI * u);
    if (a <= 0.01) continue;
    ctx.strokeStyle = rgba(p.b, a);
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    ctx.shadowColor = 'rgba(6,10,18,.35)';
    ctx.shadowBlur = 6;
    ctx.beginPath();
    ctx.moveTo(bx - w, by);
    ctx.quadraticCurveTo(bx - w * 0.5, by - w * 0.85, bx, by);
    ctx.quadraticCurveTo(bx + w * 0.5, by - w * 0.85, bx + w, by);
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  // 空气中的光点
  for (let i = 0; i < 26; i++) {
    const x = W * rnd(i, 43);
    const y = cy - s * 0.9 + ((t * 0.12 + rnd(i, 44)) % 1) * s * 1.5;
    const a = 0.22 * Math.max(0, Math.sin(Math.PI * ((y - (cy - s * 0.9)) / (s * 1.5))));
    circle(x, y, 0.8 + rnd(i, 45) * 1.2, p.c, a * (x < W * 0.42 ? 0.35 : 1));
  }
}

// ---------- 场景 3：补水（玻璃杯注水 + 水流 + 桌面涟漪） ----------
function drawWater(t, p) {
  const { cx, cy, s } = stage();
  const gw = s * 0.40, gh = s * 0.72;
  const top = cy - gh * 0.52, bottom = top + gh;
  const left = cx - gw / 2, right = cx + gw / 2;
  const taper = gw * 0.045;
  const br = gw * 0.14;                 // 杯底圆角
  const innerH = bottom - top - gw * 0.09;
  const INK = '#081722';                // 深色衬底：浅色桌面上也看得见轮廓

  // 杯后的柔光暗雾：让玻璃有体积，而不是一个蓝色色块
  const scrim = ctx.createRadialGradient(cx, cy, s * 0.10, cx, cy, s * 1.30);
  scrim.addColorStop(0, 'rgba(5,12,20,.18)');
  scrim.addColorStop(0.55, 'rgba(5,12,20,.07)');
  scrim.addColorStop(1, 'rgba(5,12,20,0)');
  ctx.fillStyle = scrim;
  ctx.fillRect(cx - s * 1.15, cy - s * 1.15, s * 2.3, s * 2.3);

  // 桌面扩散涟漪：宽到整块屏幕都能感到“水在动”
  for (let i = 0; i < 4; i++) {
    const u = (t * 0.6 + i / 4) % 1;
    ctx.strokeStyle = rgba(p.c, 0.26 * (1 - u));
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.ellipse(cx, bottom + s * 0.02, gw * (0.50 + u * 1.60), gw * (0.10 + u * 0.32), 0, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 杯底投影
  ctx.save();
  ctx.filter = 'blur(' + Math.round(s * 0.035) + 'px)';
  ctx.fillStyle = 'rgba(3,8,14,.42)';
  ctx.beginPath();
  ctx.ellipse(cx, bottom + s * 0.015, gw * 0.52, gw * 0.10, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // 杯体：上宽下略窄，杯底圆角
  const cupPath = () => {
    ctx.beginPath();
    ctx.moveTo(left, top);
    ctx.lineTo(left + taper, bottom - br);
    ctx.quadraticCurveTo(left + taper, bottom, left + taper + br, bottom);
    ctx.lineTo(right - taper - br, bottom);
    ctx.quadraticCurveTo(right - taper, bottom, right - taper, bottom - br);
    ctx.lineTo(right, top);
  };

  // 玻璃本体：中间透、两侧略暗，读作玻璃而不是实心块
  cupPath();
  const body = ctx.createLinearGradient(left, 0, right, 0);
  body.addColorStop(0, 'rgba(6,18,28,.36)');
  body.addColorStop(0.16, 'rgba(9,24,36,.10)');
  body.addColorStop(0.5, 'rgba(12,30,44,.04)');
  body.addColorStop(0.86, 'rgba(9,24,36,.10)');
  body.addColorStop(1, 'rgba(6,18,28,.36)');
  ctx.fillStyle = body;
  ctx.fill();

  // 水位：从 30% 注到 78%
  const level = 0.30 + 0.48 * easeInOut(t);
  const waterTop = bottom - innerH * level;

  ctx.save();
  cupPath();
  ctx.closePath();
  ctx.clip();

  const wg = ctx.createLinearGradient(0, waterTop, 0, bottom);
  wg.addColorStop(0, rgba(p.a, 0.52));
  wg.addColorStop(0.5, rgba(p.b, 0.60));
  wg.addColorStop(1, 'rgba(10,34,62,.74)');
  ctx.fillStyle = wg;
  ctx.beginPath();
  ctx.moveTo(left - 4, waterTop);
  for (let x = left - 4; x <= right + 4; x += 3) {
    ctx.lineTo(x, waterTop + Math.sin((x - left) * 0.05 + t * 7) * 2.4 + Math.sin((x - left) * 0.013 - t * 3) * 1.6);
  }
  ctx.lineTo(right + 4, bottom + 4);
  ctx.lineTo(left - 4, bottom + 4);
  ctx.closePath();
  ctx.fill();

  // 水中焦散：两条柔和的亮带
  ctx.save();
  ctx.filter = 'blur(6px)';
  for (let i = 0; i < 2; i++) {
    const y = waterTop + innerH * (0.25 + i * 0.32);
    const g2 = ctx.createLinearGradient(left, y, right, y + gh * 0.06);
    g2.addColorStop(0, rgba(p.c, 0));
    g2.addColorStop(0.5, rgba(p.c, 0.16 - i * 0.05));
    g2.addColorStop(1, rgba(p.c, 0));
    ctx.fillStyle = g2;
    ctx.fillRect(left, y, gw, gh * 0.07);
  }
  ctx.restore();

  // 气泡
  for (let i = 0; i < 16; i++) {
    const bx = cx + (rnd(i, 11) - 0.5) * gw * 0.72;
    const u = (t * (0.6 + rnd(i, 12) * 0.7) + rnd(i, 13)) % 1;
    const by = bottom - u * (bottom - waterTop);
    if (by > waterTop + 3) circle(bx, by, 0.8 + rnd(i, 14) * 1.7, p.c, 0.42 * (1 - u * 0.7));
  }
  ctx.restore();

  // 水面：深色衬底 + 亮边椭圆，水位上升看得出来
  const surfY = waterTop;
  const sh = gw / 2 - taper * 0.8;
  ctx.beginPath(); ctx.ellipse(cx, surfY, sh, gw * 0.058, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(8,26,44,.40)'; ctx.fill();
  ctx.beginPath(); ctx.ellipse(cx, surfY, sh, gw * 0.058, 0, 0, Math.PI * 2);
  ctx.strokeStyle = rgba(p.c, 0.72); ctx.lineWidth = 1.6; ctx.stroke();

  // 杯口：先深后亮，杯壁厚度就出来了
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.beginPath(); ctx.ellipse(cx, top, gw / 2, gw * 0.062, 0, 0, Math.PI * 2);
  ctx.strokeStyle = rgba(INK, 0.50); ctx.lineWidth = 5; ctx.stroke();
  ctx.beginPath(); ctx.ellipse(cx, top, gw / 2, gw * 0.062, 0, 0, Math.PI * 2);
  ctx.strokeStyle = rgba(p.c, 0.42); ctx.lineWidth = 1.4; ctx.stroke();

  // 杯壁：深色衬底 + 亮边
  cupPath(); ctx.strokeStyle = rgba(INK, 0.52); ctx.lineWidth = 6; ctx.stroke();
  cupPath(); ctx.strokeStyle = rgba(p.c, 0.78); ctx.lineWidth = 1.8; ctx.stroke();

  // 杯身反光：一条细长柔光
  ctx.save();
  ctx.filter = 'blur(3px)';
  const hi = ctx.createLinearGradient(0, top, 0, bottom);
  hi.addColorStop(0, rgba(p.c, 0.30));
  hi.addColorStop(0.5, rgba(p.c, 0.14));
  hi.addColorStop(1, rgba(p.c, 0));
  ctx.fillStyle = hi;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(left + gw * 0.13, top + gh * 0.10, gw * 0.05, gh * 0.66, gw * 0.03);
  else ctx.rect(left + gw * 0.13, top + gh * 0.10, gw * 0.05, gh * 0.66);
  ctx.fill();
  ctx.restore();

  // 从杯口上方注入的细水流（上端渐隐，不至于像一根电线）
  const pourX = cx + gw * 0.02;
  const startY = top - gh * 0.20;
  const streamPath = () => {
    ctx.beginPath();
    for (let y = startY, i = 0; y <= surfY; y += 5, i++) {
      const k = (y - startY) / Math.max(1, surfY - startY);
      const x = pourX + Math.sin((y - startY) * 0.05 + t * 11) * 2.2 * (0.3 + k * 0.7);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
  };
  const sg = ctx.createLinearGradient(0, startY, 0, surfY);
  sg.addColorStop(0, rgba(p.c, 0));
  sg.addColorStop(0.5, rgba(p.c, 0.40));
  sg.addColorStop(1, rgba(p.c, 0.66));
  ctx.lineCap = 'round';
  streamPath(); ctx.strokeStyle = rgba(INK, 0.22); ctx.lineWidth = 4.4; ctx.stroke();
  streamPath(); ctx.strokeStyle = sg; ctx.lineWidth = 2.2; ctx.stroke();

  for (let i = 0; i < 3; i++) {
    const u = (t * 1.9 + i / 3) % 1;
    const y = startY + u * (surfY - startY);
    circle(pourX + Math.sin(u * 5 + t * 11) * 1.6, y, 1.2 + (1 - u) * 1.0, p.c, 0.5 * (1 - u * 0.4));
  }
  const hit = (t * 1.7) % 1;
  ctx.strokeStyle = rgba(p.c, 0.45 * (1 - hit));
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.ellipse(pourX, surfY, gw * (0.05 + hit * 0.22), gw * (0.016 + hit * 0.06), 0, 0, Math.PI * 2);
  ctx.stroke();

  // 杯口飘起的水汽光点
  for (let i = 0; i < 12; i++) {
    const u = (t * 0.5 + rnd(i, 51)) % 1;
    const x = left + rnd(i, 52) * gw;
    const y = top - u * gh * 0.5;
    circle(x, y, 0.8 + rnd(i, 53) * 1.2, p.c, 0.22 * Math.sin(Math.PI * u));
  }
}

// ---------- 场景 4：久坐（座椅淡出 + 柔和上升光柱与箭羽，抽象表达“起身”） ----------
function drawSit(t, p) {
  const { cx, cy, s } = stage();
  const k = easeInOut(t);
  const seatY = cy + s * 0.30;
  const seatL = cx - s * 0.32, seatR = cx + s * 0.10;
  const seatCx = (seatL + seatR) / 2;

  glow(seatCx, cy + s * 0.02, s * 0.74, p.a, 0.12 + 0.035 * Math.sin(t * Math.PI * 3));

  // 椅子用「半透明剪影」而不是描边：实心块读作物体，细描边容易像线框草图
  const ca = Math.max(0, 0.26 - k * 0.22);
  if (ca > 0.012) {
    const rrect = (x, y, w, h, r) => {
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
      else ctx.rect(x, y, w, h);
      ctx.fill();
    };
    ctx.save();
    ctx.filter = 'blur(' + Math.round(s * 0.008) + 'px)';
    ctx.shadowColor = 'rgba(6,10,18,.40)';
    ctx.shadowBlur = Math.round(s * 0.035);
    ctx.fillStyle = rgba(p.a, Math.min(0.55, ca * 1.25));
    // 靠背
    rrect(seatR - s * 0.062, seatY - s * 0.31, s * 0.062, s * 0.31, s * 0.030);
    // 座面
    rrect(seatL, seatY - s * 0.030, seatR - seatL, s * 0.060, s * 0.030);
    // 两条腿：略微外撇的四边形
    const leg = (x0, x1, dx) => {
      ctx.beginPath();
      ctx.moveTo(x0, seatY);
      ctx.lineTo(x1, seatY);
      ctx.lineTo(x1 + dx, seatY + s * 0.26);
      ctx.lineTo(x0 + dx, seatY + s * 0.26);
      ctx.closePath();
      ctx.fill();
    };
    leg(seatL + s * 0.045, seatL + s * 0.075, -s * 0.045);
    leg(seatR - s * 0.105, seatR - s * 0.075, s * 0.030);
    ctx.restore();
  }

  // 起身光柱：模糊边缘，读作“光”而不是“胶囊”
  const colH = s * (0.40 + 0.54 * k);
  const colW = s * 0.26;
  ctx.save();
  ctx.filter = 'blur(' + Math.round(s * 0.045) + 'px)';
  const cg = ctx.createLinearGradient(0, seatY, 0, seatY - colH);
  cg.addColorStop(0, rgba(p.a, 0.38));
  cg.addColorStop(0.5, rgba(p.a, 0.14));
  cg.addColorStop(1, rgba(p.a, 0));
  ctx.fillStyle = cg;
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(seatCx - colW / 2, seatY - colH, colW, colH, colW / 2);
  else ctx.rect(seatCx - colW / 2, seatY - colH, colW, colH);
  ctx.fill();
  ctx.restore();

  // 上升的柔化箭羽（三枚错峰，越往上越细，配合粒子读作“升起”）
  for (let i = 0; i < 3; i++) {
    const u = (t * 0.95 + i / 3) % 1;
    const y = seatY - s * 0.34 - u * s * 0.68;
    const alpha = 0.52 * Math.sin(Math.PI * u);
    const w = s * 0.115 * (1 - u * 0.30);
    ctx.strokeStyle = rgba(p.a, Math.min(0.85, alpha * 1.5));
    ctx.lineWidth = 3.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(6,10,18,.45)';
    ctx.shadowBlur = Math.round(s * 0.03);
    ctx.beginPath();
    ctx.moveTo(seatCx - w, y + w * 0.58);
    ctx.lineTo(seatCx, y);
    ctx.lineTo(seatCx + w, y + w * 0.58);
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  // 上升的细小光点：填补箭羽之间的空隙
  for (let i = 0; i < 12; i++) {
    const u = (t * 0.7 + rnd(i, 71)) % 1;
    const y = seatY - s * 0.12 - u * s * 0.86;
    const x = seatCx + (rnd(i, 72) - 0.5) * s * 0.36 * (1 - u * 0.4);
    circle(x, y, 0.9 + rnd(i, 73) * 1.2, p.a, 0.45 * Math.sin(Math.PI * u));
  }

  // 地面涟漪（离开座位）
  const gk = Math.min(1, t * 1.5);
  ctx.strokeStyle = rgba(p.b, 0.20 * (1 - gk));
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.ellipse(seatCx, seatY + s * 0.27, s * (0.26 + gk * 0.40), s * (0.07 + gk * 0.09), 0, 0, Math.PI * 2);
  ctx.stroke();
}

// ---------- 场景 5：下班（太阳顺时针沉入地平线，月亮顺时针升起） ----------
function drawEnd(t, p) {
  const { cx, cy, s } = stage();
  const horizon = cy + s * 0.42;
  const k = easeInOut(t);

  // 天空：晚霞随日落退去，夜色从上方压下来
  const sky = ctx.createLinearGradient(0, horizon - s * 1.55, 0, horizon + s * 0.55);
  sky.addColorStop(0, rgba(p.b, 0.06 + 0.10 * k));
  sky.addColorStop(0.45, rgba(p.b, 0.08 + 0.05 * k));
  sky.addColorStop(0.82, rgba(p.a, 0.20 * (1 - 0.55 * k)));
  sky.addColorStop(1, rgba(p.a, 0));
  ctx.fillStyle = sky;
  ctx.fillRect(0, horizon - s * 1.55, W, s * 2.1);

  // 太阳：以地平线上一点为圆心，角度随时间递增（屏幕上即顺时针），
  // 用线性时间轴推进，节奏均匀，不会开头一下冲到底。
  const sunP = Math.min(1, t / 0.68);
  const sunA = -0.62 * Math.PI + 0.74 * Math.PI * easeInOut(sunP);
  const sunOrbit = s * 0.52;
  const sunX = cx + sunOrbit * Math.cos(sunA);
  const sunY = horizon + sunOrbit * Math.sin(sunA);
  const sunR = s * 0.155;
  const sunAlive = 1 - Math.min(1, Math.max(0, (t - 0.60) / 0.10));  // 沉没后光晕收掉

  // 月亮：接在太阳之后，从左侧地平线沿同一方向（顺时针）升到右上方
  const mk = Math.max(0, Math.min(1, (t - 0.32) / 0.68));
  const mEsc = easeInOut(mk);
  const mA = -0.98 * Math.PI + 0.60 * Math.PI * mEsc;
  const mOrbit = s * 0.46;
  const moonX = cx + mOrbit * Math.cos(mA);
  const moonY = horizon + mOrbit * Math.sin(mA);
  const moonR = s * 0.105;
  const moonOn = Math.min(1, mk * 1.8);

  // 日月都只画在地平线以上：掉下去的下半截必须被地面挡住
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, horizon);
  ctx.clip();

  if (sunAlive > 0.01) {
    glow(sunX, sunY, s * 1.02, p.a, 0.26 * sunAlive);
    const sunG = ctx.createRadialGradient(sunX, sunY - s * 0.04, s * 0.01, sunX, sunY, sunR);
    sunG.addColorStop(0, '#fff5e6');
    sunG.addColorStop(0.55, '#ffc48d');
    sunG.addColorStop(1, rgba(p.a, 0.9));
    ctx.fillStyle = sunG;
    ctx.beginPath(); ctx.arc(sunX, sunY, sunR, 0, Math.PI * 2); ctx.fill();
  }

  if (moonOn > 0.01) {
    // 月亮用固定冷色，不跟随暖色晚霞调色板，避免读成第二个太阳
    const MOON = '#d7e2ff';
    glow(moonX, moonY, s * 0.52, MOON, 0.13 * moonOn);
    const mg = ctx.createRadialGradient(
      moonX - moonR * 0.3, moonY - moonR * 0.3, s * 0.004,
      moonX, moonY, moonR
    );
    mg.addColorStop(0, '#fbfdff');
    mg.addColorStop(0.62, '#e2e9fb');
    mg.addColorStop(1, rgba(MOON, 0.88));
    ctx.fillStyle = mg;
    ctx.beginPath(); ctx.arc(moonX, moonY, moonR, 0, Math.PI * 2); ctx.fill();
    ring(moonX, moonY, moonR * 1.5, MOON, 0.16 * moonOn, 1.3);
  }
  ctx.restore();

  // 落日余晖：贴地散开的一层暖晕，太阳沉下后仍留一点温度
  if (k > 0.10) {
    const warm = Math.min(1, (k - 0.10) * 2.2) * (1 - 0.72 * k);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, horizon, W, H - horizon);
    ctx.clip();
    glow(cx, horizon, s * 0.98, p.a, 0.17 * warm);
    ctx.restore();
  }

  // 星光：天越黑越密
  for (let i = 0; i < 52; i++) {
    const sx = cx + (rnd(i, 21) - 0.5) * s * 3.0;
    const sy = horizon - s * 0.45 - rnd(i, 22) * s * 1.05;
    const tw = 0.35 + 0.45 * Math.abs(Math.sin(t * 3 + i));
    circle(sx, sy, 0.6 + rnd(i, 23) * 1.3, p.c, (0.12 + 0.40 * rnd(i, 24)) * tw * k);
  }

  // 城市剪影：先落一层近乎不透明的深色楼体，日月经过时会被真正挡住，
  // 再叠一层主题色薄纱保留“剪影”的空气感——单层半透明会让太阳透过楼身发亮，
  // 看起来像两个图层叠在一起。
  const bars = [];
  let x = cx - s * 1.35;
  let i = 0;
  while (x < cx + s * 1.35) {
    const bw = s * (0.10 + rnd(i, 25) * 0.13);
    const bh = s * (0.10 + rnd(i, 26) * 0.30);
    bars.push({ x, bw, bh, i, dist: Math.abs(x + bw / 2 - cx) / (s * 1.35) });
    x += bw; i++;
  }
  const barW = s * 0.012;
  for (const b of bars) {
    ctx.fillStyle = 'rgba(15,10,22,.94)';
    ctx.fillRect(b.x, horizon - b.bh, b.bw - barW, b.bh);
  }
  for (const b of bars) {
    ctx.fillStyle = rgba(p.b, 0.12 + 0.28 * Math.pow(Math.max(0, 1 - b.dist), 1.25));
    ctx.fillRect(b.x, horizon - b.bh, b.bw - barW, b.bh);
  }
  for (const b of bars) {
    for (let w = 0; w < 3; w++) {
      if (rnd(b.i * 7 + w, 27) > 0.55) {
        ctx.fillStyle = rgba(p.c, (0.18 + 0.16 * k) * (1 - b.dist * 0.5));
        ctx.fillRect(b.x + b.bw * 0.22, horizon - b.bh + s * 0.05 + w * s * 0.055, s * 0.016, s * 0.016);
      }
    }
  }

  // 地平线光带与流动光点
  const half = W * 0.62;
  const g = ctx.createLinearGradient(cx - half, 0, cx + half, 0);
  g.addColorStop(0, rgba(p.a, 0));
  g.addColorStop(0.5, rgba(p.c, 0.18));
  g.addColorStop(1, rgba(p.a, 0));
  ctx.fillStyle = g;
  ctx.fillRect(cx - half, horizon, half * 2, 1.4);
  for (let j = 0; j < 18; j++) {
    const u = (t * 0.55 + rnd(j, 28)) % 1;
    const gx = cx - s * 1.2 + u * s * 2.4;
    const fade = Math.sin(Math.PI * u);
    circle(gx, horizon + 1, 1 + rnd(j, 29) * 1.4, p.c, 0.30 * fade);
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
  // 文案里的“护 眼”留白交给 CSS letter-spacing，这里去掉手写空格避免双重间距
  $('#badge').textContent = (texts.badge || '健康提醒').replace(/\s+/g, '');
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
  ambient(p, u);
  (DRAW[key] || drawEye)(local, p);
  dust(p, u + idx * 0.31, 38, 61);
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
  const op = Number(p.opacity);
  document.documentElement.style.setProperty(
    '--fx-opacity',
    String(Number.isFinite(op) && op > 0 ? Math.min(1, Math.max(0.2, op)) : 1)
  );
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

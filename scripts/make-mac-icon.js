#!/usr/bin/env node
/**
 * 从 assets/icons/app.png(256x256) 生成 macOS 打包所需的 1024x1024 图标源。
 *
 * electron-builder 生成 .icns 要求源图至少 512x512，而仓库里只有 256。
 * 这里用 Lanczos3 重采样（而非最近邻）放大到 1024，边缘保持平滑，
 * 之后交给 app-builder 打包成 .icns。
 *
 * 用法：node scripts/make-mac-icon.js [--size 1024]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'assets', 'icons', 'app.png');
const OUT = path.join(ROOT, 'assets', 'icons', 'icon-1024.png');

/* ---------------- PNG 解码（仅支持 8bit RGBA / RGB 非隔行） ---------------- */

function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG 文件');
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8) throw new Error('只支持 8bit PNG，当前 ' + bitDepth);
      if (data[12] !== 0) throw new Error('不支持隔行 PNG');
      if (colorType !== 6 && colorType !== 2) throw new Error('只支持 RGB/RGBA PNG');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  const channels = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[x] = v & 0xff;
    }
    const rowStart = y * width * 4;
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      out[rowStart + x * 4] = line[s];
      out[rowStart + x * 4 + 1] = line[s + 1];
      out[rowStart + x * 4 + 2] = line[s + 2];
      out[rowStart + x * 4 + 3] = channels === 4 ? line[s + 3] : 255;
    }
    prev = line;
  }
  return { width, height, data: out };
}

/* ---------------- Lanczos3 重采样 ---------------- */

function lanczos3(t) {
  if (t === 0) return 1;
  if (t <= -3 || t >= 3) return 0;
  const p = Math.PI * t;
  return (3 * Math.sin(p) * Math.sin(p / 3)) / (p * p);
}

/* 源图是 256 的硬边缘图，直接放大台阶感明显。
   先做一次高斯平滑（预乘 alpha，避免出现黑边），再 Lanczos 放大。 */
function gaussianBlur(src, w, h, sigma) {
  if (sigma <= 0) return src;
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = [];
  let ksum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel.push(v);
    ksum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= ksum;

  const premul = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = src[i * 4 + 3] / 255;
    premul[i * 4] = src[i * 4] * a;
    premul[i * 4 + 1] = src[i * 4 + 1] * a;
    premul[i * 4 + 2] = src[i * 4 + 2] * a;
    premul[i * 4 + 3] = src[i * 4 + 3];
  }

  const pass = (input, out, horizontal) => {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let k = -radius; k <= radius; k++) {
          const sxx = horizontal ? Math.min(w - 1, Math.max(0, x + k)) : x;
          const syy = horizontal ? y : Math.min(h - 1, Math.max(0, y + k));
          const si = (syy * w + sxx) * 4;
          const weight = kernel[k + radius];
          r += input[si] * weight;
          g += input[si + 1] * weight;
          b += input[si + 2] * weight;
          a += input[si + 3] * weight;
        }
        const ti = (y * w + x) * 4;
        out[ti] = r;
        out[ti + 1] = g;
        out[ti + 2] = b;
        out[ti + 3] = a;
      }
    }
  };

  const tmp = new Float32Array(w * h * 4);
  const out = new Float32Array(w * h * 4);
  pass(premul, tmp, true);
  pass(tmp, out, false);

  const result = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const a = out[i * 4 + 3];
    const norm = a > 0.5 ? 255 / a : 0;
    result[i * 4] = Math.max(0, Math.min(255, Math.round(out[i * 4] * norm)));
    result[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(out[i * 4 + 1] * norm)));
    result[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(out[i * 4 + 2] * norm)));
    result[i * 4 + 3] = Math.max(0, Math.min(255, Math.round(a)));
  }
  return result;
}

function buildWeights(srcLen, dstLen) {
  const scale = dstLen / srcLen;
  const support = scale < 1 ? 3 / scale : 3;
  const weights = [];
  for (let i = 0; i < dstLen; i++) {
    const center = (i + 0.5) / scale - 0.5;
    const start = Math.max(0, Math.ceil(center - support));
    const end = Math.min(srcLen - 1, Math.floor(center + support));
    const taps = [];
    let sum = 0;
    for (let j = start; j <= end; j++) {
      const w = lanczos3((j - center) * (scale < 1 ? scale : 1));
      if (w === 0) continue;
      taps.push([j, w]);
      sum += w;
    }
    if (sum !== 0) for (const tap of taps) tap[1] /= sum;
    weights.push(taps);
  }
  return weights;
}

function resize(src, sw, sh, dw, dh) {
  const wx = buildWeights(sw, dw);
  const tmp = new Float32Array(dw * sh * 4);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < dw; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (const [sx, w] of wx[x]) {
        const si = (y * sw + sx) * 4;
        r += src[si] * w;
        g += src[si + 1] * w;
        b += src[si + 2] * w;
        a += src[si + 3] * w;
      }
      const ti = (y * dw + x) * 4;
      tmp[ti] = r;
      tmp[ti + 1] = g;
      tmp[ti + 2] = b;
      tmp[ti + 3] = a;
    }
  }
  const wy = buildWeights(sh, dh);
  const out = Buffer.alloc(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (const [sy, w] of wy[y]) {
        const si = (sy * dw + x) * 4;
        r += tmp[si] * w;
        g += tmp[si + 1] * w;
        b += tmp[si + 2] * w;
        a += tmp[si + 3] * w;
      }
      const ti = (y * dw + x) * 4;
      out[ti] = Math.max(0, Math.min(255, Math.round(r)));
      out[ti + 1] = Math.max(0, Math.min(255, Math.round(g)));
      out[ti + 2] = Math.max(0, Math.min(255, Math.round(b)));
      out[ti + 3] = Math.max(0, Math.min(255, Math.round(a)));
    }
  }
  return out;
}

/* ---------------- PNG 编码 ---------------- */

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }

  const chunks = [];
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crcTable = chunk.table || (chunk.table = buildCrcTable());
    let crc = 0xffffffff;
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    chunks.push(len, body, crcBuf);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  chunks.push(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  chunk('IHDR', ihdr);
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 }));
  chunk('IEND', Buffer.alloc(0));
  return Buffer.concat(chunks);
}

let crcTableCache = null;
function buildCrcTable() {
  if (crcTableCache) return crcTableCache;
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  crcTableCache = table;
  return table;
}

/* ---------------- 主流程 ---------------- */

function main() {
  const argv = process.argv.slice(2);
  const sizeIdx = argv.indexOf('--size');
  const size = sizeIdx >= 0 ? Number(argv[sizeIdx + 1]) : 1024;

  const src = decodePng(fs.readFileSync(SRC));
  console.log(`源图 ${src.width}x${src.height} → 目标 ${size}x${size}`);
  const smooth = gaussianBlur(src.data, src.width, src.height, 0.55);
  const data = src.width === size ? smooth : resize(smooth, src.width, src.height, size, size);
  const png = encodePng(size, size, data);
  fs.writeFileSync(OUT, png);
  console.log(`已写出 ${path.relative(ROOT, OUT)} (${png.length} 字节)`);
}

main();

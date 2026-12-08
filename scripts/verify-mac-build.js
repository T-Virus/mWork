#!/usr/bin/env node
/**
 * macOS 产物校验：直接解析 zip 中央目录，检查
 *  1. 中文文件名是否以 UTF-8 存储并置了 EFS(bit 11) 标记
 *  2. 可执行文件是否带 Unix 可执行位（Mac 上缺 x 位会直接「无法打开」）
 *  3. .app 结构、Info.plist、icon.icns、app.asar 是否齐全
 *  4. 是否混入 Windows 平台残留
 *
 * 用法：node scripts/verify-mac-build.js [dist-mac]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, process.argv[2] || 'dist-mac');

function readCentralDirectory(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 22 - 65535; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('找不到 zip 中央目录（EOCD）');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('中央目录条目损坏 @' + p);
    const madeBy = buf.readUInt16LE(p + 4);
    const flags = buf.readUInt16LE(p + 8);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const externalAttr = buf.readUInt32LE(p + 38);
    const rawName = buf.subarray(p + 46, p + 46 + nameLen);
    entries.push({
      name: rawName.toString('utf8'),
      rawName,
      utf8Flag: (flags & 0x0800) !== 0,
      madeByUnix: madeBy >> 8 === 3,
      mode: (externalAttr >>> 16) & 0xffff,
      isDir: rawName[rawName.length - 1] === 0x2f,
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

const problems = [];
const notes = [];
const check = (ok, msg) => {
  if (ok) notes.push('  ✓ ' + msg);
  else problems.push('  ✗ ' + msg);
};

const zips = fs.readdirSync(DIST).filter((f) => /\.zip$/.test(f) && !/blockmap/.test(f));
if (zips.length === 0) {
  console.error('[x] ' + DIST + ' 下没有 zip 产物，请先执行 bash docker/macos/build-mac.sh');
  process.exit(1);
}

for (const zip of zips) {
  console.log('\n=== ' + zip + ' ===');
  const entries = readCentralDirectory(path.join(DIST, zip));
  const appDirs = entries.filter((e) => e.isDir && /^[^/]+\.app\/$/.test(e.name));
  const appName = appDirs.length ? appDirs[0].name.replace(/\/$/, '') : null;
  check(appDirs.length === 1, 'zip 根目录只有一个 .app（实际 ' + appDirs.length + ' 个）');
  if (appName) console.log('  .app 名称：' + appName);

  const binName = entries.find((e) => /^[^/]+\.app\/Contents\/MacOS\/[^/]+$/.test(e.name));
  check(!!binName, '存在 Contents/MacOS 主程序');
  if (binName) {
    check((binName.mode & 0o111) !== 0, '主程序带可执行位（mode=' + (binName.mode & 0o777).toString(8) + '）');
    check(binName.utf8Flag, '中文路径以 UTF-8 + EFS 标记存储');
  }

  const helperBins = entries.filter((e) => /Helper[^/]*\.app\/Contents\/MacOS\/[^/]+$/.test(e.name));
  const helperNoExec = helperBins.filter((e) => (e.mode & 0o111) === 0);
  check(helperBins.length >= 4 && helperNoExec.length === 0, helperBins.length + ' 个 Helper 可执行文件权限正确');

  const fwBin = entries.find((e) => /Electron Framework\.framework\/Versions\/A\/Electron Framework$/.test(e.name));
  check(!!fwBin && (fwBin.mode & 0o111) !== 0, 'Electron Framework 二进制可执行');

  const has = (re) => entries.some((e) => re.test(e.name));
  check(has(/Contents\/Info\.plist$/), '存在 Info.plist');
  check(has(/Contents\/Resources\/app\.asar$/), '存在 app.asar');
  check(has(/Contents\/Resources\/icon\.icns$/), '存在 icon.icns');
  check(has(/Contents\/Resources\/app\.asar\.unpacked\//) === false, '没有多余的 asar.unpacked 目录');

  const badNames = entries.filter((e) => /\\/.test(e.name) || /^[A-Za-z]:\//.test(e.name));
  check(badNames.length === 0, '没有 Windows 风格路径');

  const nonUtf8 = entries.filter((e) => !e.utf8Flag && /[^\x00-\x7f]/.test(e.name));
  check(nonUtf8.length === 0, '非 ASCII 条目全部带 UTF-8 标记');

  notes.forEach((n) => console.log(n.replace(/^\s+/, '  ')));
  notes.length = 0;
}

console.log('\n' + (problems.length === 0 ? '[✓] 全部检查通过' : '[x] 存在问题：'));
problems.forEach((p) => console.log(p));
process.exit(problems.length === 0 ? 0 : 1);

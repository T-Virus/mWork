'use strict';

const { execFile } = require('child_process');
const { screen } = require('electron');

let cached = { at: 0, value: false };

/**
 * 判定一个窗口矩形是否为「真全屏」。
 *
 * Windows 上的关键坑：最大化窗口的 GetWindowRect 会比显示器 bounds 外扩约 8px
 * （1920x1080 屏幕上典型为 -8,-8,1928,1088），宽高反而「大于」屏幕。
 * 旧判据 `w >= bounds.width - 2 && h >= bounds.height - 2` 因此会把**所有最大化
 * 窗口误判成全屏**，进而把每一次倒计时归零的提醒都静默抑制掉（表现为
 * 「倒计时结束没有触发全屏动画」）。真全屏窗口四边恰好贴合显示器 bounds，
 * 故改为四边逐一比对，最大化窗口因外扩而不命中。
 *
 * 抽成纯函数便于回归测试，不依赖 Electron。
 */
function isFullscreenRect(rect, displays) {
  const { l, t, r, b } = rect || {};
  if (![l, t, r, b].every(Number.isFinite)) return false;
  const near = (a, c) => Math.abs(a - c) <= 2;
  return (displays || []).some(d => {
    const db = d.bounds;
    if (!db) return false;
    return near(l, db.x) && near(t, db.y) &&
      near(r, db.x + db.width) && near(b, db.y + db.height);
  });
}

/**
 * 检测前台窗口是否全屏（视频/演示/游戏）。
 * 通过 PowerShell 调用 user32.dll 读取前台窗口矩形，仅取几何信息，
 * 不读取窗口标题、内容或按键。失败时返回 false，不影响主流程。
 * 结果缓存 5 秒，避免频繁启动 PowerShell。
 *
 * 仅 Windows 实现：macOS 上读取其它应用窗口需要屏幕录制授权，
 * 这里直接返回 false（即不做全屏抑制），避免每次空跑一个必然失败的子进程。
 */
const IS_WINDOWS = process.platform === 'win32';

function isForegroundFullscreen(callback) {
  if (!IS_WINDOWS) return callback(false);

  const now = Date.now();
  if (now - cached.at < 5000) return callback(cached.value);

  const displays = screen.getAllDisplays();
  const ps = [
    'Add-Type @\'',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class WinGeo {',
    '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);',
    '}',
    '\'@',
    '$r = New-Object WinGeo+RECT',
    '$h = [WinGeo]::GetForegroundWindow()',
    'if ([WinGeo]::GetWindowRect($h, [ref]$r)) { Write-Output ("{0},{1},{2},{3}" -f $r.Left,$r.Top,$r.Right,$r.Bottom) }'
  ].join('\n');

  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { timeout: 3000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) {
        cached = { at: now, value: false };
        return callback(false);
      }
      const parts = stdout.trim().split(',');
      if (parts.length !== 4) {
        cached = { at: now, value: false };
        return callback(false);
      }
      const [l, t, r, b] = parts.map(Number);
      // 四边贴合某块显示器 bounds 才是真全屏；最大化窗口外扩 8px 不算
      const full = isFullscreenRect({ l, t, r, b }, displays);
      cached = { at: now, value: !!full };
      callback(!!full);
    });
}

module.exports = { isForegroundFullscreen, isFullscreenRect };

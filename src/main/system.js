'use strict';

const { execFile } = require('child_process');
const { screen } = require('electron');

let cached = { at: 0, value: false };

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
  const primary = screen.getPrimaryDisplay().workArea;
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
      const w = r - l;
      const h = b - t;
      // 覆盖任一显示器且宽高接近该显示器 => 视为全屏
      const full = displays.some(d => {
        const db = d.bounds;
        return w >= db.width - 2 && h >= db.height - 2;
      }) || (w >= primary.width - 2 && h >= primary.height - 2);
      cached = { at: now, value: !!full };
      callback(!!full);
    });
}

module.exports = { isForegroundFullscreen };

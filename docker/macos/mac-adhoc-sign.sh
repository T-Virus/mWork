#!/usr/bin/env bash
# 在 macOS 上给未签名 / Docker 构建出的 .app 做「一次性临时签名」。
#
# 为什么需要：Apple Silicon（M 系列）只接受带有效签名的 arm64 程序，
# 完全未签名的 .app 会被系统直接杀掉（提示「已损坏，无法打开」）。
# 这个脚本用 ad-hoc 签名（-）补救，仅适合内部使用，不能分发到 App Store。
#
# 用法：
#   bash docker/macos/mac-adhoc-sign.sh "/Applications/打工人健康提醒助手.app"
#   bash docker/macos/mac-adhoc-sign.sh            # 自动在 dist-mac 里找 .app
set -euo pipefail

APP="${1:-}"

if [ -z "$APP" ]; then
  APP="$(find "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/dist-mac" -maxdepth 3 -name '*.app' -print -quit 2>/dev/null || true)"
fi

if [ -z "$APP" ] || [ ! -d "$APP" ]; then
  echo "[x] 找不到 .app，请把路径作为第一个参数传入" >&2
  exit 1
fi

echo "[*] 目标：$APP"

# 1) 去掉下载/拷贝带来的隔离属性，否则 Gatekeeper 会拦
echo "[*] 清除 com.apple.quarantine"
xattr -cr "$APP"

# 2) 先签内嵌的 Helper 与 Framework，再签外层（顺序不能反）
echo "[*] ad-hoc 签名内嵌组件"
find "$APP/Contents/Frameworks" -maxdepth 3 \( -name "*.app" -o -name "*.framework" -o -name "*.dylib" \) -print0 |
  while IFS= read -r -d '' item; do
    codesign --force --sign - --timestamp=none "$item" >/dev/null 2>&1 || true
  done

echo "[*] ad-hoc 签名主程序"
codesign --force --deep --sign - "$APP"

# 3) 校验
echo "[*] 校验签名"
codesign --verify --deep --strict --verbose=2 "$APP" 2>&1 | tail -5
echo
codesign -dv "$APP" 2>&1 | sed -n '1,6p'

echo
echo "[✓] 完成。若双击仍提示「无法验证开发者」，右键 → 打开，或在终端执行："
echo "    sudo xattr -dr com.apple.quarantine \"$APP\""

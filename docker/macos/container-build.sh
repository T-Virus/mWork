#!/usr/bin/env bash
# 容器内执行：准备图标 → 调用 electron-builder 生成 macOS 未签名 .app 与 .zip
set -euo pipefail

cd /project
ARCHS="${1:-${ARCHS:-x64,arm64}}"
OUT_DIR="${OUT_DIR:-dist-mac}"

APP_BUILDER="./node_modules/app-builder-bin/linux/x64/app-builder"

# 1) 图标：electron-builder 需要 >=512 的源图，仓库内 app.png 只有 256
if [ ! -f assets/icons/app.icns ]; then
  echo "[*] 生成 macOS 图标 assets/icons/app.icns"
  node scripts/make-mac-icon.js
  TMP_SRC="$(mktemp -d)"
  cp assets/icons/icon-1024.png "$TMP_SRC/icon.png"
  "$APP_BUILDER" icon --root "$TMP_SRC" -f icns --out "$TMP_SRC/out" >/dev/null
  cp "$TMP_SRC/out/icon.icns" assets/icons/app.icns
  rm -rf "$TMP_SRC"
else
  echo "[*] 复用已有图标 assets/icons/app.icns"
fi

# 2) 架构参数
ARCH_FLAGS=()
IFS=',' read -ra LIST <<< "$ARCHS"
for arch in "${LIST[@]}"; do
  arch="$(echo "$arch" | tr -d '[:space:]')"
  [ -z "$arch" ] && continue
  case "$arch" in
    x64) ARCH_FLAGS+=("--x64") ;;
    arm64) ARCH_FLAGS+=("--arm64") ;;
    *) echo "[x] 不支持的架构：$arch" >&2; exit 1 ;;
  esac
done
[ ${#ARCH_FLAGS[@]} -eq 0 ] && ARCH_FLAGS=(--x64 --arm64)

# 3) 交叉打包（未签名；dmg/签名只能在 macOS 上做）
echo "[*] electron-builder --mac zip ${ARCH_FLAGS[*]}"
node node_modules/electron-builder/cli.js \
  --mac zip \
  "${ARCH_FLAGS[@]}" \
  --publish never \
  --config.directories.output="$OUT_DIR" \
  --config.npmRebuild=false

echo "[*] 产物："
ls -la "$OUT_DIR"

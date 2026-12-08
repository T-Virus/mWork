#!/usr/bin/env bash
# 在 Windows / Linux 的 Docker 容器内交叉构建 macOS 客户端。
# 用法：
#   bash docker/macos/build-mac.sh                 # 默认构建 x64 + arm64
#   ARCHS=arm64 bash docker/macos/build-mac.sh     # 只构建 Apple Silicon
#   REBUILD=1 bash docker/macos/build-mac.sh       # 强制重建镜像
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

IMAGE_NAME="${IMAGE_NAME:-desk-health-mac-builder:latest}"
# 国内直连 Docker Hub 不通时用镜像源；能连 Hub 的话设 REGISTRY= 即可
REGISTRY="${REGISTRY:-docker.m.daocloud.io/library/}"
NODE_IMAGE="${NODE_IMAGE:-${REGISTRY}node:20-bookworm-slim}"
CA_IMAGE="${CA_IMAGE:-${REGISTRY}python:3.12-slim}"
ARCHS="${ARCHS:-x64,arm64}"
CACHE_VOLUME="${CACHE_VOLUME:-desk-health-mac-cache}"
# 产物目录可换：旧目录被资源管理器/杀软句柄占住时换个新目录继续构建
OUT_DIR="${OUT_DIR:-dist-mac}"

# Git Bash 会把 /project 这类容器内路径改写成 Windows 路径，这里必须关掉
export MSYS_NO_PATHCONV=1
export MSYS2_ARG_CONV_EXCL="*"

to_host_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    printf '%s' "$1"
  fi
}

HOST_ROOT="$(to_host_path "$PROJECT_ROOT")"

if ! docker info >/dev/null 2>&1; then
  echo "[x] Docker 未运行，请先启动 Docker Desktop" >&2
  exit 1
fi

if [ "${REBUILD:-0}" = "1" ] || ! docker image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
  echo "[*] 构建构建镜像 $IMAGE_NAME（基础镜像 $NODE_IMAGE）"
  docker build \
    --build-arg "BASE_IMAGE=$NODE_IMAGE" \
    --build-arg "CA_IMAGE=$CA_IMAGE" \
    -f "$SCRIPT_DIR/Dockerfile" \
    -t "$IMAGE_NAME" \
    "$SCRIPT_DIR"
else
  echo "[*] 复用已有镜像 $IMAGE_NAME（需要重建请设 REBUILD=1）"
fi

echo "[*] 开始打包 macOS 版本，架构：$ARCHS"
docker run --rm -t \
  -v "$HOST_ROOT:/project" \
  -v "$CACHE_VOLUME:/root/.cache" \
  -w /project \
  -e "ARCHS=$ARCHS" \
  -e "OUT_DIR=$OUT_DIR" \
  "$IMAGE_NAME" \
  bash docker/macos/container-build.sh "$ARCHS"

echo
echo "[✓] 完成，产物目录：$PROJECT_ROOT/$OUT_DIR"
ls -la "$PROJECT_ROOT/$OUT_DIR" 2>/dev/null || true

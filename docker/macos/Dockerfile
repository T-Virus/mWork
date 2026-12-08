# 在 Windows / Linux 上用 Docker 交叉构建 macOS 版 Electron 应用
#
# 关键点：
# 1) 不执行 apt-get：部分网络环境下 deb.debian.org 不可达，镜像只用官方 slim 层
# 2) node:*-slim 不自带 CA 证书，而 electron-builder 的下载器是 Go 写的（读系统证书池），
#    所以从另一个自带证书的镜像里把 ca-certificates.crt 拷进来
# 3) 构建产物为未签名 .app + .zip；dmg 与代码签名必须在 macOS 上完成
ARG BASE_IMAGE=node:20-bookworm-slim
ARG CA_IMAGE=python:3.12-slim

FROM ${CA_IMAGE} AS ca

FROM ${BASE_IMAGE}

COPY --from=ca /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

# Electron 与 electron-builder 二进制的下载源（国内直连 GitHub 不通时必需）
ENV ELECTRON_MIRROR=https://registry.npmmirror.com/-/binary/electron/ \
    ELECTRON_BUILDER_BINARIES_MIRROR=https://registry.npmmirror.com/-/binary/electron-builder-binaries/ \
    CSC_IDENTITY_AUTO_DISCOVERY=false \
    ELECTRON_CACHE=/root/.cache/electron \
    ELECTRON_BUILDER_CACHE=/root/.cache/electron-builder

WORKDIR /project

CMD ["bash", "docker/macos/container-build.sh"]

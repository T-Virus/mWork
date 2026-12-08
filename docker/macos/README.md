# macOS 客户端打包（Docker 交叉构建）

在没有 Mac 机器的情况下，用本机 Docker 产出 macOS 版客户端。

## 能做什么 / 不能做什么

| 产物          | Docker（Linux 容器） | 说明                               |
| ----------- | ---------------- | -------------------------------- |
| `.app` 应用包  | ✅                | 结构、权限、图标与真机一致                    |
| `.zip` 分发包  | ✅                | 双击解压即得 `.app`                    |
| `.dmg` 安装镜像 | ❌                | 依赖 macOS 的 `hdiutil`，只能在 Mac 上生成 |
| 代码签名 / 公证   | ❌                | 依赖 Apple `codesign` 与公证服务        |

结论：**Docker 负责产出可用的未签名 `.app`/`.zip`**；要分发给外部用户，仍需一台 Mac  
做签名与公证（或直接 `npm run dist:mac` 出 `.dmg`）。

## 前置条件

- Docker Desktop 已启动（Windows / Linux 均可）
- 能访问 npm 镜像源（默认 `registry.npmmirror.com`，容器内直连 GitHub 是不通的）
- 首次构建会下载约 100 MB 的 Electron darwin 包，之后命中缓存

## 用法

```bash
# 双架构（x64 + arm64），产物在 dist-mac/
npm run dist:mac:docker

# 只构建 Apple Silicon
ARCHS=arm64 npm run dist:mac:docker

# 只构建 Intel
ARCHS=x64 npm run dist:mac:docker

# 强制重建构建镜像 / 换基础镜像源（能直连 Docker Hub 时 REGISTRY= 置空）
REBUILD=1 npm run dist:mac:docker
REGISTRY= NODE_IMAGE=node:20-bookworm-slim CA_IMAGE=python:3.12-slim npm run dist:mac:docker
```

产物校验（检查中文名 UTF-8 标记、可执行位、结构完整性）：

```bash
npm run verify:mac                      # 默认校验 dist-mac/
node scripts/verify-mac-build.js dist-mac-1.1.0
```

输出目录被占用时（例如上次产物仍被资源管理器/杀软句柄占着），可以换一个目录再构建：

```bash
OUT_DIR=dist-mac-1.1.0 bash docker/macos/build-mac.sh
```

## 产物

```
dist-mac/
├── 打工人健康提醒助手-1.1.0-x64.zip        # Intel Mac
├── 打工人健康提醒助手-1.1.0-arm64.zip      # Apple Silicon（M 系列）
├── latest-mac.yml                          # 自动更新元数据
├── mac/打工人健康提醒助手.app               # 可直接拖入「应用程序」
└── mac-arm64/打工人健康提醒助手.app
```

## 在 Mac 上首次运行

Apple Silicon 只接受带签名的 arm64 程序，未签名的包会被系统直接杀掉，  
提示「已损坏，无法打开」。解压后执行一次 ad-hoc 签名即可：

```bash
bash docker/macos/mac-adhoc-sign.sh "/Applications/打工人健康提醒助手.app"
```

脚本做了三件事：清 `com.apple.quarantine`、给内嵌 Helper/Framework 与主程序做  
ad-hoc 签名、校验签名结果。这是内部使用方案，正式分发请用开发者证书签名 + 公证。

## 正式发布（需 Mac）

```bash
# 在 macOS 上，配置好 Developer ID 证书与 notarytool 凭据后
npm run dist:mac     # 产出 dmg + zip（会自动签名/公证）
```

## 实现要点与坑

1. **CA 证书**：`node:*-slim` 镜像不带 `/etc/ssl/certs`，而 electron-builder 的下载器是 Go  
   写的、只认系统证书池，会报 `x509: certificate signed by unknown authority`。  
   `Dockerfile` 用多阶段构建从 `python:3.12-slim` 拷入 `ca-certificates.crt` 解决。
2. **不使用 apt-get**：部分网络下 `deb.debian.org` 不可达，镜像里不装任何系统包；  
   压缩由 `7zip-bin`、组装由 `app-builder-bin` 自带的 Linux 版二进制完成。
3. **下载源**：`ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` 指向 npm 镜像。
4. **中文产物名**：zip 条目以 UTF-8 写入并置 EFS 标志位，Mac 解压显示正常  
   （`7za l` 在 C locale 下会显示成 `?`，属显示问题，`npm run verify:mac` 会按字节校验）。
5. **可执行位**：`.app/Contents/MacOS/*` 必须 755，否则 Mac 上「无法打开」；  
   校验脚本会读 zip 中央目录里的 Unix mode 确认。
6. **不签名**：容器内设置 `CSC_IDENTITY_AUTO_DISCOVERY=false`，electron-builder 会跳过签名  
   并打印 `skipped macOS application code signing`，属预期。

## 排错

| 现象                                                                  | 原因 / 处理                                                              |
| ------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `failed to resolve reference ... dial tcp ... registry-1.docker.io` | Docker Hub 不通，用默认的 `docker.m.daocloud.io` 镜像源，或设 `REGISTRY=<你的镜像源>/` |
| `dial tcp 127.0.0.1:443` / GitHub 连接被拒                              | 容器内访问不了 GitHub，确认 `ELECTRON_MIRROR` 生效                               |
| `x509: certificate signed by unknown authority`                     | 基础镜像缺少 CA 证书，用 `REBUILD=1` 重建镜像                                      |
| `打开时提示无法验证开发者`                                                      | 右键 → 打开；或 `xattr -dr com.apple.quarantine <app>`                     |
| `已损坏，无法打开`（M 系列）                                                    | 未签名，执行 `mac-adhoc-sign.sh`                                           |
| `dmg` 目标报错                                                          | Docker/Linux 无法生成 dmg，改用 `zip` 或在 Mac 上构建                            |


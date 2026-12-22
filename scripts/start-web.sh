#!/usr/bin/env bash
#
# 起一个 DSH web 实例（profile=web），并打印浏览器可用的登录链接。
#
# 为什么需要这个脚本：DSH 桌面 App 的 Web GUI 在 Desktop 窗口里被官方隐藏了
# 「设置 → 远程连接」，浏览器拿不到进程 token；而 `dsh --profile web` 启动时
# 会打印带 token 的根 URL，打开即登录。
#
# 用法：
#   bash scripts/start-web.sh              # 默认 57500
#   bash scripts/start-web.sh 58000        # 指定端口
#   DSH_WEB_OPEN=1 bash scripts/start-web.sh   # 顺便打开默认浏览器
#
# 环境变量：
#   DSH_APP            桌面端安装路径（默认 /Applications/DeepSeek Harness.app）
#   DSH_WEB_PORT       默认端口（默认 57500）
#   DSH_WEB_OPEN       设为 1 时自动打开浏览器
#   DSH_MIRROR_PORT    插件桥在 web profile 里的端口（默认 7809，避开桌面 App 的 7799）
#   DSH_PROFILE_DIR    web profile 目录（默认 ~/.dsh/profiles/web）

set -euo pipefail

PORT="${1:-${DSH_WEB_PORT:-57500}}"
APP="${DSH_APP:-/Applications/DeepSeek Harness.app}"
ELECTRON="$APP/Contents/MacOS/DeepSeek Harness"
CLI="$APP/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"
PROFILE_DIR="${DSH_PROFILE_DIR:-$HOME/.dsh/profiles/web}"
BRIDGE_PORT="${DSH_MIRROR_PORT:-7809}"
PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ ! -x "$ELECTRON" ]]; then
  echo "找不到 DSH 桌面端：$ELECTRON" >&2
  echo "用 DSH_APP=\"/path/to/DeepSeek Harness.app\" 指定安装位置。" >&2
  exit 1
fi

# asar 归档里的路径对普通 shell 不可见，只有 Electron 自己能 stat，所以用后者复核。
if [[ ! -f "$CLI" ]] && ! ELECTRON_RUN_AS_NODE=1 "$ELECTRON" -e 'require("node:fs").accessSync(process.argv[1])' "$CLI" >/dev/null 2>&1; then
  echo "找不到 DSH CLI：$CLI" >&2
  echo "确认 DSH 版本与安装路径，或用 DSH_APP 指定。" >&2
  exit 1
fi

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "端口 $PORT 已被占用，换一个：bash scripts/start-web.sh 58000" >&2
  exit 1
fi

# 1) 让 web profile 能解析到本插件，否则浏览器里没有「手机镜像」入口。
mkdir -p "$PROFILE_DIR/node_modules"
LINK="$PROFILE_DIR/node_modules/dsh-mobile-mirror"
if [[ ! -e "$LINK" ]]; then
  ln -sfn "$PLUGIN_DIR" "$LINK"
  echo "已把本插件链接进 web profile：$LINK"
fi

# 2) 确认 profile 的 patch 层里有插件条目（幂等，已有就跳过）。
PATCH="$PROFILE_DIR/cordis.patch.yml"
if [[ -f "$PATCH" ]]; then
  if ! grep -q "dsh-mobile-mirror" "$PATCH"; then
    cat >> "$PATCH" <<YAML
- insert:
    - id: phone-mirror
      name: "dsh-mobile-mirror"
      config:
        adbPath: ''
        port: $BRIDGE_PORT
        frameIntervalMs: 200
        defaultSerial: ''
      disabled: false
YAML
    echo "已在 web profile 的 cordis.patch.yml 里加入手机镜像条目（桥接端口 ${BRIDGE_PORT}）。"
  fi
else
  echo "提示：$PATCH 不存在，插件不会加载。先启动一次 dsh web 让它生成 profile 配置。" >&2
fi

# bash 3.2（macOS 自带）在 set -u 下展开空数组会报错，这里用字符串占位。
NO_OPEN=--no-open
if [[ "${DSH_WEB_OPEN:-0}" == "1" ]]; then
  NO_OPEN=""
fi

echo "启动 DSH web 实例（profile=web，端口 ${PORT}）……"
echo "看到 dsh web: 那一行后，把链接复制到浏览器打开即可登录。"
echo

# shellcheck disable=SC2086  # NO_OPEN 为空时不应传这个参数
exec env ELECTRON_RUN_AS_NODE=1 "$ELECTRON" "$CLI" --profile web --port "$PORT" $NO_OPEN

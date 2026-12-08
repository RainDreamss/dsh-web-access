#!/bin/sh
# dsh-web-attach.sh — 让 DSH Go「托管启动」复用 systemd 里的 dsh web
#
# 数据来源（按优先级）：
#   1. $DSH_HOME/dsh-web-access/token.env —— dsh-web-access 插件写出的当前实例
#      PID / 端口 / token（0600，原子替换）
#   2. $DSH_HOME/dsh-web-access/web.out  —— systemd 捕获的启动横幅（回退）
#
# 生命周期（解决多客户端与残留进程）：
#   * 不设全局锁、不杀别的会话：每台手机各自一个实例，各自持有自己的 SSH 通道。
#   * SSH 会话结束 -> 被 init 收养 -> /proc/$$/stat 的 PPID 变化 -> 退出。
#   * dsh-web.service 的 MainPID 变化 -> token 已变 -> 退出，让 DSH Go 下次
#     重连时重跑本脚本、重新读取当前 token。
#
# 用法：把绝对路径填进 DSH Go 主机编辑页的「启动命令」。

set -eu

UNIT="${DSH_WEB_UNIT:-dsh-web.service}"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
STATE_DIR="$DSH_HOME_DIR/dsh-web-access"
STATE_FILE="$STATE_DIR/token.env"
LOG_FILE="$STATE_DIR/web.out"

# SSH 非登录 shell 里常常没有 XDG_RUNTIME_DIR
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

if ! systemctl --user start "$UNIT" 2>/dev/null; then
  echo "dsh-web-attach: cannot start $UNIT (check XDG_RUNTIME_DIR / linger)" >&2
  exit 1
fi

pid=$(systemctl --user show -p MainPID --value "$UNIT")
[ -n "$pid" ] && [ "$pid" != "0" ] || { echo "dsh-web-attach: $UNIT has no main process" >&2; exit 1; }

line=""
i=0
while [ "$i" -lt 120 ]; do
  if [ -r "$STATE_FILE" ]; then
    # shellcheck disable=SC1090
    . "$STATE_FILE"
    if [ "${DSH_WEB_PID:-}" = "$pid" ] && [ -n "${DSH_WEB_TOKEN:-}" ]; then
      # 首选宿主自己给的 URL（回环或 LAN 绑定都原样使用）；
      # 只有它缺失或不可用时，才用 PORT+TOKEN 拼一个回环兜底。
      case "${DSH_WEB_URL:-}" in
        http://* | https://*) line="dsh web: $DSH_WEB_URL" ;;
      esac
      if [ -z "$line" ] && [ -n "${DSH_WEB_PORT:-}" ]; then
        line="dsh web: http://127.0.0.1:${DSH_WEB_PORT}/?token=${DSH_WEB_TOKEN}"
      fi
      [ -n "$line" ] && break
    fi
  fi
  # 回退：插件不可用时读 systemd 的启动横幅
  if [ -r "$LOG_FILE" ]; then
    candidate=$(grep -E '^dsh web: https?://' "$LOG_FILE" 2>/dev/null | tail -n 1 || true)
    [ -n "$candidate" ] && line="$candidate" && break
  fi
  sleep 0.5
  i=$((i + 1))
done

if [ -z "$line" ]; then
  echo "dsh-web-attach: no token from $STATE_FILE or $LOG_FILE within 60s" >&2
  exit 1
fi

# DSH Go 从这里解析端口与 token；格式必须与 dsh 自己打印的完全一致
printf '%s\n' "$line"

ppid0=$(awk '{print $4}' /proc/$$/stat)

while :; do
  [ "$(awk '{print $4}' /proc/$$/stat)" = "$ppid0" ] || exit 0
  [ "$(systemctl --user show -p MainPID --value "$UNIT")" = "$pid" ] || exit 0
  sleep 5
done

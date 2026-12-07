#!/usr/bin/env bash
#
# 8BitGo 一键重部署（给 systemd timer 或人工调用）：
#   备份 → 拉取最新 → 安装依赖 → CI 卡点 → 构建 → 迁移 → 重启 → 健康检查 → 失败回滚
#
# 为什么是这个顺序（见下面的「顺序铁律」）：
#   - 备份必须在**任何改动之前**：仓库 / 迁移 / 构建哪一步炸了，手里有改动前的库快照可回。
#   - 重启的是 systemd 服务（8bitgo），不是整机 reboot；整机重启没必要，而且把 DB 连接池、
#     缓存、JIT 全部摔一遍，启动更慢。
#   - CI 卡点（lint + 类型检查）不过就不构建不重启，避免把明显坏的提交带上线。
#   - 健康检查失败自动回滚到上一个 git 提交并重新构建。⚠️ 数据库迁移**不会**自动回滚，
#     所以带「破坏性迁移」的提交请用维护窗口手动上，别指望这个脚本兜底。
#
# 定时（systemd timer）默认每天 04:15 跑一次 —— 不是 00:00。原因：
#   对中文用户为主的站点，00:00 北京时间是夜猫子活跃期，还和日期切换/缓存刷新叠在一起；
#   socket activation 会让重启期间的新请求排队，但已经接入的 WebSocket / SSE 会断开；低峰仍更适合发布和排查。
#   想改回 00:00：把 timer 里的 OnCalendar 改成 *-*-* 00:00:00 即可。
#
# 两个开关（环境变量，timer 里可设）：
#   PULL_LATEST=1  拉取最新并部署（默认）；=0 只做「重启 + 备份」，当纯安全网用
#   RUN_TESTS=1    部署前跑完整本地回归测试（真实数据库 / SMTP 测试仍由 npm test 跳过），默认关以免占用生产机资源
set -uo pipefail

# ───────────── 可调参数（环境变量覆盖）─────────────
REPO_DIR="${REPO_DIR:-/var/www/8bitgo}"
SERVER_DIR="${SERVER_DIR:-$REPO_DIR/server}"
UNIT="${UNIT:-8bitgo}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8788/api/health}"
PS2_CHECK_URL="${PS2_CHECK_URL:-http://127.0.0.1:8788/play/ps2/__deploy_check__}"
PLAY_JS_CHECK_URL="${PLAY_JS_CHECK_URL:-http://127.0.0.1:8788/play/Play.js}"
BACKUP_SCRIPT="${BACKUP_SCRIPT:-$REPO_DIR/deploy/backup/8bitgo-backup.sh}"
# 首份体量骤降时等待后再做一份独立的完整快照。不能无限重试：两份连续完整快照仍偏小，
# 才说明当前库确实已经变小；旧备份仍保留，后续上传和部署都会在日志留下明确警告。
BACKUP_SIZE_DROP_RETRY_DELAY="${BACKUP_SIZE_DROP_RETRY_DELAY:-30}"
LOG_DIR="${LOG_DIR:-/var/log}"
LOG="$LOG_DIR/8bitgo-redeploy.log"
# 游离 HEAD 时 `rev-parse --abbrev-ref` 返回字面量 "HEAD"，下一步会去 fetch / reset 一个叫 HEAD 的分支；
# 只认真正的分支名，取不到就退回 main。
BRANCH="${BRANCH:-$(git -C "$REPO_DIR" symbolic-ref --short -q HEAD 2>/dev/null || echo main)}"
PULL_LATEST="${PULL_LATEST:-1}"
RUN_TESTS="${RUN_TESTS:-0}"
HEALTH_TRIES="${HEALTH_TRIES:-30}"   # 重启后最多轮询 30 次，每次 2s

log()  { printf '%s  %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG" >&2; }
# 飞书告警（server/scripts/notify-lark.mjs，webhook 在 server/.env 的 ALERT_LARK_WEBHOOK）。
# 发不出去绝不影响部署本身；node 还没进 PATH（最早那几道检查）时静默跳过。
notify() {  # $1 = 标题  $2 = 正文
  local script="${SERVER_DIR:-/var/www/8bitgo/server}/scripts/notify-lark.mjs"
  [ -f "$script" ] && command -v node >/dev/null 2>&1 || return 0
  node "$script" --title "$1" --text "$2" >> "$LOG" 2>&1 || true
}
deploy_context() {
  printf '起点：%s\n当前：%s\n日志：%s' "${BEFORE_COMMIT:-?}" "$(git -C "$REPO_DIR" log -1 --format='%h %s' 2>/dev/null || echo ?)" "$LOG"
}
die()  { log "❌ $*"; notify "❌ 部署中止" "$*"$'\n'"$(deploy_context)"; exit 1; }

[ "$(id -u)" -eq 0 ] || die "要 root：sudo -E ./redeploy.sh"
[ -d "$REPO_DIR/.git" ] || die "不是 git 仓库：$REPO_DIR"
[ -x "$BACKUP_SCRIPT" ] || die "备份脚本不在/不可执行：$BACKUP_SCRIPT"
command -v systemctl >/dev/null || die "没有 systemctl"
command -v curl >/dev/null || die "没有 curl"
command -v git >/dev/null || die "没有 git"
mkdir -p "$LOG_DIR"
case "$BACKUP_SIZE_DROP_RETRY_DELAY" in
  ''|*[!0-9]*) BACKUP_SIZE_DROP_RETRY_DELAY=30 ;;
esac

# 部署锁：同一时刻只允许一个部署；定时开局巡检（deploy/smoke-watch）拿同一把锁，部署中它会跳过，
# 它在跑时这里等它结束（最多 15 分钟）—— 免得构建期间半新的 dist / 首次监听迁移窗口被巡检误报。
DEPLOY_LOCK_FILE="${DEPLOY_LOCK_FILE:-/run/lock/8bitgo-deploy.lock}"
if command -v flock >/dev/null; then
  exec 8>"$DEPLOY_LOCK_FILE" || die "打不开部署锁 $DEPLOY_LOCK_FILE"
  flock -w 900 8 || die "等了 15 分钟还拿不到部署锁：另一个部署或开局巡检还在跑"
fi

# ───────────── 把 node/npm 塞进 PATH ─────────────
# systemd 的 oneshot service 默认 PATH 很窄，Node 若是 nvm/volta 装的就找不到。
# 沿用 install-service.sh 的探测顺序，找到后把它的目录加进 PATH。
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  for c in /usr/local/bin/node /usr/bin/node /opt/node/bin/node \
           /root/.nvm/versions/node/*/bin/node /home/*/.nvm/versions/node/*/bin/node \
           /root/.volta/bin/node /usr/local/n/versions/node/*/bin/node; do
    [ -x "$c" ] && { NODE_BIN="$c"; break; }
  done
fi
[ -n "$NODE_BIN" ] && export PATH="$(dirname "$NODE_BIN"):$PATH"
command -v node >/dev/null || die "找不到 node，用 NODE_BIN=/绝对路径/node 指定"

# 依赖安装的「lock 未变就跳过」判据单独放一个文件，方便测试（scripts/test-redeploy.mjs）
# shellcheck source=lib/npm-ci-if-changed.sh
. "$(dirname "$(readlink -f "$0")")/lib/npm-ci-if-changed.sh" || die "缺少 deploy/lib/npm-ci-if-changed.sh"
# 构建输出在部署机远程运行时也要落进日志；回滚构建失败不能只留下一个无法定位的告警。
. "$(dirname "$(readlink -f "$0")")/lib/build-with-diagnostics.sh" || die "缺少 deploy/lib/build-with-diagnostics.sh"

# Bash 只会在执行流走到函数定义后才认得它。健康检查与回滚函数必须放在主流程之前，
# 否则发布已重启服务后会报 command not found，还会让自动回滚同样失效。
health_ok() {
  for _ in $(seq 1 "$HEALTH_TRIES"); do
    if curl -fsS --max-time 3 "$HEALTH_URL" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

ps2_headers_ok() {
  local page_headers play_headers
  # 404 的测试 slug 也必须带隔离头；只测已发布游戏会受数据库内容变化影响。
  page_headers="$(curl -sSI --max-time 5 "$PS2_CHECK_URL")" || return 1
  play_headers="$(curl -sSI --max-time 5 "$PLAY_JS_CHECK_URL")" || return 1
  # 前端构建成功而后端没重启时，健康接口照样 200；这两项能抓出新旧版本错配。
  printf '%s\n' "$page_headers" | grep -qi '^cross-origin-opener-policy: same-origin' || return 1
  printf '%s\n' "$page_headers" | grep -qi '^cross-origin-embedder-policy: require-corp' || return 1
  printf '%s\n' "$play_headers" | grep -qi '^cross-origin-embedder-policy: require-corp' || return 1
  return 0
}

SOCKET_UNIT="${UNIT}.socket"
SOCKET_UNIT_SOURCE="$REPO_DIR/deploy/systemd/8bitgo.socket"
SOCKET_LISTENER_SOURCE="$REPO_DIR/server/src/systemd-socket-listener.js"
SOCKET_UNIT_FILE="/etc/systemd/system/${UNIT}.socket"
SOCKET_DROPIN_FILE="/etc/systemd/system/${UNIT}.service.d/30-8bitgo-socket-activation.conf"
SOCKET_MANAGED_MARKER="# Managed by 8BitGo deploy/redeploy.sh and install-service.sh."

supports_socket_activation() {
  [ -f "$SOCKET_UNIT_SOURCE" ] && [ -f "$SOCKET_LISTENER_SOURCE" ]
}

install_socket_activation_files() {
  supports_socket_activation || { log "新版本缺少 systemd socket activation 文件"; return 1; }
  if [ -e "$SOCKET_UNIT_FILE" ] && ! grep -Fq "$SOCKET_MANAGED_MARKER" "$SOCKET_UNIT_FILE"; then
    log "已有非 8BitGo 管理的 $SOCKET_UNIT_FILE，拒绝覆盖"
    return 1
  fi
  if [ -e "$SOCKET_DROPIN_FILE" ] && ! grep -Fq "$SOCKET_MANAGED_MARKER" "$SOCKET_DROPIN_FILE"; then
    log "已有非 8BitGo 管理的 $SOCKET_DROPIN_FILE，拒绝覆盖"
    return 1
  fi
  install -m 0644 "$SOCKET_UNIT_SOURCE" "$SOCKET_UNIT_FILE" || return 1
  mkdir -p "$(dirname "$SOCKET_DROPIN_FILE")" || return 1
  cat > "$SOCKET_DROPIN_FILE" <<UNIT
$SOCKET_MANAGED_MARKER
[Unit]
Requires=$SOCKET_UNIT
After=$SOCKET_UNIT

[Service]
Environment=BITGO_REQUIRE_SYSTEMD_SOCKET=1
UNIT
}

remove_socket_activation_files() {
  if [ -e "$SOCKET_DROPIN_FILE" ]; then
    grep -Fq "$SOCKET_MANAGED_MARKER" "$SOCKET_DROPIN_FILE" || {
      log "保留非 8BitGo 管理的 $SOCKET_DROPIN_FILE"
      return 1
    }
    rm -f "$SOCKET_DROPIN_FILE" || return 1
  fi
  systemctl daemon-reload || return 1
  if [ -e "$SOCKET_UNIT_FILE" ]; then
    grep -Fq "$SOCKET_MANAGED_MARKER" "$SOCKET_UNIT_FILE" || {
      log "保留非 8BitGo 管理的 $SOCKET_UNIT_FILE"
      return 1
    }
    systemctl disable --now "$SOCKET_UNIT" >/dev/null 2>&1 || true
    rm -f "$SOCKET_UNIT_FILE" || return 1
    systemctl daemon-reload || return 1
  fi
}

fallback_to_direct_listener() {
  log "socket activation 未能启动，恢复原有直连监听配置"
  remove_socket_activation_files || return 1
  systemctl restart "$UNIT"
}

restart_service_for_checkout() {
  if ! supports_socket_activation; then
    remove_socket_activation_files || return 1
    systemctl restart "$UNIT"
    return $?
  fi

  systemctl enable "$SOCKET_UNIT" || return 1
  if systemctl is-active --quiet "$SOCKET_UNIT"; then
    # 常规发布：systemd 持续持有 8788，重启 Node 时新连接暂存在监听队列。
    systemctl restart "$UNIT"
    return $?
  fi

  # 首次切换时旧 Node 已经占住 8788，必须先停它才能把监听权交给 systemd。
  # 这是一次性迁移窗口；后续发布不再释放端口。
  systemctl stop "$UNIT" || return 1
  if ! systemctl start "$SOCKET_UNIT"; then
    fallback_to_direct_listener || return 1
    return 1
  fi
  if ! systemctl start "$UNIT"; then
    fallback_to_direct_listener || return 1
    return 1
  fi
  return 0
}

rollback() {
  log "回滚：恢复 ${BEFORE_COMMIT} 并重新构建"
  # 注意：npm ci 已经在上面按「新提交」装过了，这里直接 checkout 旧提交 + 重建。
  # 若两个提交的依赖不同，旧源码可能和当前 node_modules 不完全匹配；
  # 真遇到这种情况，回滚后手动在 server/ 和根目录各跑一次 npm ci 即可。
  # reset 而不是 checkout：checkout 一个提交会让仓库停在游离 HEAD，下次部署按分支拉取时就对不上了
  git reset --hard --quiet "$BEFORE_COMMIT" || { log "⚠️ git reset 失败，需人工介入"; notify "🔴 回滚失败，需人工介入" "git reset 到 ${BEFORE_COMMIT} 失败"$'\n'"$(deploy_context)"; return; }
  if ! build_with_diagnostics "$REPO_DIR" "$LOG" "$LOG_DIR"; then
    log "⚠️ 回滚构建失败，需人工介入（构建输出：${BUILD_FAILURE_LOG:-$LOG}）"
    notify "🔴 回滚失败，需人工介入" "回滚到 ${BEFORE_COMMIT} 后重新构建失败，线上 dist 可能是半新的。构建输出：${BUILD_FAILURE_LOG:-$LOG}"$'\n'"$(deploy_context)"
    return
  fi
  ( cd "$SERVER_DIR" && npm run migrate ) || log "⚠️ 回滚迁移失败（破坏性迁移无法自动还原）"
  if supports_socket_activation; then
    install_socket_activation_files || { log "⚠️ 回滚 socket activation 配置失败，需人工介入"; return; }
  fi
  systemctl daemon-reload || { log "⚠️ 回滚 systemd daemon-reload 失败，需人工介入"; return; }
  restart_service_for_checkout || { log "⚠️ 回滚重启失败，需人工介入"; notify "🔴 回滚失败，需人工介入" "回滚后 8BitGo 服务未能重启"$'\n'"$(deploy_context)"; return; }
  if health_ok; then
    log "✅ 已回滚到 ${BEFORE_COMMIT}"
    notify "⚠️ 部署失败，已自动回滚" "${ROLLBACK_REASON:-新版本没通过发布检查}"$'\n'"已回滚到 ${BEFORE_COMMIT}，线上恢复健康。"$'\n'"$(deploy_context)"
    # 失败的新版可能已经被边缘缓存了一些页面；旧提交里若有清缓存脚本就清一次
    if [ -f "$SERVER_DIR/scripts/purge-edge-html.mjs" ]; then
      ( cd "$SERVER_DIR" && node scripts/purge-edge-html.mjs ) || log "⚠️ 回滚后清 HTML 缓存失败"
    fi
  else
    log "❌ 回滚后仍不健康"
    notify "🔴 回滚后线上仍不健康，需立即人工处理" "${ROLLBACK_REASON:-新版本没通过发布检查}"$'\n'"已回滚到 ${BEFORE_COMMIT}，但健康检查仍失败。"$'\n'"$(deploy_context)"
  fi
}

# ───────────── 记录起点，供回滚 ─────────────
cd "$REPO_DIR"
BEFORE_COMMIT="$(git rev-parse HEAD)"
log "当前提交 ${BEFORE_COMMIT}（分支 ${BRANCH}）"

# ── 1. 先备份（改动之前）──
# 2026-11-15：拆成两半。mysqldump + 校验 + 本地轮转仍在**任何改动之前**同步做完，失败照旧中止；
# 传 R2（几十 MB，跨境链路几十秒）放到后台，和拉代码 / 装依赖 / 构建并行。上传失败只告警：
# 本地那份已经验过（Dump completed + gzip -t），回滚需要的快照就在本机。
# 脚本退出前（成功、回滚、die 都算）会等后台上传结束，否则 systemd oneshot 退出时会把它一起杀掉。
# BACKUP_ASYNC_UPLOAD=0 退回旧行为（上传完才继续）。
BACKUP_UPLOAD_PID=""
finish_backup_upload() {
  [ -n "$BACKUP_UPLOAD_PID" ] || return 0
  local pid="$BACKUP_UPLOAD_PID"
  BACKUP_UPLOAD_PID=""
  if wait "$pid"; then
    log "备份已上传 R2（后台）"
  else
    log "⚠️ 备份上传 R2 失败（本地已有校验过的备份，部署不受影响）；详见 /var/log/8bitgo-backup.log"
  fi
}
trap finish_backup_upload EXIT
if [ "${BACKUP_ASYNC_UPLOAD:-1}" = "1" ]; then
  log "── 步骤 1/7  数据库备份（本地校验完再继续，R2 上传转后台）──"
  BACKUP_STATUS=0
  BACKUP_STDOUT="$("$BACKUP_SCRIPT" --local-only)" || BACKUP_STATUS=$?
  if [ "$BACKUP_STATUS" -eq 42 ]; then
    log "⚠️ 备份体量骤降，${BACKUP_SIZE_DROP_RETRY_DELAY} 秒后做一份独立完整快照复验"
    sleep "$BACKUP_SIZE_DROP_RETRY_DELAY"
    BACKUP_STATUS=0
    BACKUP_STDOUT="$("$BACKUP_SCRIPT" --local-only --confirm-size-drop)" || BACKUP_STATUS=$?
  fi
  [ "$BACKUP_STATUS" -eq 0 ] || die "备份失败，整个流程中止（不动线上）"
  BACKUP_FILE="$(printf '%s\n' "$BACKUP_STDOUT" | sed -n 's/^BACKUP_FILE=//p' | tail -1)"
  if [ -n "$BACKUP_FILE" ]; then
    "$BACKUP_SCRIPT" --upload-file "$BACKUP_FILE" >/dev/null 2>&1 &
    BACKUP_UPLOAD_PID=$!
  else
    log "⚠️ 备份脚本没报出文件路径（旧版脚本？），这次不传 R2"
  fi
else
  log "── 步骤 1/7  数据库备份 → R2 ──"
  "$BACKUP_SCRIPT" || die "备份失败，整个流程中止（不动线上）"
fi

# ── 2. 拉取最新 ──
if [ "$PULL_LATEST" = "1" ]; then
  log "── 步骤 2/7  拉取最新代码 ──"
  # reset --hard 到远端，避免本地脏改动 / 合并冲突卡死自动部署
  # 生产仓库可能只在 remote.origin.fetch 里配置 main；显式写目标引用，
  # 否则非 main 分支只更新 FETCH_HEAD，下面 reset origin/$BRANCH 会继续用旧提交。
  git fetch --quiet origin "refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" || die "git fetch 失败"
  git reset --hard "origin/$BRANCH" || die "git reset 失败"
  log "已更新到 $(git rev-parse --short HEAD)"
else
  log "── 步骤 2/7  跳过拉取（PULL_LATEST=0）──"
fi

# ── 3. 安装依赖（根 + server 两套；API 跑的是 server/src 源码）──
# lock 文件和上次成功安装时一样就跳过（见 deploy/lib/npm-ci-if-changed.sh；FORCE_NPM_CI=1 强制重装）。
# 两套仍然串行：4GB 的生产机上并行两次 npm ci 会和线上进程抢内存。
log "── 步骤 3/7  安装依赖（npm ci，lock 未变则跳过）──"
npm_ci_if_changed "$REPO_DIR"   || die "根 npm ci 失败"
npm_ci_if_changed "$SERVER_DIR" || die "server npm ci 失败"

# ── 4. CI 卡点：lint + 类型检查（不碰库、秒级）──
log "── 步骤 4/7  CI 卡点：oxlint + tsc ──"
( cd "$REPO_DIR" && npm run lint ) || die "oxlint 不过，停下"
( cd "$REPO_DIR" && npx tsc -b ) || die "tsc 不过，停下"
if [ "$RUN_TESTS" = "1" ]; then
  ( cd "$REPO_DIR" && npm test ) || die "npm test 不过，停下"
fi

  # ── 4.5 同步 /web/Minecraft 的 Eaglercraft 客户端（可选）──
  # eaglercraft/ 含反编译重编译的 Minecraft 1.8 逻辑与玩家资源，按版权红线不进 git
  # （见 .gitignore）。它由 `npm run minecraft:fetch` 自托管进 public/web/Minecraft/eaglercraft/，
  # 且因为是 gitignored，git reset --hard 不会清掉它 —— 「在部署机上跑过一次就常驻」，
  # 后续 redeploy 都会带上。设 MINECRAFT_CLIENT_SRC 指向一份已构建好的客户端目录，
  # 这里就在每次部署自动同步；不设则跳过（假定之前已就位）。
  if [ -n "${MINECRAFT_CLIENT_SRC:-}" ]; then
  if [ -d "$MINECRAFT_CLIENT_SRC" ]; then
  log "── 步骤 4.5/7  同步 Eaglercraft 客户端（MINECRAFT_CLIENT_SRC）──"
  ( cd "$REPO_DIR" && npm run minecraft:fetch -- --src "$MINECRAFT_CLIENT_SRC" ) \
  || log "⚠️ minecraft:fetch 失败，继续构建（可能用到旧客户端或壳显示未部署）"
  else
  log "⚠️ MINECRAFT_CLIENT_SRC=$MINECRAFT_CLIENT_SRC 不存在，跳过同步"
  fi
  fi

  # ── 4.6 同步 /web/PvZ2 的 PvZ2 Gardendless（可选）──
  # 整个 public/web/PvZ2/ 不进 git（Apache-2.0 开源 Cocos 导出，约 722MB，含 LFS 资产），
  # 由 `npm run pvzge:fetch` 从上游自托管进来。它是 gitignored，git reset --hard 清不掉它，
  # 「部署机上跑过一次就常驻」；后续 redeploy 都带上。
  #   - 默认：已存在就跳过（不重复拉 722MB）；
  #   - 设 PVZGE_FETCH=1 强制每次重新拉取（上游更新后刷新）。
  if [ "${PVZGE_FETCH:-0}" = "1" ] || [ ! -f "$REPO_DIR/public/web/PvZ2/index.html" ]; then
    log "── 步骤 4.6/7  拉取 PvZ2 Gardendless（pvzge:fetch）──"
    ( cd "$REPO_DIR" && npm run pvzge:fetch $( [ "${PVZGE_FETCH:-0}" = "1" ] && echo -- --force ) ) \
      || log "⚠️ pvzge:fetch 失败，继续构建（PvZ2 可能 404 / 资源不全）"
  else
    log "── 步骤 4.6/7  PvZ2 已就位，跳过拉取 ──"
  fi

# socket activation 是生产请求保护的一部分；在 Vite 写入线上 dist 之前确认源码齐全，
# 否则停止时仍由旧进程服务旧版 dist，不留下前后端版本错配。
supports_socket_activation || die "当前版本缺少 systemd socket activation 文件，拒绝构建后无保护地重启"

# ── 5. 构建 ──
log "── 步骤 5/7  构建（client + server 包）──"
# ⚠️ Vite 直接写进线上正在服务的 dist/client（emptyOutDir=false，见 AGENTS §2.25.3），express.static 每次请求都读盘。
# prebuild 的门禁失败时 dist 还没动，停下即可；可一旦 vite 已经开始写（postbuild 检查失败、server 包构建失败），
# 新文件已经在对外提供，旧进程又不会重启 —— 必须回滚重建，不能只 die。
BUILD_MARK="$(mktemp)"
if ! build_with_diagnostics "$REPO_DIR" "$LOG" "$LOG_DIR"; then
  if [ -n "$(find "$REPO_DIR/dist" -type f -newer "$BUILD_MARK" -print -quit 2>/dev/null)" ]; then
    rm -f "$BUILD_MARK"
    log "❌ 构建失败，且 dist 已被部分改写（线上正在发半新文件），回滚到 ${BEFORE_COMMIT}"
    ROLLBACK_REASON="构建失败，且线上 dist 已被部分改写"
    rollback
    exit 1
  fi
  rm -f "$BUILD_MARK"
  die "构建失败（构建前门禁拦下，线上 dist 未改动；构建输出：${BUILD_FAILURE_LOG:-$LOG}）"
fi
rm -f "$BUILD_MARK"

# ── 6. 迁移 ──
log "── 步骤 6/7  数据库迁移 ──"
( cd "$SERVER_DIR" && npm run migrate ) || die "迁移失败"

# ── 7. 重启 + 健康检查 ──
log "── 步骤 7/7  重启 $UNIT + 健康检查 ──"
supports_socket_activation || die "当前版本缺少 systemd socket activation 文件，拒绝无保护地重启生产服务"
install_socket_activation_files || die "安装 systemd socket activation 配置失败"
systemctl daemon-reload || die "systemctl daemon-reload 失败"
if ! restart_service_for_checkout; then
  log "⚠️ 服务重启失败，回滚到 ${BEFORE_COMMIT}"
  ROLLBACK_REASON="服务重启失败"
  rollback
  exit 1
fi
if ! systemctl is-active --quiet "$SOCKET_UNIT"; then
  log "⚠️ 服务启动后 $SOCKET_UNIT 未保持 active，回滚以免发布假装启用连接保护"
  ROLLBACK_REASON="systemd socket listener 未保持 active"
  rollback
  exit 1
fi
if health_ok && ps2_headers_ok; then
  # 页面在 Cloudflare 边缘缓存一天（见 server/src/edge-purge.js），新前端要靠这一步立刻生效。
  # 清失败不回滚：站点是好的，只是旧 HTML 要等过期（旧哈希资源仍保留在 dist，不会白屏）。
  ( cd "$SERVER_DIR" && npm run --silent purge:edge-html ) || log "⚠️ 清 Cloudflare HTML 缓存失败，新版要等边缘过期才全量生效"
  # 开局冒烟：NES、CPS1 街机、GBA 各一款都要到可玩状态，并确认方向键能进播放器（需要 Chrome / Chromium）。
  # 2026-11-17 全站事故之后默认打开：健康检查 200 只说明进程活着，那次所有 EmulatorJS 游戏都打不开，
  # 健康检查照样全绿。失败先重试一次（排除 CDN / ROM 线路的瞬时抖动），仍失败就回滚。
  #   SMOKE_TEST=0       整个跳过（例如 CDN 正在出故障、需要强行发布修复时）
  #   SMOKE_ROLLBACK=0   失败只告警、不回滚
  # 没装 Chrome 时退出码 2：只能告警。生产机装上 Chromium 才有这道保险（apt / snap 均可，见 smoke-start.mjs 的候选路径）。
  if [ "${SMOKE_TEST:-1}" = "1" ]; then
    smoke_once() {
      ( cd "$REPO_DIR" && node scripts/smoke-start.mjs --base "${SMOKE_BASE_URL:-http://127.0.0.1:8788}" ) 2>&1 8>&- | tee -a "$LOG" >&2
      return "${PIPESTATUS[0]}"
    }
    log "── 开局冒烟 ──"
    smoke_once; SMOKE_RC=$?
    if [ "$SMOKE_RC" = "1" ]; then
      log "⚠️ 开局冒烟失败，30 秒后重试一次（排除瞬时网络问题）"
      sleep 30
      smoke_once; SMOKE_RC=$?
    fi
    case "$SMOKE_RC" in
      0) log "开局冒烟通过" ;;
      2)
        log "⚠️⚠️ 开局冒烟没有运行完（没有 Chrome / Chromium，或冒烟脚本自身出错，见上面的输出）：这次发布没有经过「游戏可玩且能操作」验证"
        notify "⚠️ 部署完成，但开局冒烟没能运行" "这次发布没有经过「游戏可玩且能操作」验证（Chrome 不见了或冒烟脚本出错）。"$'\n'"$(deploy_context)"
        ;;
      *)
        if [ "${SMOKE_ROLLBACK:-1}" = "1" ]; then
          log "❌ 开局冒烟两次失败：新版本游戏未达到可玩状态或无法接收输入，回滚到 ${BEFORE_COMMIT}（确认是 CDN / ROM 故障而非代码问题时，可用 SMOKE_TEST=0 重新发布）"
          ROLLBACK_REASON="开局冒烟两次失败：新版本游戏未达到可玩状态或无法接收输入（确认是 CDN / ROM 故障时可用 SMOKE_TEST=0 重新发布）"
          rollback
          exit 1
        fi
        log "⚠️ 开局冒烟失败（SMOKE_ROLLBACK=0，不回滚）：站点已上线，但这些游戏未达到可玩状态或无法接收输入，请看后台「错误诊断」"
        ;;
    esac
  fi

  # 新诊断规则上线后，修正保留期内的旧现场与分组签名，避免后台和健康面板继续显示过时结论。
  # 这只是诊断数据维护；失败时记录并告警，不回滚已经通过可玩性检查的版本。
  log "── 历史启动诊断重分类（30 天）──"
  if ! ( cd "$SERVER_DIR" && node scripts/reclassify-startup-diagnostics.mjs --days=30 --apply ) >> "$LOG" 2>&1; then
    log "⚠️ 历史启动诊断重分类失败；线上版本已通过检查，诊断分组可能暂时保留旧结论"
    notify "⚠️ 部署完成，但历史诊断重分类失败" "历史启动诊断与分组签名没有全部更新，请查看部署日志。"$'\n'"$(deploy_context)"
  fi
  log "✅ 部署完成：$(git rev-parse --short HEAD)"
  exit 0
fi
log "⚠️ 健康检查或 PS2 隔离响应头未通过，回滚到 ${BEFORE_COMMIT}"
ROLLBACK_REASON="重启后健康检查或 PS2 隔离响应头未通过"
rollback
log "❌ 部署失败且回滚后仍不健康，请立即人工处理"
exit 1

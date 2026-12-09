#!/usr/bin/env bash
# 把部署目录拉到 origin 的最新提交，必要时重建并重启。
#
# 由 deploy/noa-update.timer 驱动（默认 5 分钟一跳）。三条底线：
#
#   1. commit 没变就什么都不做。一个每 5 分钟醒一次的定时器不该顺手把一个正在
#      服务的 bot 重启一遍——重启会断开 QQ 网关连接，代价由用户承担。
#   2. 构建失败绝不重启。旧 dist 还能用，坏构建上线才是真事故。失败时把工作树
#      退回上一个已知可用的 commit **并重建它**（否则 dist 里会留下半新半旧的
#      产物，下次崩溃重启就会加载一个拼出来的运行时），同时记下这个坏 SHA，
#      免得每 5 分钟重试同一个坏提交、白烧 CPU。
#   3. 同一时刻只有一个实例。构建可能比定时器周期还长，两个 git 同时改一棵树
#      是会出事的（flock）。
#
# 这份脚本从仓库里分发，但**运行副本装在仓库外面**（/usr/local/bin/noa-update，
# 见 SELF）。这不是洁癖：更新器要是住在被自己更新的那棵树里，任何一个删掉或
# 移动它的提交都会让定时器永久失能——而唯一能把它恢复回来的东西正是它自己。
# 实测踩过：把部署目录退回脚本尚未存在的那次提交，unit 立刻变成
# `status=203/EXEC, Failed to locate executable`，从此再不恢复。
#
# 失败一律写 journal（SyslogIdentifier 见 deploy/noa-update.service），不静默。
set -euo pipefail

REPO_DIR="${NOA_REPO_DIR:-/opt/noa}"
BRANCH="${NOA_BRANCH:-master}"
STATE_DIR="${NOA_UPDATE_STATE:-/var/lib/noa-update}"
SERVICE="${NOA_SERVICE:-noa}"
SELF="${NOA_SELF:-/usr/local/bin/noa-update}"
LOCK_FILE="$STATE_DIR/lock"
BAD_SHA_FILE="$STATE_DIR/last-failed-sha"

log() { printf '%s noa-update: %s\n' "$(date -Is)" "$*"; }

# 把仓库里的新版本原子地换到运行位置：先写 .new 再 mv（换 inode），因为就地
# 覆写一个 bash 正在读的脚本会让它读到半截。本次运行仍用已经在跑的这份逻辑，
# 新版下一次生效——绝不在执行途中换掉自己。
sync_self() {
  local src="$REPO_DIR/scripts/noa-update.sh"
  [ -f "$src" ] || return 0
  cmp -s "$src" "$SELF" && return 0
  if install -m 0755 "$src" "$SELF.new" && mv -f "$SELF.new" "$SELF"; then
    log "installed a newer $SELF (takes effect next run)"
  else
    log "could not install $SELF; keeping the current one"
    rm -f "$SELF.new"
  fi
}

mkdir -p "$STATE_DIR"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "another run holds the lock, skipping"
  exit 0
fi

cd "$REPO_DIR"
# 幂等：目录属主若不是运行用户（例如部署包解出来带着开发机的 uid），git 会以
# "dubious ownership" 拒绝一切操作。重复写入同一个值是安全的。
git config --global --add safe.directory "$REPO_DIR" 2>/dev/null || true

before=$(git rev-parse HEAD)
git fetch --quiet --prune origin "$BRANCH"
target=$(git rev-parse "origin/$BRANCH")

if [ "$before" = "$target" ]; then
  log "already at ${before:0:7}, nothing to do"
  exit 0
fi

if [ -f "$BAD_SHA_FILE" ] && [ "$(cat "$BAD_SHA_FILE")" = "$target" ]; then
  log "origin/$BRANCH is ${target:0:7}, which already failed to build — not retrying until it moves"
  exit 0
fi

log "updating ${before:0:7} -> ${target:0:7}"

# 本地有未提交的改动就**不做任何事**，而不是先 ff-only 再在失败时 reset --hard。
#
# 原先的写法自相矛盾：注释承诺「绝不自动丢弃本地改动」，失败路径却无条件
# `git reset --hard`。`merge --ff-only` 只保证「不合并」，不保证「不覆盖」——
# 与被更新文件无关的本地改动会被原样留下，然后在下一次构建失败时被硬重置掉。
# 对一棵有人手动改过的部署树，正确动作是看一眼，不是让定时器替人做决定。
#
# 排除 .md 与 dist？不。tracked 文件的任何改动都停下来：判据是「这棵树是不是
# 用户没碰过的」，不是「这次改动会不会被覆盖」——后者要预演一次合并才知道，而
# 预演失败时同样只能停下。
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  log "WORKING TREE IS DIRTY: leaving it untouched (a rollback could only be done by --hard reset, which would discard these changes)"
  git status --short --untracked-files=no | head -20
  exit 1
fi

if ! git merge --ff-only "origin/$BRANCH"; then
  log "FF-ONLY FAILED: the working tree cannot fast-forward; leaving it untouched"
  git status --short | head -20
  exit 1
fi

# 到这里为止本地是干净的，所以下面两个 `reset --hard` 只会丢弃「本次 ff-only
# 刚拿进来的那些提交」——那正是要丢的东西，不会碰到任何人的改动。
# CI=true 让 pnpm 在 node_modules 结构与新 lockfile 不兼容时自动 purge 重建，
# 而不是停下来等一个 TTY 确认。noa-update 是 systemd oneshot，永远没有 TTY：
# 依赖一变（esbuild 平台包等），install 就会卡在
# ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY，被当成本次更新失败，回滚并记成坏
# SHA，然后每 5 分钟被同一把门跳过——明明只是装依赖却把更新永久卡死。CI 下
# --frozen-lockfile 的语义不变（本来就不写 lockfile），只是不再等人按回车。
if ! CI=true pnpm install --frozen-lockfile; then
  log "pnpm install failed; rolling back to ${before:0:7}"
  git reset --hard --quiet "$before"
  echo "$target" >"$BAD_SHA_FILE"
  exit 1
fi

if ! pnpm build; then
  log "BUILD FAILED at ${target:0:7}; rolling back to ${before:0:7} and rebuilding that"
  git reset --hard --quiet "$before"
  echo "$target" >"$BAD_SHA_FILE"
  pnpm build || log "REBUILD OF ${before:0:7} ALSO FAILED — dist is now inconsistent, fix by hand"
  exit 1
fi

rm -f "$BAD_SHA_FILE"
# 只在构建成功之后同步自己：宁可继续用旧版更新器，也不要让一个跟着坏树一起
# 进来的脚本版本接管这台机器。
sync_self
systemctl restart "$SERVICE"
log "restarted $SERVICE at ${target:0:7}"

#!/usr/bin/env bash
set -Eeuo pipefail

# Atomic application-directory deployment for a single Node/systemd instance.
# The database is deliberately outside APP_DIR and is never moved by this file.

SCRIPT_NAME="$(basename "$0")"
SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"

die() {
  printf '错误：%s\n' "$*" >&2
  exit 1
}

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S%z')" "$*"
}

need_command() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令：$1"
}

[[ "$(id -u)" == 0 ]] || die "请使用 root 或 sudo 运行此脚本；目录切换和 systemd 操作不能由普通账号完成"
need_command systemctl
need_command curl
need_command sha256sum
need_command tar
need_command flock
need_command node
need_command awk
need_command grep
need_command sed
need_command find
need_command stat
need_command readlink
need_command journalctl
need_command seq
need_command date

APP_DIR="${OPENLABSTOCK_APP_DIR:-/opt/openlabstock}"
SERVICE_NAME="${OPENLABSTOCK_SERVICE_NAME:-openlabstock}"
DATA_DIR="${OPENLABSTOCK_DATA_DIR:-/var/lib/openlabstock}"
ENV_FILE="${OPENLABSTOCK_ENV_FILE:-/etc/openlabstock/openlabstock.env}"
BACKUP_DIR="${OPENLABSTOCK_BACKUP_DIR:-}"

detect_existing_systemd_layout() {
  # A migration may retain an older unit name. Discover the unit by its
  # Node entry point instead of embedding an instance-specific name or path.
  if [[ -n "${OPENLABSTOCK_APP_DIR:-}" || -n "${OPENLABSTOCK_SERVICE_NAME:-}" || \
        -e /etc/systemd/system/openlabstock.service ]]; then
    return
  fi
  local unit exec_start working_directory environment_files token
  while IFS= read -r unit; do
    [[ "$unit" == *.service && "$unit" != openlabstock.service ]] || continue
    exec_start="$(systemctl show -p ExecStart --value "$unit" 2>/dev/null || true)"
    [[ "$exec_start" == *server.mjs* ]] || continue
    working_directory="$(systemctl show -p WorkingDirectory --value "$unit" 2>/dev/null || true)"
    [[ -n "$working_directory" && "$working_directory" != / ]] || continue
    SERVICE_NAME="${unit%.service}"
    APP_DIR="$working_directory"
    environment_files="$(systemctl show -p EnvironmentFiles --value "$unit" 2>/dev/null || true)"
    for token in $environment_files; do
      token="${token#-}"
      if [[ "$token" == /* && -f "$token" ]]; then
        ENV_FILE="$token"
        break
      fi
    done
    return
  done < <(systemctl list-unit-files --type=service --no-legend 2>/dev/null | awk '{print $1}')
}

detect_existing_systemd_layout
env_value() {
  local key="$1"
  [[ -f "$ENV_FILE" ]] || return 0
  awk -F= -v key="$key" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$ENV_FILE"
}

if [[ -z "${OPENLABSTOCK_DATA_DIR:-}" ]]; then
  configured_data_dir="$(env_value DATA_DIR || true)"
  [[ -z "$configured_data_dir" ]] || DATA_DIR="$configured_data_dir"
fi
if [[ -z "${OPENLABSTOCK_BACKUP_DIR:-}" ]]; then
  configured_backup_dir="$(env_value BACKUP_DIR || true)"
  if [[ -n "$configured_backup_dir" ]]; then
    BACKUP_DIR="$configured_backup_dir"
  else
    BACKUP_DIR="$DATA_DIR/backups"
  fi
fi

configured_port="$(env_value PORT || true)"
PORT="${OPENLABSTOCK_PORT:-${configured_port:-4388}}"
[[ "$PORT" =~ ^[0-9]+$ ]] || die "PORT 必须是数字：$PORT"
(( PORT >= 1 && PORT <= 65535 )) || die "PORT 超出范围：$PORT"
HEALTH_URL="${OPENLABSTOCK_HEALTH_URL:-http://127.0.0.1:${PORT}/api/health}"
PUBLIC_HEALTH_URL="${OPENLABSTOCK_PUBLIC_HEALTH_URL:-}"
NODE_BIN="${OPENLABSTOCK_NODE_BIN:-/usr/bin/node}"
[[ -x "$NODE_BIN" ]] || NODE_BIN="$(command -v node)"

LOCK_FILE="${OPENLABSTOCK_LOCK_FILE:-/run/lock/${SERVICE_NAME}-update.lock}"
install -d -m 755 "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
flock -n 9 || die "已有另一个更新或回滚正在运行，请等待它完成"

service_user() {
  local value
  value="$(systemctl show -p User --value "$SERVICE_NAME" 2>/dev/null || true)"
  if [[ -n "$value" && "$value" != "root" && "$value" != "-" ]]; then
    printf '%s' "$value"
  else
    stat -c '%U' "$APP_DIR" 2>/dev/null || printf 'root'
  fi
}

service_group() {
  local value
  value="$(systemctl show -p Group --value "$SERVICE_NAME" 2>/dev/null || true)"
  if [[ -n "$value" && "$value" != "-" ]]; then
    printf '%s' "$value"
  else
    stat -c '%G' "$APP_DIR" 2>/dev/null || printf 'root'
  fi
}

SERVICE_USER="$(service_user)"
SERVICE_GROUP="$(service_group)"

require_service() {
  systemctl cat "$SERVICE_NAME" >/dev/null 2>&1 || die "找不到 systemd 服务：${SERVICE_NAME}.service"
}

read_version() {
  local directory="$1"
  [[ -f "$directory/package.json" ]] || return 1
  "$NODE_BIN" -e 'const fs=require("fs"); const p=JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (!p.version) process.exit(2); process.stdout.write(String(p.version));' "$directory/package.json"
}

manifest_field() {
  local manifest="$1" field="$2"
  awk -F': ' -v field="$field" '$1 == field { print substr($0, length(field) + 3); exit }' "$manifest"
}

read_release_manifest() {
  local manifest="$1" package="$2" manifest_hash manifest_archive manifest_version manifest_release package_name expected_release
  [[ -f "$manifest" ]] || die "找不到发布清单：$manifest"
  [[ -r "$manifest" ]] || die "发布清单不可读：$manifest"
  manifest_hash="$(manifest_field "$manifest" sha256)"
  manifest_archive="$(manifest_field "$manifest" archive)"
  manifest_version="$(manifest_field "$manifest" version)"
  manifest_release="$(manifest_field "$manifest" release)"
  [[ "$manifest_hash" =~ ^[A-Fa-f0-9]{64}$ ]] || die "发布清单中的 sha256 无效"
  [[ -n "$manifest_archive" ]] || die "发布清单缺少 archive 字段"
  [[ -n "$manifest_version" ]] || die "发布清单缺少 version 字段"
  validate_version "$manifest_version"
  [[ "$manifest_release" =~ ^[0-9]{8}-r[1-9][0-9]*$ ]] || die "发布清单的 release 无效：$manifest_release"
  if [[ "$manifest_version" =~ ^([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,2})-r([0-9]+)$ ]]; then
    expected_release="${BASH_REMATCH[1]}$(printf '%02d' "$((10#${BASH_REMATCH[2]}))")$(printf '%02d' "$((10#${BASH_REMATCH[3]}))")-r${BASH_REMATCH[4]}"
  else
    die "发布清单的 version 无效：$manifest_version"
  fi
  [[ "$manifest_release" == "$expected_release" ]] || die "发布清单的 release 与 version 不一致：$manifest_release != $expected_release"
  package_name="$(basename "$package")"
  [[ "$(basename "$manifest_archive")" == "$package_name" ]] || die "发布清单的 archive 与生产包不匹配：$(basename "$manifest_archive") != $package_name"
  RELEASE_MANIFEST_HASH="$(printf '%s' "$manifest_hash" | tr '[:lower:]' '[:upper:]')"
  RELEASE_MANIFEST_VERSION="$manifest_version"
}

validate_version() {
  local version="$1" year month day revision expected normalized
  [[ "$version" =~ ^([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,2})-r([0-9]+)$ ]] || die "package.json version 格式无效：$version"
  year="${BASH_REMATCH[1]}"; month="${BASH_REMATCH[2]}"; day="${BASH_REMATCH[3]}"; revision="${BASH_REMATCH[4]}"
  (( 10#$revision >= 1 )) || die "package.json revision 无效：$version"
  normalized="$(date -u -d "$year-$month-$day" +%Y-%m-%d 2>/dev/null || true)"
  printf -v expected '%04d-%02d-%02d' "$((10#$year))" "$((10#$month))" "$((10#$day))"
  [[ -n "$normalized" && "$normalized" == "$expected" ]] || die "package.json 日期无效：$version"
}

validate_release_tree() {
  local package="$1" entry listing
  listing="$(tar -tvzf "$package")" || die "生产包不是有效的 gzip tar：$package"
  # Only regular files and directories are allowed in a production archive.
  # Links could make extraction write outside the reviewed staging tree.
  if printf '%s\n' "$listing" | awk 'substr($0, 1, 1) != "-" && substr($0, 1, 1) != "d" { found = 1 } END { exit found ? 0 : 1 }'; then
    die "生产包只能包含普通文件和目录，不能包含链接或特殊文件"
  fi
  tar -tzf "$package" >/dev/null || die "无法读取生产包文件清单：$package"
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    [[ "$entry" != /* && "$entry" != *"../"* && "$entry" != ".."* ]] || die "生产包包含危险路径：$entry"
    [[ "$entry" != *.sqlite && "$entry" != *.sqlite-* && "$entry" != *.log ]] || die "生产包不应包含数据库或日志：$entry"
  done < <(tar -tzf "$package")
  for entry in package.json server.mjs storage.mjs password.mjs dist/index.html scripts/backup.mjs scripts/instance-agent.mjs scripts/instance-registry.mjs scripts/reset-owner-password.mjs LICENSE NOTICE THIRD_PARTY_NOTICES.md README.md DEPLOYMENT.md AGENTS.md deploy/openlabstock.service deploy/systemd/install-openlabstock.sh deploy/systemd/update-openlabstock.sh deploy/systemd/openlabstock-backup.service deploy/systemd/openlabstock-backup.timer; do
    # Keep grep reading the full tar listing; grep -q can trip pipefail on tar's SIGPIPE.
    tar -tzf "$package" | grep -Fx "$entry" >/dev/null || die "生产包缺少必需文件：$entry"
  done
}

verify_release_response() {
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [version, provenanceFile] = process.argv.slice(1);
    try {
      const body = JSON.parse(fs.readFileSync(0, "utf8"));
      if (body?.ok !== true || body.version !== version) process.exit(1);
      let sourceCommit;
      try {
        sourceCommit = JSON.parse(fs.readFileSync(provenanceFile, "utf8")).sourceCommit;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (sourceCommit && (body.build?.product !== "openlabstock" || body.build.appVersion !== version
          || body.build.sourceCommit !== sourceCommit)) process.exit(1);
    } catch {
      process.exit(1);
    }
  ' "$1" "$APP_DIR/src/server/release-provenance.json"
}

verify_health() {
  local expected_version="$1"
  curl --silent --fail --max-time 5 "$HEALTH_URL" 2>/dev/null | verify_release_response "$expected_version" || return 1
  if [[ -n "$PUBLIC_HEALTH_URL" ]]; then
    curl --silent --fail --max-time 10 -H 'Cache-Control: no-cache' "$PUBLIC_HEALTH_URL" 2>/dev/null \
      | verify_release_response "$expected_version" || return 2
  fi
}

wait_for_health() {
  local expected_version="$1" attempt body='' max_attempts="${OPENLABSTOCK_HEALTH_RETRIES:-60}"
  [[ "$max_attempts" =~ ^[1-9][0-9]*$ ]] || max_attempts=60
  for attempt in $(seq 1 "$max_attempts"); do
    if verify_health "$expected_version"; then
      log "健康检查通过：$expected_version"
      return 0
    elif [[ $? == 2 ]]; then
      log "本机已就绪；等待公网 /api/health 返回当前版本和发布来源（${attempt}/${max_attempts}）：$expected_version"
    else
      body="$(curl --silent --fail --max-time 3 "$HEALTH_URL" 2>/dev/null || true)"
      if [[ -n "$body" ]]; then
        log "等待服务就绪（${attempt}/${max_attempts}）：${body:0:240}"
      else
        log "等待服务就绪（${attempt}/${max_attempts}）"
      fi
    fi
    sleep 1
  done
  if verify_health "$expected_version"; then
    log "健康检查通过（延迟确认）：$expected_version"
    return 0
  fi
  log "健康检查超时：服务未在 ${max_attempts} 秒内返回预期版本 $expected_version"
  systemctl status "$SERVICE_NAME" --no-pager >&2 || true
  journalctl -u "$SERVICE_NAME" -n 80 --no-pager >&2 || true
  return 1
}

run_as_service() {
  if [[ "$SERVICE_USER" == root ]]; then
    env "$@"
  else
    command -v runuser >/dev/null 2>&1 || die "缺少 runuser，无法以 ${SERVICE_USER} 运行备份"
    runuser -u "$SERVICE_USER" -- env "$@"
  fi
}

consistent_backup() {
  [[ -f "$DATA_DIR/labstock.sqlite" ]] || die "找不到数据库：$DATA_DIR/labstock.sqlite"
  [[ -f "$APP_DIR/scripts/backup.mjs" ]] || die "当前程序缺少 scripts/backup.mjs，无法在更新前备份"
  id "$SERVICE_USER" >/dev/null 2>&1 || die "systemd 服务账号不存在：$SERVICE_USER"
  install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 700 "$BACKUP_DIR"
  log "开始 SQLite 一致性备份"
  run_as_service DATA_DIR="$DATA_DIR" BACKUP_DIR="$BACKUP_DIR" BACKUP_RETENTION_DAYS="${OPENLABSTOCK_BACKUP_RETENTION_DAYS:-30}" "$NODE_BIN" "$APP_DIR/scripts/backup.mjs"
}

package_path() {
  local value="$1"
  [[ -f "$value" ]] || die "找不到生产包：$value"
  readlink -f "$value"
}

extract_release() {
  local package="$1" staging="$2"
  install -d -o root -g root -m 755 "$staging"
  tar --extract --gzip --file "$package" --directory "$staging" --no-same-owner
  chown -R root:root "$staging"
  chmod -R a+rX "$staging"
  [[ -f "$staging/server.mjs" && -f "$staging/dist/index.html" ]] || die "解包后缺少运行时文件"
  "$NODE_BIN" --check "$staging/server.mjs"
  local version
  version="$(read_version "$staging")" || die "无法读取候选版本 package.json"
  validate_version "$version"
  printf '%s' "$version"
}

latest_previous() {
  local candidate
  while IFS= read -r candidate; do
    if [[ -f "$candidate/server.mjs" && -f "$candidate/package.json" ]]; then
      printf '%s' "$candidate"
      return 0
    fi
  done < <(find "$(dirname "$APP_DIR")" -mindepth 1 -maxdepth 1 -type d -name "$(basename "$APP_DIR")-previous-*" -printf '%T@ %p\n' 2>/dev/null | sort -nr | sed 's/^[^ ]* //')
  return 1
}

timestamped_dir() {
  local suffix="$1"
  printf '%s-%s-%s' "$APP_DIR" "$suffix" "$(date -u +%Y%m%dT%H%M%SZ)-$$"
}

UPDATE_OLD_MOVED=0
UPDATE_NEW_MOVED=0
UPDATE_SERVICE_STOPPED=0
UPDATE_PREVIOUS=''
UPDATE_FAILED=''
UPDATE_STAGING=''

restore_after_failure() {
  local status="$1" restored_version=''
  trap - EXIT INT TERM
  if (( UPDATE_OLD_MOVED )); then
    log "新版本未通过检查，开始自动恢复旧程序目录"
    systemctl stop "$SERVICE_NAME" >/dev/null 2>&1 || true
    if (( UPDATE_NEW_MOVED )) && [[ -e "$APP_DIR" ]]; then
      UPDATE_FAILED="${UPDATE_FAILED:-$(timestamped_dir failed-update)}"
      mv "$APP_DIR" "$UPDATE_FAILED" || true
      log "失败程序已保留：$UPDATE_FAILED"
    fi
    if [[ -e "$UPDATE_PREVIOUS" && ! -e "$APP_DIR" ]]; then
      mv "$UPDATE_PREVIOUS" "$APP_DIR" || true
    fi
    if [[ -e "$APP_DIR" ]]; then
      restored_version="$(read_version "$APP_DIR" 2>/dev/null || true)"
      if [[ -n "$restored_version" ]] && systemctl start "$SERVICE_NAME" >/dev/null 2>&1 && wait_for_health "$restored_version"; then
        log "自动回滚完成，当前版本：$restored_version"
      else
        log "自动回滚未通过健康检查，请执行：journalctl -u $SERVICE_NAME -n 120 --no-pager"
      fi
    else
      log "无法找到旧程序目录，服务保持停止状态"
    fi
  elif (( UPDATE_SERVICE_STOPPED )); then
    # A failure before the first directory move must not leave a healthy
    # existing release offline.
    log "目录尚未切换，重新启动当前程序"
    systemctl start "$SERVICE_NAME" >/dev/null 2>&1 || true
    current_version="$(read_version "$APP_DIR" 2>/dev/null || true)"
    [[ -z "$current_version" ]] || wait_for_health "$current_version" || true
  fi
  if [[ -n "$UPDATE_STAGING" && -e "$UPDATE_STAGING" ]]; then
    rm -rf -- "$UPDATE_STAGING"
  fi
  exit "$status"
}

update_install() {
  local package="$1" expected_hash="${2:-}" manifest="${3:-}" actual_hash staging candidate_version current_version manifest_hash manifest_version
  require_service
  [[ -d "$APP_DIR" ]] || die "当前程序目录不存在：$APP_DIR"
  [[ -f "$APP_DIR/server.mjs" ]] || die "当前程序目录不完整：$APP_DIR"
  package="$(package_path "$package")"
  if [[ -n "$manifest" ]]; then
    manifest="$(readlink -f "$manifest")"
    read_release_manifest "$manifest" "$package"
    manifest_hash="$RELEASE_MANIFEST_HASH"
    manifest_version="$RELEASE_MANIFEST_VERSION"
    if [[ -n "$expected_hash" && "$(printf '%s' "$expected_hash" | tr '[:lower:]' '[:upper:]')" != "$manifest_hash" ]]; then
      die "--sha256 与发布清单不一致：$expected_hash != $manifest_hash"
    fi
    expected_hash="$manifest_hash"
    log "使用发布清单校验：$manifest（版本 $manifest_version）"
  fi
  if [[ -n "$expected_hash" ]]; then
    [[ "$expected_hash" =~ ^[A-Fa-f0-9]{64}$ ]] || die '--sha256 必须是 64 位十六进制字符串'
    actual_hash="$(sha256sum "$package" | awk '{print toupper($1)}')"
    [[ "$actual_hash" == "$(printf '%s' "$expected_hash" | tr '[:lower:]' '[:upper:]')" ]] || die "SHA-256 不匹配：实际为 $actual_hash"
    log "SHA-256 校验通过：$actual_hash"
  else
    log "未提供 --sha256；建议核对发布清单中的 SHA-256"
  fi
  validate_release_tree "$package"
  staging="$(timestamped_dir staging)"
  UPDATE_STAGING="$staging"
  candidate_version="$(extract_release "$package" "$staging")"
  if [[ -n "$manifest_version" && "$candidate_version" != "$manifest_version" ]]; then
    die "生产包版本与发布清单不一致：$candidate_version != $manifest_version"
  fi
  current_version="$(read_version "$APP_DIR" 2>/dev/null || true)"
  [[ "$candidate_version" != "$current_version" ]] || log "警告：候选版本与当前版本相同（$candidate_version）"
  # Install the failure trap before the backup as well, so a failed backup
  # removes only this run's staging directory and never touches the service.
  trap 'restore_after_failure $?' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  consistent_backup
  UPDATE_PREVIOUS="$(timestamped_dir previous)"
  UPDATE_FAILED="$(timestamped_dir failed-update)"

  log "停止 $SERVICE_NAME.service，切换到 $candidate_version"
  systemctl stop "$SERVICE_NAME"
  UPDATE_SERVICE_STOPPED=1
  mv "$APP_DIR" "$UPDATE_PREVIOUS"
  UPDATE_OLD_MOVED=1
  mv "$staging" "$APP_DIR"
  UPDATE_NEW_MOVED=1
  UPDATE_STAGING=''
  systemctl start "$SERVICE_NAME"
  wait_for_health "$candidate_version"
  trap - EXIT INT TERM
  log "更新完成：$candidate_version"
  log "上一版本保留在：$UPDATE_PREVIOUS（确认稳定后再手工 prune）"
}

rollback_install() {
  local target="${1:-}" current_version target_version failed_dir restored_version
  require_service
  if [[ -z "$target" ]]; then
    target="$(latest_previous || true)"
  else
    target="$(readlink -f "$target")"
  fi
  [[ -n "$target" && -d "$target" ]] || die "没有找到可回滚的 previous 目录"
  [[ -f "$target/server.mjs" ]] || die "回滚目录不完整：$target"
  target_version="$(read_version "$target" 2>/dev/null || true)"
  validate_version "$target_version"
  [[ -d "$APP_DIR" ]] || die "当前程序目录不存在：$APP_DIR"
  current_version="$(read_version "$APP_DIR" 2>/dev/null || true)"
  [[ "$target" != "$APP_DIR" ]] || die '回滚目标不能是当前程序目录'
  failed_dir="$(timestamped_dir failed-rollback)"

  trap 'restore_after_failure $?' EXIT
  # For rollback, the currently running release is the directory that must be
  # restored if anything fails. It becomes the previous location after the
  # first move; the selected target is only moved after that succeeds.
  UPDATE_PREVIOUS="$failed_dir"
  UPDATE_FAILED="$(timestamped_dir failed-rollback-recovery)"
  UPDATE_OLD_MOVED=0
  UPDATE_NEW_MOVED=0
  log "停止 $SERVICE_NAME.service，回滚到 $target_version"
  systemctl stop "$SERVICE_NAME"
  UPDATE_SERVICE_STOPPED=1
  mv "$APP_DIR" "$failed_dir"
  UPDATE_OLD_MOVED=1
  mv "$target" "$APP_DIR"
  UPDATE_NEW_MOVED=1
  systemctl start "$SERVICE_NAME"
  wait_for_health "$target_version"
  trap - EXIT INT TERM
  log "回滚完成：$target_version"
  log "被回滚的程序保留在：$failed_dir"
  log "注意：本命令只切换程序，不自动恢复数据库；如需恢复数据，请使用已验证的 SQLite 备份并先停止服务"
}

status_install() {
  local previous
  require_service
  printf '程序目录：%s\n服务：%s.service\n数据目录：%s\n健康地址：%s\n' "$APP_DIR" "$SERVICE_NAME" "$DATA_DIR" "$HEALTH_URL"
  printf '当前版本：%s\n' "$(read_version "$APP_DIR" 2>/dev/null || printf '未知')"
  if previous="$(latest_previous)"; then
    printf '可回滚版本：%s (%s)\n' "$previous" "$(read_version "$previous" 2>/dev/null || printf '未知')"
  else
    printf '可回滚版本：无\n'
  fi
  systemctl --no-pager --full status "$SERVICE_NAME" || true
  check_installed_health
}

check_installed_health() {
  local version
  version="$(read_version "$APP_DIR" 2>/dev/null)" || die '无法读取当前程序版本'
  if verify_health "$version"; then
    log '健康检查：通过'
  elif [[ $? == 2 ]]; then
    die "公网健康检查失败：没有返回当前版本 $version 或发布来源不匹配"
  else
    die "本机健康检查失败：没有返回当前版本 $version 或发布来源不匹配"
  fi
}

doctor_install() {
  local failures=0 node_version db_path latest_manifest latest_backup_age
  printf 'OpenLabStock 部署检查\n\n'

  check_item() {
    local label="$1" result="$2" detail="${3:-}"
    if [[ "$result" == 0 ]]; then
      printf '通过  %-18s %s\n' "$label" "$detail"
    else
      printf '失败  %-18s %s\n' "$label" "$detail" >&2
      failures=$((failures + 1))
    fi
  }

  if systemctl cat "$SERVICE_NAME" >/dev/null 2>&1; then
    check_item 'systemd 服务' 0 "$SERVICE_NAME.service"
  else
    check_item 'systemd 服务' 1 "找不到 $SERVICE_NAME.service"
  fi

  if systemctl is-active --quiet "$SERVICE_NAME"; then
    check_item '服务状态' 0 'active'
  else
    check_item '服务状态' 1 "$(systemctl is-active "$SERVICE_NAME" 2>/dev/null || printf 'inactive')"
  fi

  if [[ -f "$APP_DIR/server.mjs" && -f "$APP_DIR/package.json" && -f "$APP_DIR/dist/index.html" ]]; then
    check_item '程序文件' 0 "$APP_DIR"
  else
    check_item '程序文件' 1 "程序目录不完整：$APP_DIR"
  fi

  if [[ -d "$DATA_DIR" && -w "$DATA_DIR" ]]; then
    check_item '数据目录' 0 "$DATA_DIR"
  else
    check_item '数据目录' 1 "不可写或不存在：$DATA_DIR"
  fi

  db_path="$DATA_DIR/labstock.sqlite"
  if [[ -f "$db_path" ]]; then
    check_item 'SQLite 数据库' 0 "$db_path"
  else
    check_item 'SQLite 数据库' 1 "找不到：$db_path"
  fi

  if [[ -f "$ENV_FILE" ]]; then
    check_item '环境文件' 0 "$ENV_FILE"
  else
    check_item '环境文件' 1 "找不到：$ENV_FILE"
  fi

  if [[ -x "$SCRIPT_PATH" ]]; then
    check_item '更新脚本' 0 "$SCRIPT_PATH"
  else
    check_item '更新脚本' 1 "当前脚本不可执行：$SCRIPT_PATH"
  fi

  node_version="$($NODE_BIN --version 2>/dev/null || true)"
  if [[ "$node_version" =~ ^v([0-9]+)\.([0-9]+)\. ]]; then
    if (( BASH_REMATCH[1] > 22 || (BASH_REMATCH[1] == 22 && BASH_REMATCH[2] >= 12) )); then
      check_item 'Node.js' 0 "$node_version"
    else
      check_item 'Node.js' 1 "$node_version（需要 >= v22.12.0）"
    fi
  else
    check_item 'Node.js' 1 '无法读取 node 版本'
  fi

  if [[ -d "$BACKUP_DIR" ]]; then
    latest_manifest="$(find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'openlabstock-database-*.sqlite.json' -o -name 'labstock-*.sqlite.json' \) -printf '%T@ %p\n' 2>/dev/null | sort -nr | sed 's/^[^ ]* //; 1q')"
    if [[ -n "$latest_manifest" ]]; then
      latest_backup_age="$(( $(date +%s) - $(stat -c %Y "$latest_manifest") ))"
      check_item '最近备份' 0 "$(basename "$latest_manifest")（${latest_backup_age}s 前）"
    else
      check_item '最近备份' 1 "备份目录为空：$BACKUP_DIR"
    fi
  else
    check_item '最近备份' 1 "备份目录不存在：$BACKUP_DIR"
  fi

  if command -v df >/dev/null 2>&1; then
    printf '\n磁盘空间：\n'
    df -h "$APP_DIR" "$DATA_DIR" 2>/dev/null | awk 'NR == 1 || !seen[$0]++'
  fi

  if (( failures > 0 )); then
    printf '\n检查未通过：%s 项。先修复失败项，再执行更新。\n' "$failures" >&2
    return 1
  fi
  printf '\n检查通过：可以安全执行备份或更新。\n'
}

backup_install() {
  require_service
  [[ -d "$APP_DIR" ]] || die "当前程序目录不存在：$APP_DIR"
  [[ -f "$APP_DIR/scripts/backup.mjs" ]] || die "当前程序目录缺少 scripts/backup.mjs"
  consistent_backup
  if latest_backup_manifest="$(find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'openlabstock-database-*.sqlite.json' -o -name 'labstock-*.sqlite.json' \) -printf '%T@ %p\n' 2>/dev/null | sort -nr | sed 's/^[^ ]* //; 1q')"; then
    [[ -n "$latest_backup_manifest" ]] && log "最新备份清单：$latest_backup_manifest"
  fi
}

prune_install() {
  local days="${1:-30}" confirm="${2:-}" candidate
  [[ "$days" =~ ^[0-9]+$ ]] || die 'prune 天数必须是非负整数'
  (( days >= 7 )) || die '为保留应急回滚窗口，prune 至少保留 7 天'
  [[ "$confirm" == --yes ]] || die "该操作会永久删除旧程序目录；确认后重新执行：$SCRIPT_NAME prune $days --yes"
  while IFS= read -r candidate; do
    [[ -n "$candidate" ]] || continue
    log "删除旧程序目录：$candidate"
    rm -rf -- "$candidate"
  done < <(find "$(dirname "$APP_DIR")" -mindepth 1 -maxdepth 1 -type d \( -name "$(basename "$APP_DIR")-previous-*" -o -name "$(basename "$APP_DIR")-failed-*" \) -mtime +"$days" -print)
}

usage() {
  cat <<EOF
用法：sudo $SCRIPT_NAME <命令> [参数]

命令：
  backup
      生成并校验一次 SQLite 一致性备份，不停止服务、不切换程序目录。
  update <生产包.tar.gz> [--sha256 HASH | --manifest 清单.txt]
      备份数据库，校验并解包生产包，切换程序；失败自动恢复旧目录。
      --manifest 会自动读取归档文件名、版本和 SHA-256。
  rollback [previous目录]
      切回最近的 previous 目录；失败自动恢复当前程序目录。
  status
      查看目录、版本、systemd 状态和健康检查。
  check-health
      只核对本机及配置的公网接口是否返回当前版本和发布来源。
  doctor
      检查服务、程序、数据、环境、Node.js 和最近备份是否就绪。
  prune <保留天数> --yes
      删除超过保留天数的 previous/failed 程序目录（不触碰数据库）。

默认目录是 /opt/openlabstock、/var/lib/openlabstock 和 openlabstock.service。
如果现有实例保留了旧服务名，脚本会根据 systemd 的 Node server.mjs、工作目录和环境文件自动发现；
也可以用 OPENLABSTOCK_APP_DIR、OPENLABSTOCK_SERVICE_NAME、OPENLABSTOCK_DATA_DIR、
OPENLABSTOCK_ENV_FILE、OPENLABSTOCK_BACKUP_DIR 显式指定，避免依赖自动发现。
EOF
}

command_name="${1:-}"
shift || true
case "$command_name" in
  update)
    package="${1:-}"
    shift || true
    [[ -n "$package" ]] || die 'update 需要生产包路径'
    hash=''
    manifest=''
    while (($#)); do
      case "$1" in
        --sha256) hash="${2:-}"; shift 2 || die '--sha256 需要哈希值' ;;
        --sha256=*) hash="${1#*=}"; shift ;;
        --manifest) manifest="${2:-}"; shift 2 || die '--manifest 需要清单路径' ;;
        --manifest=*) manifest="${1#*=}"; shift ;;
        *) die "未知参数：$1" ;;
      esac
    done
    update_install "$package" "$hash" "$manifest"
    ;;
  rollback)
    [[ $# -le 1 ]] || die 'rollback 最多接受一个目录参数'
    rollback_install "${1:-}"
    ;;
  status)
    [[ $# -eq 0 ]] || die 'status 不接受参数'
    status_install
    ;;
  check-health)
    [[ $# -eq 0 ]] || die 'check-health 不接受参数'
    require_service
    check_installed_health
    ;;
  doctor)
    [[ $# -eq 0 ]] || die 'doctor 不接受参数'
    doctor_install
    ;;
  backup)
    [[ $# -eq 0 ]] || die 'backup 不接受参数'
    backup_install
    ;;
  prune)
    [[ $# -le 2 ]] || die 'prune 用法：prune <保留天数> --yes'
    prune_install "${1:-30}" "${2:-}"
    ;;
  -h|--help|help|'')
    usage
    ;;
  *)
    usage
    exit 1
    ;;
esac

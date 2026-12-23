#!/usr/bin/env bash
set -Eeuo pipefail

# Safe first-install helper for one OpenLabStock systemd instance.
# Runtime data is kept outside the application directory.

SCRIPT_NAME="$(basename "$0")"
APP_DIR="${OPENLABSTOCK_APP_DIR:-/opt/openlabstock}"
DATA_DIR="${OPENLABSTOCK_DATA_DIR:-/var/lib/openlabstock}"
ENV_FILE="${OPENLABSTOCK_ENV_FILE:-/etc/openlabstock/openlabstock.env}"
SERVICE_NAME="${OPENLABSTOCK_SERVICE_NAME:-openlabstock}"
BACKUP_DIR="${OPENLABSTOCK_BACKUP_DIR:-}"
SYSTEM_USER="${OPENLABSTOCK_SYSTEM_USER:-openlabstock}"
SYSTEM_GROUP="${OPENLABSTOCK_SYSTEM_GROUP:-openlabstock}"
NODE_BIN="${OPENLABSTOCK_NODE_BIN:-$(command -v node || true)}"
INSTANCE_ID="${OPENLABSTOCK_INSTANCE_ID:-}"
PORT="${OPENLABSTOCK_PORT:-4388}"
LOCK_FILE="${OPENLABSTOCK_LOCK_FILE:-}"
UPDATE_SCRIPT="${OPENLABSTOCK_UPDATE_SCRIPT:-}"

die() { printf '错误：%s\n' "$*" >&2; exit 1; }
log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S%z')" "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || die "缺少命令：$1"; }

[[ "$(id -u)" == 0 ]] || die '首次安装需要 root 或 sudo。'
for command_name in systemctl curl sha256sum tar awk grep sed install mktemp find stat getent readlink groupadd useradd id od journalctl tr sleep rm chmod chown date; do need "$command_name"; done
[[ -x "$NODE_BIN" ]] || die '找不到 Node.js。请先安装 Node.js >= 22.12.0。'

PACKAGE=''
MANIFEST=''
INITIAL_PASSWORD="${OPENLABSTOCK_INITIAL_ADMIN_PASSWORD:-}"
PUBLIC_HEALTH_URL=''

usage() {
  cat <<EOF
用法：sudo $SCRIPT_NAME --package 生产包.tar.gz --manifest 发布清单.txt [选项]

首次安装使用默认目录：
  程序：$APP_DIR
  数据：$DATA_DIR
  环境：$ENV_FILE
  服务：$SERVICE_NAME.service

选项：
  --package PATH                 已下载并准备校验的生产包
  --manifest PATH                与生产包同版本的 manifest
  --initial-admin-password TEXT  首次管理员密码；不提供时自动生成一次
  --instance-id ID               稳定的非秘密实例标识；不提供时自动生成
  --app-dir PATH                 程序目录（默认 /opt/openlabstock）
  --data-dir PATH                数据目录（默认 /var/lib/openlabstock）
  --env-file PATH                环境文件（默认 /etc/openlabstock/openlabstock.env）
  --backup-dir PATH              备份目录（默认 DATA_DIR/backups）
  --service-name NAME            systemd 服务名（默认 openlabstock）
  --system-user NAME             服务系统账号（默认 openlabstock）
  --system-group NAME            服务系统组（默认 openlabstock）
  --port PORT                    本实例监听端口（默认 4388）
  --lock-file PATH               本实例更新锁（默认按服务名隔离）
  --update-script PATH           本实例更新入口（默认按服务名隔离）
  --public-health-url URL        安装后额外检查公网 HTTPS 健康地址
  -h, --help                     显示帮助

已有实例请使用 update-openlabstock.sh update，不要重复运行首次安装。
EOF
}

while (($#)); do
  case "$1" in
    --package) PACKAGE="${2:-}"; shift 2 || die '--package 需要路径' ;;
    --package=*) PACKAGE="${1#*=}"; shift ;;
    --manifest) MANIFEST="${2:-}"; shift 2 || die '--manifest 需要路径' ;;
    --manifest=*) MANIFEST="${1#*=}"; shift ;;
    --initial-admin-password) INITIAL_PASSWORD="${2:-}"; shift 2 || die '--initial-admin-password 需要值' ;;
    --initial-admin-password=*) INITIAL_PASSWORD="${1#*=}"; shift ;;
    --instance-id) INSTANCE_ID="${2:-}"; shift 2 || die '--instance-id 需要值' ;;
    --instance-id=*) INSTANCE_ID="${1#*=}"; shift ;;
    --app-dir) APP_DIR="${2:-}"; shift 2 || die '--app-dir 需要路径' ;;
    --app-dir=*) APP_DIR="${1#*=}"; shift ;;
    --data-dir) DATA_DIR="${2:-}"; shift 2 || die '--data-dir 需要路径' ;;
    --data-dir=*) DATA_DIR="${1#*=}"; shift ;;
    --env-file) ENV_FILE="${2:-}"; shift 2 || die '--env-file 需要路径' ;;
    --env-file=*) ENV_FILE="${1#*=}"; shift ;;
    --backup-dir) BACKUP_DIR="${2:-}"; shift 2 || die '--backup-dir 需要路径' ;;
    --backup-dir=*) BACKUP_DIR="${1#*=}"; shift ;;
    --service-name) SERVICE_NAME="${2:-}"; shift 2 || die '--service-name 需要名称' ;;
    --service-name=*) SERVICE_NAME="${1#*=}"; shift ;;
    --system-user) SYSTEM_USER="${2:-}"; shift 2 || die '--system-user 需要名称' ;;
    --system-user=*) SYSTEM_USER="${1#*=}"; shift ;;
    --system-group) SYSTEM_GROUP="${2:-}"; shift 2 || die '--system-group 需要名称' ;;
    --system-group=*) SYSTEM_GROUP="${1#*=}"; shift ;;
    --port) PORT="${2:-}"; shift 2 || die '--port 需要数字' ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --lock-file) LOCK_FILE="${2:-}"; shift 2 || die '--lock-file 需要路径' ;;
    --lock-file=*) LOCK_FILE="${1#*=}"; shift ;;
    --update-script) UPDATE_SCRIPT="${2:-}"; shift 2 || die '--update-script 需要路径' ;;
    --update-script=*) UPDATE_SCRIPT="${1#*=}"; shift ;;
    --public-health-url) PUBLIC_HEALTH_URL="${2:-}"; shift 2 || die '--public-health-url 需要 URL' ;;
    --public-health-url=*) PUBLIC_HEALTH_URL="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1" ;;
  esac
done

# Resolve the default after --data-dir, regardless of option order.
BACKUP_DIR="${BACKUP_DIR:-$DATA_DIR/backups}"
[[ -n "$PACKAGE" && -f "$PACKAGE" ]] || die '请提供存在的 --package 生产包路径'
[[ -n "$MANIFEST" && -f "$MANIFEST" ]] || die '请提供存在的 --manifest 清单路径'
[[ "$SERVICE_NAME" =~ ^[A-Za-z0-9_.@-]+$ ]] || die '服务名包含不安全字符'
[[ "$SYSTEM_USER" =~ ^[A-Za-z_][A-Za-z0-9_.@-]*$ ]] || die '系统账号包含不安全字符'
[[ "$SYSTEM_GROUP" =~ ^[A-Za-z_][A-Za-z0-9_.@-]*$ ]] || die '系统组包含不安全字符'
[[ "$APP_DIR" =~ ^/[A-Za-z0-9._/@-]+$ ]] || die '程序目录必须是不含空格和 shell 字符的绝对路径'
[[ "$DATA_DIR" =~ ^/[A-Za-z0-9._/@-]+$ ]] || die '数据目录必须是不含空格和 shell 字符的绝对路径'
[[ "$ENV_FILE" =~ ^/[A-Za-z0-9._/@-]+$ ]] || die '环境文件必须是不含空格和 shell 字符的绝对路径'
[[ "$BACKUP_DIR" =~ ^/[A-Za-z0-9._/@-]+$ ]] || die '备份目录必须是不含空格和 shell 字符的绝对路径'
[[ "$PORT" =~ ^[0-9]+$ ]] || die '端口必须是数字'
(( PORT >= 1 && PORT <= 65535 )) || die '端口必须在 1-65535 范围内'
if [[ -z "$LOCK_FILE" ]]; then LOCK_FILE="/run/lock/${SERVICE_NAME}-update.lock"; fi
if [[ -z "$UPDATE_SCRIPT" ]]; then
  if [[ "$SERVICE_NAME" == openlabstock ]]; then UPDATE_SCRIPT='/usr/local/sbin/openlabstock-update';
  else UPDATE_SCRIPT="/usr/local/sbin/${SERVICE_NAME}-update"; fi
fi
[[ "$LOCK_FILE" =~ ^/[A-Za-z0-9._/@-]+$ ]] || die '更新锁必须是不含空格和 shell 字符的绝对路径'
[[ "$UPDATE_SCRIPT" =~ ^/[A-Za-z0-9._/@-]+$ ]] || die '更新入口必须是不含空格和 shell 字符的绝对路径'
[[ "$PUBLIC_HEALTH_URL" == '' || "$PUBLIC_HEALTH_URL" =~ ^https://[A-Za-z0-9._:/-]+$ ]] || die '公网健康地址必须是 HTTPS URL'
if [[ -n "$INSTANCE_ID" && ! "$INSTANCE_ID" =~ ^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$ ]]; then
  die '实例标识必须是 1-64 位小写字母、数字或短横线，且不能以短横线开头或结尾'
fi

if systemctl cat "$SERVICE_NAME" >/dev/null 2>&1 || [[ -e "$APP_DIR" ]]; then
  die "检测到已有实例，请使用更新脚本：$APP_DIR"
fi

PACKAGE="$(readlink -f "$PACKAGE")"
MANIFEST="$(readlink -f "$MANIFEST")"
PACKAGE_NAME="$(basename "$PACKAGE")"
[[ "$PACKAGE_NAME" =~ ^OpenLabStock-production-[0-9]{8}-r[1-9][0-9]*\.tar\.gz$ ]] || die '生产包名称必须是 OpenLabStock-production-YYYYMMDD-rN.tar.gz'

manifest_field() { awk -F': ' -v key="$1" '$1 == key { print substr($0, length(key) + 3); exit }' "$MANIFEST"; }
validate_release_version() {
  local value="$1" year month day revision expected normalized
  [[ "$value" =~ ^([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,2})-r([0-9]+)$ ]] || die "manifest 的 version 无效：$value"
  year="${BASH_REMATCH[1]}"; month="${BASH_REMATCH[2]}"; day="${BASH_REMATCH[3]}"; revision="${BASH_REMATCH[4]}"
  (( 10#$revision >= 1 )) || die "manifest 的 revision 无效：$value"
  normalized="$(date -u -d "$year-$month-$day" +%Y-%m-%d 2>/dev/null || true)"
  printf -v expected '%04d-%02d-%02d' "$((10#$year))" "$((10#$month))" "$((10#$day))"
  [[ -n "$normalized" && "$normalized" == "$expected" ]] || die "manifest 的日期无效：$value"
}
EXPECTED_HASH="$(manifest_field sha256)"
MANIFEST_VERSION="$(manifest_field version)"
MANIFEST_RELEASE="$(manifest_field release)"
MANIFEST_ARCHIVE="$(basename "$(manifest_field archive)")"
[[ "$EXPECTED_HASH" =~ ^[A-Fa-f0-9]{64}$ ]] || die 'manifest 的 sha256 无效'
[[ "$MANIFEST_ARCHIVE" == "$PACKAGE_NAME" ]] || die "manifest 的 archive 与生产包不一致：$MANIFEST_ARCHIVE != $PACKAGE_NAME"
validate_release_version "$MANIFEST_VERSION"
[[ "$MANIFEST_RELEASE" =~ ^[0-9]{8}-r[1-9][0-9]*$ ]] || die 'manifest 的 release 无效'
if [[ "$MANIFEST_VERSION" =~ ^([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,2})-r([0-9]+)$ ]]; then
  expected_release="${BASH_REMATCH[1]}$(printf '%02d' "$((10#${BASH_REMATCH[2]}))")$(printf '%02d' "$((10#${BASH_REMATCH[3]}))")-r${BASH_REMATCH[4]}"
else
  die 'manifest 的 version 无效'
fi
[[ "$MANIFEST_RELEASE" == "$expected_release" ]] || die "manifest 的 release 与 version 不一致：$MANIFEST_RELEASE != $expected_release"
ACTUAL_HASH="$(sha256sum "$PACKAGE" | awk '{print toupper($1)}')"
[[ "$ACTUAL_HASH" == "$(printf '%s' "$EXPECTED_HASH" | tr '[:lower:]' '[:upper:]')" ]] || die "SHA-256 不匹配：实际为 $ACTUAL_HASH"
log "SHA-256 校验通过：$ACTUAL_HASH"

validate_archive() {
  local entry required listing
  listing="$(tar -tvzf "$PACKAGE")" || die '生产包不是有效的 gzip tar'
  if printf '%s\n' "$listing" | awk 'substr($0, 1, 1) != "-" && substr($0, 1, 1) != "d" { found = 1 } END { exit found ? 0 : 1 }'; then
    die '生产包只能包含普通文件和目录，不能包含链接或特殊文件'
  fi
  tar -tzf "$PACKAGE" >/dev/null || die '无法读取生产包文件清单'
  while IFS= read -r entry; do
    [[ -n "$entry" ]] || continue
    [[ "$entry" != /* && "$entry" != *'../'* && "$entry" != '..'* ]] || die "生产包包含危险路径：$entry"
    [[ "$entry" != *.sqlite && "$entry" != *.sqlite-* && "$entry" != *.log ]] || die "生产包不应包含数据库或日志：$entry"
  done < <(tar -tzf "$PACKAGE")
  for required in package.json server.mjs storage.mjs password.mjs dist/index.html scripts/backup.mjs scripts/instance-agent.mjs scripts/instance-registry.mjs scripts/reset-owner-password.mjs LICENSE NOTICE THIRD_PARTY_NOTICES.md README.md DEPLOYMENT.md AGENTS.md deploy/openlabstock.service deploy/systemd/install-openlabstock.sh deploy/systemd/update-openlabstock.sh deploy/systemd/openlabstock-backup.service deploy/systemd/openlabstock-backup.timer; do
    tar -tzf "$PACKAGE" | grep -Fx "$required" >/dev/null || die "生产包缺少必需文件：$required"
  done
}
validate_archive

CURRENT_VERSION="$(tar -xOzf "$PACKAGE" package.json | "$NODE_BIN" -e 'let data=""; process.stdin.on("data", c => data += c); process.stdin.on("end", () => { const p=JSON.parse(data); process.stdout.write(String(p.version ?? "")); });')"
[[ "$CURRENT_VERSION" == "$MANIFEST_VERSION" ]] || die "package.json 版本与 manifest 不一致：$CURRENT_VERSION != $MANIFEST_VERSION"
tar -xOzf "$PACKAGE" server.mjs | "$NODE_BIN" --input-type=module --check - >/dev/null || die 'server.mjs 语法检查失败'

if ! getent group "$SYSTEM_GROUP" >/dev/null 2>&1; then groupadd --system "$SYSTEM_GROUP"; fi
if ! id "$SYSTEM_USER" >/dev/null 2>&1; then useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin --gid "$SYSTEM_GROUP" "$SYSTEM_USER"; fi
install -d -o root -g root -m 755 "$(dirname "$ENV_FILE")" "$(dirname "$APP_DIR")"
install -d -o "$SYSTEM_USER" -g "$SYSTEM_GROUP" -m 700 "$DATA_DIR" "$BACKUP_DIR"

GENERATED_PASSWORD=0
if [[ -f "$ENV_FILE" ]]; then
  existing_instance_id="$(sed -n 's/^INSTANCE_ID=//p' "$ENV_FILE" | tail -n 1 | sed -e 's/^"//' -e 's/"$//')"
  [[ -n "$existing_instance_id" ]] || die "现有环境文件缺少 INSTANCE_ID：$ENV_FILE"
  [[ "$existing_instance_id" =~ ^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$ ]] || die "现有环境文件中的 INSTANCE_ID 无效：$existing_instance_id"
  if [[ -n "$INSTANCE_ID" && "$INSTANCE_ID" != "$existing_instance_id" ]]; then
    die "现有环境文件的 INSTANCE_ID 与 --instance-id 不一致：$existing_instance_id != $INSTANCE_ID"
  fi
  INSTANCE_ID="$existing_instance_id"
else
  if [[ -z "$INSTANCE_ID" ]]; then
    INSTANCE_ID="openlabstock-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
  fi
fi
if [[ ! -f "$ENV_FILE" ]]; then
  if [[ -z "$INITIAL_PASSWORD" && -t 0 ]]; then
    read -r -s -p '首次系统所有者密码（直接回车则自动生成）：' INITIAL_PASSWORD
    printf '\n'
  fi
  if [[ -z "$INITIAL_PASSWORD" ]]; then
    INITIAL_PASSWORD="$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
    GENERATED_PASSWORD=1
  fi
  [[ "$INITIAL_PASSWORD" != *$'\n'* && "$INITIAL_PASSWORD" != *$'\r'* ]] || die '初始密码不能包含换行'
  ESCAPED_PASSWORD="${INITIAL_PASSWORD//\\/\\\\}"
  ESCAPED_PASSWORD="${ESCAPED_PASSWORD//\"/\\\"}"
  cat >"$ENV_FILE" <<EOF
NODE_ENV=production
HOST=127.0.0.1
PORT=$PORT
DATA_DIR=$DATA_DIR
BACKUP_DIR=$BACKUP_DIR
INSTANCE_ID=$INSTANCE_ID
OPENLABSTOCK_LOCK_FILE=$LOCK_FILE
TRUST_PROXY=1
COOKIE_SECURE=1
SESSION_MAX_AGE_DAYS=15
SQLITE_BUSY_TIMEOUT_MS=10000
DATABASE_UPLOAD_MAX_BYTES=104857600
HTTP_REQUEST_TIMEOUT_MS=300000
HTTP_HEADERS_TIMEOUT_MS=60000
HTTP_KEEP_ALIVE_TIMEOUT_MS=5000
INITIAL_ADMIN_PASSWORD="$ESCAPED_PASSWORD"
EOF
  chmod 640 "$ENV_FILE"
  chown root:"$SYSTEM_GROUP" "$ENV_FILE"
fi

STAGING="$(mktemp -d "$(dirname "$APP_DIR")/.${SERVICE_NAME}-install.XXXXXX")"
trap '[[ -z "$STAGING" ]] || rm -rf -- "$STAGING"' EXIT
tar -xzf "$PACKAGE" -C "$STAGING" --no-same-owner
chown -R root:root "$STAGING"
chmod -R a+rX "$STAGING"
mv "$STAGING" "$APP_DIR"
STAGING=''

SERVICE_FILE="$(mktemp "/tmp/${SERVICE_NAME}.service.XXXXXX")"
sed -e "s#/opt/openlabstock#$APP_DIR#g" \
    -e "s#/var/lib/openlabstock#$DATA_DIR#g" \
    -e "s#/etc/openlabstock/openlabstock.env#$ENV_FILE#g" \
    -e "s#/usr/bin/node#$NODE_BIN#g" \
    -e "s#User=openlabstock#User=$SYSTEM_USER#g" \
    -e "s#Group=openlabstock#Group=$SYSTEM_GROUP#g" \
    "$APP_DIR/deploy/openlabstock.service" >"$SERVICE_FILE"
install -o root -g root -m 644 "$SERVICE_FILE" "/etc/systemd/system/$SERVICE_NAME.service"
rm -f -- "$SERVICE_FILE"

BACKUP_SERVICE_NAME="${SERVICE_NAME}-backup"
BACKUP_SERVICE_FILE="$(mktemp "/tmp/${BACKUP_SERVICE_NAME}.service.XXXXXX")"
sed -e "s#Requires=openlabstock.service#Requires=${SERVICE_NAME}.service#g" \
    -e "s#After=openlabstock.service#After=${SERVICE_NAME}.service#g" \
    -e "s#/opt/openlabstock#$APP_DIR#g" \
    -e "s#/var/lib/openlabstock#$DATA_DIR#g" \
    -e "s#/etc/openlabstock/openlabstock.env#$ENV_FILE#g" \
    -e "s#/usr/bin/node#$NODE_BIN#g" \
    -e "s#User=openlabstock#User=$SYSTEM_USER#g" \
    -e "s#Group=openlabstock#Group=$SYSTEM_GROUP#g" \
    "$APP_DIR/deploy/systemd/openlabstock-backup.service" >"$BACKUP_SERVICE_FILE"
install -o root -g root -m 644 "$BACKUP_SERVICE_FILE" "/etc/systemd/system/${BACKUP_SERVICE_NAME}.service"
rm -f -- "$BACKUP_SERVICE_FILE"
BACKUP_TIMER_FILE="$(mktemp "/tmp/${BACKUP_SERVICE_NAME}.timer.XXXXXX")"
sed -e "s#Unit=openlabstock-backup.service#Unit=${BACKUP_SERVICE_NAME}.service#g" \
    "$APP_DIR/deploy/systemd/openlabstock-backup.timer" >"$BACKUP_TIMER_FILE"
install -o root -g root -m 644 "$BACKUP_TIMER_FILE" "/etc/systemd/system/${BACKUP_SERVICE_NAME}.timer"
rm -f -- "$BACKUP_TIMER_FILE"
install -d -o root -g root -m 755 "$(dirname "$UPDATE_SCRIPT")" "$(dirname "$LOCK_FILE")"
cat >"$UPDATE_SCRIPT" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
export OPENLABSTOCK_APP_DIR="$APP_DIR"
export OPENLABSTOCK_SERVICE_NAME="$SERVICE_NAME"
export OPENLABSTOCK_DATA_DIR="$DATA_DIR"
export OPENLABSTOCK_ENV_FILE="$ENV_FILE"
export OPENLABSTOCK_BACKUP_DIR="$BACKUP_DIR"
export OPENLABSTOCK_LOCK_FILE="$LOCK_FILE"
export OPENLABSTOCK_PORT="$PORT"
exec /bin/bash "$APP_DIR/deploy/systemd/update-openlabstock.sh" "\$@"
EOF
chown root:root "$UPDATE_SCRIPT"
chmod 755 "$UPDATE_SCRIPT"

systemctl daemon-reload
systemctl enable "$SERVICE_NAME.service" >/dev/null
systemctl start "$SERVICE_NAME.service"
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
for ((attempt=1; attempt<=30; attempt++)); do
  if body="$(curl --silent --show-error --fail --max-time 3 "$HEALTH_URL" 2>/dev/null)" && "$NODE_BIN" -e 'const p=JSON.parse(process.argv[1]); if (p.ok !== true || p.version !== process.argv[2]) process.exit(1)' "$body" "$CURRENT_VERSION"; then
    if ! OPENLABSTOCK_HEALTH_URL="$HEALTH_URL" OPENLABSTOCK_PUBLIC_HEALTH_URL="$PUBLIC_HEALTH_URL" \
      OPENLABSTOCK_NODE_BIN="$NODE_BIN" bash "$UPDATE_SCRIPT" check-health; then
      die "服务已安装，但发布健康检查未通过。修正本机服务或 HTTPS 代理后，请重查健康状态；服务器管理员可在 $ENV_FILE 中查看尚未更换的初始密码。"
    fi
    log "安装完成，健康检查通过：$CURRENT_VERSION"
    if (( GENERATED_PASSWORD )); then
      printf '\n首次系统所有者密码（只显示这一次）：%s\n' "$INITIAL_PASSWORD"
      printf '登录后请立即修改密码，并从 %s 删除 INITIAL_ADMIN_PASSWORD。\n' "$ENV_FILE"
    fi
    printf '\n后续操作：\n  状态：sudo %s doctor\n  备份：sudo %s backup\n  更新：sudo %s update <包.tar.gz> --manifest <清单.txt>\n  启用每日备份：sudo systemctl enable --now %s.timer\n' "$UPDATE_SCRIPT" "$UPDATE_SCRIPT" "$UPDATE_SCRIPT" "$BACKUP_SERVICE_NAME"
    exit 0
  fi
  sleep 1
done
systemctl status "$SERVICE_NAME" --no-pager >&2 || true
journalctl -u "$SERVICE_NAME" -n 80 --no-pager >&2 || true
die '服务启动或健康检查失败；程序目录和日志已保留，请先排查后再重试。'

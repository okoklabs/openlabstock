#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
COMPOSE_FILE="$ROOT_DIR/compose.yaml"
ENV_FILE="$ROOT_DIR/.env"
ENV_EXAMPLE="$ROOT_DIR/.env.docker.example"
EXPORT_DIR="$ROOT_DIR/backup-exports"

die() {
  printf '错误：%s\n' "$*" >&2
  exit 1
}

need_docker() {
  command -v docker >/dev/null 2>&1 || die '未安装 Docker Engine。请先按 Docker 官方 Ubuntu 文档安装 Engine 与 Compose 插件。'
  docker compose version >/dev/null 2>&1 || die '缺少 Docker Compose v2 插件。'
  docker info >/dev/null 2>&1 || die '当前账号无法连接 Docker；请使用有权限的维护账号。'
}

need_env() {
  [[ -f "$ENV_FILE" ]] || die '缺少 .env。首次部署请运行：bash deploy/docker/openlabstock.sh init'
}

compose() {
  docker compose --project-directory "$ROOT_DIR" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

replace_env() {
  local key="$1" value="$2" second_key="${3:-}" second_value="${4:-}" temporary
  temporary="$(mktemp "$ENV_FILE.XXXXXX")" || return 1
  if ! awk -v key="$key" -v value="$value" -v second_key="$second_key" -v second_value="$second_value" '
    index($0, key "=") == 1 || (second_key != "" && index($0, second_key "=") == 1) { next }
    { print }
    END { print key "=" value; if (second_key != "") print second_key "=" second_value }
  ' "$ENV_FILE" > "$temporary" || ! chmod 600 "$temporary" || ! mv "$temporary" "$ENV_FILE"; then
    rm -f -- "$temporary"
    return 1
  fi
}

generated_password() {
  od -An -N16 -tx1 /dev/urandom | tr -d ' \n'
}

generated_instance_id() {
  printf 'openlabstock-%s' "$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
}

validate_instance_id() {
  [[ "$1" =~ ^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$ ]] || die 'INSTANCE_ID 必须是 1-64 位小写字母、数字或短横线，且不能以短横线开头或结尾。'
}

package_version() {
  local version
  version="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$ROOT_DIR/package.json" | head -n 1)"
  [[ -n "$version" ]] || die '无法从 package.json 读取应用版本。'
  printf '%s' "$version"
}

release_tag() {
  local version year month day revision normalized expected
  version="$(package_version)"
  [[ "$version" =~ ^([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,2})-r([0-9]+)$ ]] || die "package.json 版本格式无效：$version"
  year="${BASH_REMATCH[1]}"; month="${BASH_REMATCH[2]}"; day="${BASH_REMATCH[3]}"; revision="${BASH_REMATCH[4]}"
  normalized="$(date -u -d "$year-$month-$day" +%Y-%m-%d 2>/dev/null || true)"
  printf -v expected '%04d-%02d-%02d' "$((10#$year))" "$((10#$month))" "$((10#$day))"
  [[ "$revision" =~ ^[1-9][0-9]*$ && -n "$normalized" && "$normalized" == "$expected" ]] || die "package.json 版本日期或 revision 无效：$version"
  printf '%s%02d%02d-r%s' "$year" "$((10#$month))" "$((10#$day))" "$revision"
}

health() {
  compose exec -T app node -e "fetch('http://127.0.0.1:4388/api/health').then(async r=>{console.log(await r.text());if(!r.ok)process.exit(1)}).catch(e=>{console.error(e);process.exit(1)})"
}

build_image() {
  local build_pull="${OPENLABSTOCK_BUILD_PULL:-}"
  if [[ -z "$build_pull" && -f "$ENV_FILE" ]]; then
    build_pull="$(awk -F= '$1 == "OPENLABSTOCK_BUILD_PULL" { print substr($0, index($0, "=") + 1) }' "$ENV_FILE" | tail -n 1)"
  fi
  case "${build_pull:-1}" in
    1|true|TRUE|yes|YES) compose build --pull ;;
    0|false|FALSE|no|NO) compose build ;;
    *) die 'OPENLABSTOCK_BUILD_PULL 只能是 1、0、true、false、yes 或 no。' ;;
  esac
}

backup() {
  need_env
  compose exec -T app node scripts/backup.mjs
  local latest
  latest="$(compose exec -T app sh -lc 'ls -1t /var/backups/openlabstock/openlabstock-database-*.sqlite /var/backups/openlabstock/labstock-*.sqlite 2>/dev/null | head -n 1' | tr -d '\r')"
  [[ -n "$latest" ]] || die '容器内没有找到刚生成的备份。'
  compose exec -T app test -f "${latest}.json" || die '容器内没有找到备份校验清单。'
  install -d -m 700 "$EXPORT_DIR"
  compose cp "app:$latest" "$EXPORT_DIR/"
  compose cp "app:${latest}.json" "$EXPORT_DIR/"
  printf '已额外导出到宿主机：%s/%s 和对应校验清单\n' "$EXPORT_DIR" "$(basename "$latest")"
}

init_install() {
  [[ ! -e "$ENV_FILE" ]] || die '.env 已存在。已有部署请使用 up 或 update，不要重复初始化。'
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet openlabstock 2>/dev/null; then
    die '检测到原生 openlabstock.service 正在运行。请先做一致性备份并按 Docker 文档完成迁移，不能让两套服务同时写库。'
  fi

  cp "$ENV_EXAMPLE" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  local password
  password="$(generated_password)"
  local instance_id="${OPENLABSTOCK_INSTANCE_ID:-$(generated_instance_id)}"
  validate_instance_id "$instance_id"
  replace_env INITIAL_ADMIN_PASSWORD "$password"
  replace_env INSTANCE_ID "$instance_id"
  replace_env OPENLABSTOCK_IMAGE_VERSION "$(package_version)" OPENLABSTOCK_IMAGE_TAG "$(release_tag)"

  compose config --quiet
  build_image
  if ! compose up -d --wait; then
    compose logs --tail=100 app >&2 || true
    die '首次启动失败；数据卷不会被自动删除。'
  fi

  # The password is needed only to hash the initial owner account. Recreate the
  # container without the plaintext secret once the database exists.
  replace_env INITIAL_ADMIN_PASSWORD ''
  compose up -d --force-recreate --wait
  health
  printf '\n首次部署完成。\n登录账号：admin\n初始密码：%s\n请登录后立即修改，并妥善保存系统所有者账号。\n' "$password"
}

rollback_tag() {
  local project fingerprint
  project="$(compose config | awk '/^name:/ { gsub(/"/, "", $2); print $2 }')" || return 1
  [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || return 1
  fingerprint="$(printf '%s' "$project" | sha256sum)" || return 1
  printf 'rollback-%s' "${fingerprint:0:20}"
}

save_rollback_image() (
  local image_id="$1" tag="$2" archive temporary
  archive="$EXPORT_DIR/$tag.tar.gz"
  install -d -m 700 "$EXPORT_DIR" || return 1
  temporary="$(mktemp "$EXPORT_DIR/.docker-rollback.XXXXXX")" || return 1
  trap 'rm -f -- "$temporary" "$temporary.sha256"' EXIT
  docker image tag "$image_id" "openlabstock:$tag" || return 1
  docker image save "openlabstock:$tag" | gzip -1 > "$temporary" || return 1
  sha256sum < "$temporary" > "$temporary.sha256" || return 1
  mv "$temporary" "$archive" && mv "$temporary.sha256" "$archive.sha256" || return 1
  printf '已保留更新前的镜像及校验文件：%s\n' "$archive"
)

update_install() {
  need_env
  local version tag current image_id previous_tag
  version="$(package_version)"
  tag="$(release_tag)"
  current="$(compose ps -q app)"
  [[ -n "$current" && "$current" != *$'\n'* ]] || die '升级前必须有一个运行中的 app 容器。'
  image_id="$(docker inspect --format '{{.Image}}' "$current")"
  previous_tag="$(rollback_tag)" || die '无法确认当前 Compose 项目，已取消升级。'
  backup
  save_rollback_image "$image_id" "$previous_tag" || die '无法保存更新前的镜像，已取消升级；请检查宿主机剩余空间。'
  if ! OPENLABSTOCK_IMAGE_VERSION="$version" OPENLABSTOCK_IMAGE_TAG="$tag" build_image; then
    die '新镜像构建失败；旧容器仍保持运行，未切换版本。'
  fi
  replace_env OPENLABSTOCK_IMAGE_TAG "$tag" OPENLABSTOCK_IMAGE_VERSION "$version" || die '无法写入新版本配置；旧容器仍保持运行。'
  if ! compose up -d --no-build --pull never --wait || ! health; then
    compose logs --tail=100 app >&2 || true
    if rollback_install; then
      die '新版本未通过健康检查，已自动恢复更新前镜像。数据库备份仍保留。'
    fi
    die '新版本未通过健康检查，自动恢复失败；请立即运行：bash deploy/docker/openlabstock.sh rollback'
  fi
}

rollback_install() {
  need_env
  local tag archive version
  tag="$(rollback_tag)" || return 1
  archive="$EXPORT_DIR/$tag.tar.gz"
  if [[ ! -s "$archive" || ! -s "$archive.sha256" ]] || ! sha256sum --check --status "$archive.sha256" < "$archive"; then
    printf '找不到可校验的回退镜像：%s。请找回该项目的镜像归档和校验文件。\n' "$archive" >&2
    return 1
  fi
  docker image load --input "$archive" || return 1
  version="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "openlabstock:$tag")" || return 1
  [[ "$version" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || return 1
  replace_env OPENLABSTOCK_IMAGE_TAG "$tag" OPENLABSTOCK_IMAGE_VERSION "$version" || return 1
  compose up -d --force-recreate --no-build --pull never --wait || return 1
  health
}

usage() {
  cat <<'EOF'
用法：bash deploy/docker/openlabstock.sh <命令>

  init      首次部署：生成所有者密码、构建、启动并清除明文初始化密码
  up        启动现有部署并等待健康检查
  update    备份数据库和旧镜像，再构建和切换
  backup    生成一致性备份，并复制一份到 ./backup-exports
  rollback  校验并导入当前项目的镜像归档，不联网构建或拉取
  status    查看容器、健康状态与版本
  logs      持续查看应用日志
  down      停止容器；不会删除数据库卷或备份卷
  smoke     使用独立临时卷执行 Docker 端到端验收，不接触正式数据
EOF
}

if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then return 0; fi
# This entry point manages the two image fields in .env.
unset OPENLABSTOCK_IMAGE_TAG OPENLABSTOCK_IMAGE_VERSION
need_docker
case "${1:-}" in
  init) init_install ;;
  up) need_env; compose up -d --no-build --pull never --wait; health ;;
  update) update_install ;;
  backup) backup ;;
  rollback) rollback_install ;;
  status) need_env; compose ps; health ;;
  logs) need_env; compose logs -f --tail=100 app ;;
  down) need_env; compose down ;;
  smoke) bash "$SCRIPT_DIR/smoke-test.sh" ;;
  *) usage; exit 1 ;;
esac

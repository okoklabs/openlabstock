# OpenLabStock Docker 部署

该方案面向一台 Linux 服务器、一个 OpenLabStock 应用实例和本地 SQLite。Docker 负责应用进程、权限、健康检查和持久卷；宿主机上的 Caddy 或等效反向代理负责域名与 HTTPS。

## 设计边界

- 默认只映射 `127.0.0.1:4388`，不占用 `80/443`，不会覆盖宿主机已有的 Caddy 站点配置。
- 使用默认 Compose 项目名时，数据库与备份分别保存在 Docker 命名卷 `openlabstock_openlabstock_data`、`openlabstock_openlabstock_backups`，重建容器不会删除数据。
- 只有一个 `app` 服务，不允许用 `--scale` 启动多个写实例。网页数据库恢复前也不能有第二个进程连接 SQLite。
- 镜像使用固定 release id 标签，例如 `openlabstock:20260919-r1`；`latest` 不作为生产部署标签。初始化和更新脚本会从 `package.json` 自动写入对应标签。
- 容器使用 Node 官方 Debian slim 镜像、非 root `node` 用户、只读根文件系统、`init`、健康检查、能力清空和日志轮转。
- `down` 命令不会带 `--volumes`。不要执行 `docker compose down -v`，它会删除库存数据库卷。

## 首次安装

服务器先按 Docker 官方文档安装 Docker Engine 与 Compose v2 插件。用联网笔记本试用时，也可以在本地 Linux 的 Docker 环境运行。默认地址 `http://127.0.0.1:4388/` 只有运行 Docker 的机器可访问。要给同学提供登录入口，请为实例配置下方的 HTTPS 反向代理。

从 [GitHub Releases](https://github.com/okoklabs/openlabstock/releases) 的 Assets 下载 `OpenLabStock-production-*.tar.gz` 和同版本的 `.manifest.txt`。用 `sha256sum` 核对压缩包摘要与清单中的 `sha256:` 一行，再解压到独立目录。下面以公开预览 `20261209-r5` 为例。

```bash
archive=OpenLabStock-production-20261209-r5.tar.gz
manifest=OpenLabStock-production-20261209-r5.manifest.txt
checksum=$(awk '$1 == "sha256:" { print $2 }' "$manifest")
printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --strict &&
  mkdir openlabstock-docker &&
  tar -xzf "$archive" -C openlabstock-docker &&
  cd openlabstock-docker &&
bash deploy/docker/openlabstock.sh init
```

脚本会自动：

1. 检查 Docker 与原生 `openlabstock.service` 冲突。
2. 生成权限为 `600` 的 `.env`、随机初始密码和稳定的非秘密实例 ID。
3. 使用锁文件分阶段构建镜像。
4. 创建数据卷、启动容器并等待 `/api/health`。
5. 数据库初始化后清除 `.env` 中的明文密码，再重建一次容器。
6. 显示首次登录的 `admin` 账号和密码。

登录后立即修改所有者密码。以后不要再次运行 `init`。

## Caddy

宿主机 `/etc/caddy/Caddyfile` 保持：

```caddyfile
www.inventory.example.org {
    redir https://inventory.example.org{uri} permanent
}

inventory.example.org {
    encode gzip zstd
    reverse_proxy 127.0.0.1:4388
}
```

验证并重载：

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl --fail --show-error https://inventory.example.org/api/health
```

## 日常命令

```bash
bash deploy/docker/openlabstock.sh status
bash deploy/docker/openlabstock.sh logs
bash deploy/docker/openlabstock.sh backup
bash deploy/docker/openlabstock.sh update
bash deploy/docker/openlabstock.sh rollback
bash deploy/docker/openlabstock.sh down
bash deploy/docker/openlabstock.sh smoke
```

`backup` 先在备份卷内执行 SQLite `VACUUM INTO` 和完整性检查，再复制一份到宿主机 `backup-exports/`。备份脚本同时生成同名 `.sqlite.json` 校验清单，包含 SHA-256、文件大小和结构版本；应把 `.sqlite` 与 `.json` 一起同步到另一台机器或对象存储。

`update` 会先备份数据库，并在 `backup-exports/` 为当前 Compose 项目保留一份旧镜像归档 `rollback-*.tar.gz` 和同名 `.sha256` 文件，然后构建并切换镜像。归档失败会中止升级。切换或健康检查失败时，脚本会尝试从同一归档自动回退。手动 `rollback` 也是先校验、再导入旧镜像，即使 Docker 已清理该镜像也不需要联网重建或拉取，不覆盖候选版本的镜像标签。

归档和校验文件要一起保留，建议与数据库备份一同异机保存。这里的回退只切换**程序镜像**，不会覆盖 SQLite。涉及数据库迁移时，先在隔离环境验证旧程序能否读取迁移后的库；如需恢复备份，应由所有者确认如何处理备份之后新增的流水。旧版脚本留下的全局 `openlabstock:rollback` 标签不会被新版回退命令自动使用；没有归档时，应先人工核对旧镜像确属当前实例。

因此，日常 Docker 更新只需要运行一次 `bash deploy/docker/openlabstock.sh update`；不要在健康检查失败后反复执行 `up`，先阅读脚本输出确认是否已经自动恢复。

`smoke` 使用随机 Compose 项目名、随机回环端口和独立临时卷，自动检查镜像构建、首次登录、非 root/只读根目录、数据持久化、备份导出、模拟更新和镜像回滚。它不会读取或修改正式卷，成功或失败都会清理自己的测试容器、网络和卷。建议在首次正式部署前和 Docker/Compose 大版本升级后运行一次。

默认 `OPENLABSTOCK_BUILD_PULL=1`，初始化和更新会拉取基础镜像并构建新镜像。香港或内网服务器无法访问 Docker registry 时，先在可联网环境导出经过核验的基础镜像并导入目标服务器，再把 `.env` 中的 `OPENLABSTOCK_BUILD_PULL` 设为 `0`。如果目标服务器没有匹配的基础镜像，脚本应让部署失败，不能用未知来源的镜像替代。

付费实例可以在 `.env` 设置 `INSTANCE_EXPIRES_AT` 为 ISO 8601 到期时间。到期后应用保留健康检查供监控使用，登录、静态页面和业务 API 会返回 402，续期时同步修改该值并重启容器。控制面中的有效期必须与实例环境保持一致。

## 从原生 systemd 迁移

1. 在原服务运行时执行一次一致性备份，并把生成的 `.sqlite` 下载到安全位置。
2. 停止并禁用原生服务：`sudo systemctl disable --now openlabstock`。
3. 运行 Docker `init`，确认新站健康。
4. 使用新站“系统设置 -> 数据管理”上传第 1 步备份并恢复。
5. 使用备份中原有的所有者账号和密码重新登录，核对成员、耗材、库存、流水、组织和版本。恢复会替换目标实例的账号和数据，并清除现有会话。恢复前的目标数据库会自动保存到备份卷中的 `pre-restore-*.sqlite`。
6. 保留 `/var/lib/openlabstock` 一段时间，不要立刻删除原数据库。

恢复时只保留一个可写服务。不能让 systemd 原生服务与 Docker 容器同时监听或同时修改同一份业务数据。

## 直接通过 IP 使用 HTTP

默认仅供 Caddy 在本机访问。确实需要通过 `http://服务器IP:4388` 登录时，在 `.env` 中设置：

```dotenv
OPENLABSTOCK_BIND_IP=0.0.0.0
COOKIE_SECURE=0
```

然后运行 `bash deploy/docker/openlabstock.sh up`。公网 HTTP 会明文传输账号和密码，优先使用 HTTPS；同时只在主机防火墙或云安全组中开放可信来源地址。

## 资源与备份

容器默认使用与 systemd 相同的 HTTP 边界：请求最长 300 秒、请求头最长 60 秒、keep-alive 空闲 5 秒。可在 `.env` 中调整 `HTTP_REQUEST_TIMEOUT_MS`、`HTTP_HEADERS_TIMEOUT_MS` 和 `HTTP_KEEP_ALIVE_TIMEOUT_MS`；应用会在启动时拒绝超出安全范围、非整数或请求头超时长于总请求超时的值。JSON 请求体上限为 5,000,000 字节，数据库恢复文件上限继续由 `DATABASE_UPLOAD_MAX_BYTES` 控制。

默认限制为 1 个 CPU、512 MB 内存，适合小型单实例部署。若网页数据库恢复的文件接近 100 MB 或数据规模明显增加，可在 `.env` 提高 `OPENLABSTOCK_MEMORY_LIMIT`。

每天自动备份可由宿主机 cron 调用：

```cron
15 3 * * * cd /opt/openlabstock-docker && bash deploy/docker/openlabstock.sh backup >> /var/log/openlabstock-docker-backup.log 2>&1
```

Docker 卷不是异机备份。磁盘或服务器损坏时，同一磁盘上的数据卷与备份卷可能一起丢失。

## 参考规范

- Docker Build best practices: https://docs.docker.com/build/building/best-practices/
- Docker volumes: https://docs.docker.com/engine/storage/volumes/
- Docker Compose startup order and health checks: https://docs.docker.com/compose/how-tos/startup-order/
- Node.js Docker best practices: https://github.com/nodejs/docker-node/blob/main/docs/BestPractices.md

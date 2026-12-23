# systemd 首次安装、更新与回滚

本目录提供单台 Linux 服务器上的 Node.js + systemd 首次安装、更新和回滚脚本。脚本只切换程序目录；SQLite 数据和备份目录必须位于程序目录之外，因此不会被发布包覆盖。

普通维护者不必手工上传两个文件。Release 附带的 [`deploy/openlabstock.sh`](../openlabstock.sh) 会下载固定版本、核对 manifest、调用本目录脚本，并在更新失败时自动恢复：

```bash
RELEASE=YYYYMMDD-rN
curl --fail --location --retry 3 \
  "https://raw.githubusercontent.com/okoklabs/openlabstock/${RELEASE}/deploy/openlabstock.sh" \
  -o /tmp/openlabstock.sh
chmod 755 /tmp/openlabstock.sh
sudo bash /tmp/openlabstock.sh install --release "$RELEASE" --mode systemd
sudo bash /tmp/openlabstock.sh update --release "$RELEASE" --mode systemd
```

下面的 `install-openlabstock.sh` 和 `update-openlabstock.sh` 仍保留，用于离线生产包、非标准目录和逐步排查。

## 默认目录

```text
程序：/opt/openlabstock
数据：/var/lib/openlabstock
服务：openlabstock.service
端口：127.0.0.1:4388
```

未指定 `--backup-dir` 时，两个安装入口均以最终数据目录下的 `backups/` 为默认值。已有自定义实例升级前请核对环境文件中的 `BACKUP_DIR` 和更新入口中的 `OPENLABSTOCK_BACKUP_DIR` 是否属于该实例；安装器不会移动旧备份或重写已有配置。

## 同一 VPS 的多个独立实例

成本敏感的试点可以在一台 VPS 上运行多个实例，但每个客户仍必须有独立的程序目录、SQLite 数据目录、备份目录、systemd 服务、端口、实例 ID 和环境文件。不要让多个服务共用 `labstock.sqlite`，也不要把多个客户放进同一个应用实例。

例如三个实例可以这样规划：

```text
客户 A：openlabstock-a.service，127.0.0.1:4388
  程序 /opt/openlabstock-a
  数据 /var/lib/openlabstock-a
  环境 /etc/openlabstock/openlabstock-a.env

客户 B：openlabstock-b.service，127.0.0.1:4389
  程序 /opt/openlabstock-b
  数据 /var/lib/openlabstock-b
  环境 /etc/openlabstock/openlabstock-b.env

客户 C：openlabstock-c.service，127.0.0.1:4390
  程序 /opt/openlabstock-c
  数据 /var/lib/openlabstock-c
  环境 /etc/openlabstock/openlabstock-c.env
```

安装固定版本时，使用统一入口传入实例参数。下面的命令只展示结构，域名、密码和包路径必须替换为客户自己的值：

```bash
sudo bash deploy/openlabstock.sh install --mode systemd \
  --package /home/maintainer/OpenLabStock-production-YYYYMMDD-rN.tar.gz \
  --manifest /home/maintainer/OpenLabStock-production-YYYYMMDD-rN.manifest.txt \
  --instance-id lab-a-prod \
  --app-dir /opt/openlabstock-a \
  --data-dir /var/lib/openlabstock-a \
  --env-file /etc/openlabstock/openlabstock-a.env \
  --backup-dir /var/lib/openlabstock-a/backups \
  --service-name openlabstock-a \
  --system-user openlabstock-a \
  --system-group openlabstock-a \
  --port 4388 \
  --update-script /usr/local/sbin/openlabstock-a-update
```

为 B、C 复制同一命令时，只修改实例 ID、目录、服务名、账号、端口和公网健康地址。安装器会为每个实例生成独立的更新锁、更新入口、备份 service 和备份 timer；每日备份仍需逐实例明确启用：

```bash
sudo systemctl enable --now openlabstock-a-backup.timer
sudo systemctl enable --now openlabstock-b-backup.timer
sudo systemctl enable --now openlabstock-c-backup.timer
```

更新某个实例时，只调用该实例的入口，其他实例不会被停止：

```bash
sudo /usr/local/sbin/openlabstock-a-update update \
  /home/maintainer/OpenLabStock-production-YYYYMMDD-rN.tar.gz \
  --manifest /home/maintainer/OpenLabStock-production-YYYYMMDD-rN.manifest.txt
```

更新入口会先备份 A 的数据库，再切换 A 的程序目录并检查 A 的端口。B、C 使用各自入口顺序更新；不要并行更新同一实例，也不要让一个实例的回滚脚本操作另一个实例的目录。

反向代理只负责按域名转发到不同环回端口，例如：

```caddyfile
lab-a.example.org { reverse_proxy 127.0.0.1:4388 }
lab-b.example.org { reverse_proxy 127.0.0.1:4389 }
lab-c.example.org { reverse_proxy 127.0.0.1:4390 }
```

这是一台主机上的多个**独立实例**，不是共享多租户。主机故障仍会同时影响三个客户，因此每个备份必须再同步到异机、对象存储或独立磁盘。

脚本也会根据 systemd 中包含 Node `server.mjs` 的服务，自动读取其工作目录和环境文件。这能覆盖保留旧服务名称的迁移实例。生产环境建议显式指定变量，避免误切换到另一套实例：

```bash
export OPENLABSTOCK_APP_DIR=/opt/openlabstock
export OPENLABSTOCK_SERVICE_NAME=openlabstock
export OPENLABSTOCK_DATA_DIR=/var/lib/openlabstock
export OPENLABSTOCK_ENV_FILE=/etc/openlabstock/openlabstock.env
export OPENLABSTOCK_BACKUP_DIR=/var/lib/openlabstock/backups
```

脚本需要 root 权限、`curl`、`tar`、`sha256sum`、`flock`、`node` 和 systemd。它不需要 pnpm，也不会从 GitHub 自动下载文件。先上传已经在本地验证过的生产包，再执行更新。

## 新服务器首次安装

先从 GitHub Release 下载同版本的生产包和 manifest，再把两个文件上传到服务器。首次安装脚本会创建系统账号、数据目录、环境文件、systemd 服务、实例专属更新入口和备份 unit；它不会覆盖已有实例：

```bash
sudo bash deploy/systemd/install-openlabstock.sh \
  --package /home/maintainer/OpenLabStock-production-YYYYMMDD-rN.tar.gz \
  --manifest /home/maintainer/OpenLabStock-production-YYYYMMDD-rN.manifest.txt
```

没有提供初始密码时，脚本会在终端中询问；直接回车会生成一次性密码并只显示一次。首次登录并修改密码后，应从 `/etc/openlabstock/openlabstock.env` 删除 `INITIAL_ADMIN_PASSWORD`。如果服务已经存在，请改用下面的 `update`，不要再次运行首次安装。

首次安装会自动生成稳定的 `INSTANCE_ID`，供未来实例管理和健康观测区分不同部署；也可以显式指定，例如 `--instance-id lab-a-prod`。更新和回滚不会改变已有实例标识。需要在同一 VPS 运行多个实例时，使用上一节的实例专属参数，不要复用默认目录、端口或服务名。

首次安装若指定 `--public-health-url`，本机和公网健康接口都必须返回安装包的版本与发布来源。旧服务或普通网页即使返回 HTTP 200，也不会误报成功。检查失败时保留已安装服务和数据库，修正服务或反向代理后重查，不要重新安装：

```bash
sudo env OPENLABSTOCK_PUBLIC_HEALTH_URL=https://lab.example.org/api/health \
  /usr/local/sbin/openlabstock-update check-health
```

服务器管理员可从实例的环境文件取回尚未更换的初始密码。自定义实例要使用自己的更新入口。

## 更新

```bash
sudo bash /opt/openlabstock/deploy/systemd/update-openlabstock.sh \
  update /home/maintainer/OpenLabStock-production-YYYYMMDD-rN.tar.gz \
  --manifest /home/maintainer/OpenLabStock-production-YYYYMMDD-rN.manifest.txt
```

执行顺序是：读取并校验 manifest 的归档文件名、版本和 SHA-256，校验生产包内容，在当前版本上生成 SQLite 一致性备份，解包并检查 Node 语法，停止服务后原子切换程序目录，最后最多等待 60 秒，直到本地 `/api/health` 返回候选版本。也可以通过 `OPENLABSTOCK_HEALTH_RETRIES` 调整等待秒数，不能设置为 0 或负数。

备份、解包、切换或健康检查任一步失败时，脚本会自动恢复上一程序目录，重启服务，并将失败目录保留为 `*-failed-*` 供排查。失败不会删除数据库或旧版本。

`OPENLABSTOCK_PUBLIC_HEALTH_URL` 可选，指向本站的公网 HTTPS `/api/health`。设置后，本机和公网都必须返回 `ok: true` 与目标版本。如果程序包包含源码提交，两个端点还必须返回该提交。公网返回 200 但由旧应用响应（或返回了普通网页）时，不会误报更新成功；达到等待上限后将按上述流程回滚。`status` 也会区分本机和公网失败，并以非零退出。

## 独立备份

如果只需要备份而不更新程序：

```bash
sudo bash /opt/openlabstock/deploy/systemd/update-openlabstock.sh backup
```

该动作使用同一把更新锁和 SQLite 一致性备份流程，但不会停止服务、切换程序目录或修改数据库内容。

### 可选的每日定时备份

标准目录部署可以启用仓库提供的 systemd timer。它默认不会随首次安装自动开启，避免在没有异机存储策略时给维护者造成虚假的安全感：

```bash
sudo install -o root -g root -m 644 \
  /opt/openlabstock/deploy/systemd/openlabstock-backup.service \
  /opt/openlabstock/deploy/systemd/openlabstock-backup.timer \
  /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now openlabstock-backup.timer
sudo systemctl start openlabstock-backup.service
sudo systemctl --no-pager status openlabstock-backup.timer
```

`openlabstock-backup.service` 使用生产环境文件中的 `DATA_DIR`、`BACKUP_DIR` 和 `BACKUP_RETENTION_DAYS`（若未设置则使用脚本默认值），每日约 03:15 运行，并在服务器重启后补跑错过的任务。首次启用时手动 `start` 一次可以立即验证服务账号、目录权限和备份清单。

定时器只解决“自动生成并校验快照”，不会把备份复制到另一台机器；仍必须把 `.sqlite` 与 `.sqlite.json` 同步到独立磁盘、对象存储或其他服务器，并定期做恢复演练。自定义程序目录、服务账号或数据目录的实例不要直接套用这两个标准 unit，应按实际路径复制后修改 `User`、`Group`、`WorkingDirectory`、`ExecStart`、`EnvironmentFile` 和 `ReadWritePaths`。

## 查看、回滚和清理

```bash
sudo bash /opt/openlabstock/deploy/systemd/update-openlabstock.sh status
sudo bash /opt/openlabstock/deploy/systemd/update-openlabstock.sh doctor
sudo bash /opt/openlabstock/deploy/systemd/update-openlabstock.sh rollback
sudo bash /opt/openlabstock/deploy/systemd/update-openlabstock.sh prune 30 --yes
```

不带目录参数时，`rollback` 选择最近一个完整的 `*-previous-*` 目录，也可以直接指定目录。回滚只切换程序，不自动恢复数据库；数据库恢复应使用已验证的 SQLite 备份并先停止所有连接数据库的进程。`prune` 至少保留 7 天且必须显式确认，只删除程序目录旁的旧版本和失败目录。

不要把数据库、`.env`、日志或备份放进发布包；不要同时运行原生 systemd 和 Docker 两个可写实例；更新失败时先看 `journalctl -u openlabstock -n 120 --no-pager`。

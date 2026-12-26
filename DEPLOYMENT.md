# OpenLabStock 部署指南

版本、生产包、镜像、备份和交接包的命名统一遵循[版本与命名规范](./docs/RELEASE_NAMING.md)。

本文提供不依赖特定实验室、服务器或域名的部署基线。示例域名 `inventory.example.org` 必须替换为操作者自己的域名。不要把生产凭据、数据库或真实服务器清单写入仓库。

## 运行模型

本指南用于单个实验室自行部署的 OpenLabStock：

- Astro 构建到 `dist/` 的浏览器前端；
- `server.mjs` 提供 Node API，并通过 `storage.mjs` 访问 SQLite。

默认端口为 `4388`。生产环境建议保持单个 Node 进程，只监听 `127.0.0.1:4388`，再由 Caddy、Nginx 或其他受控反向代理提供 HTTPS。

此部署模式使用本地账号和一份独立实验室数据库。请求不选择租户；需要多实验室托管的服务端身份、租户解析和数据库配置由托管方单独组装，本指南中的环境文件和生产包只覆盖单实验室运行。

## 本机运行

Windows x64 仓库电脑可使用 [GitHub Releases](https://github.com/okoklabs/openlabstock/releases) 中的便携 ZIP。解压后双击 `Start OpenLabStock.cmd` 即可启动，随包提供 Node.js。首次启动、扫码配置和单机备份见[仓库登记指南](./docs/WAREHOUSE_TERMINAL.md)。以下命令用于从源码运行。

要求 Node.js `>=22.12.0` 与仓库声明的 pnpm 版本：

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run verify
corepack pnpm run build
corepack pnpm run start
```

打开 <http://127.0.0.1:4388/>。本机开发数据默认写入 `data/`，该目录已被 Git 忽略。

## 生产目录

推荐把程序和数据分离：

```text
/opt/openlabstock                 # 只读应用程序，可随版本替换
/var/lib/openlabstock             # SQLite 数据和受控备份，不随发布替换
/etc/openlabstock/openlabstock.env # 环境变量，权限 600
```

创建专用系统账号和目录：

```bash
sudo useradd --system --home-dir /opt/openlabstock --shell /usr/sbin/nologin openlabstock
sudo install -d -o root -g root -m 755 /opt/openlabstock
sudo install -d -o openlabstock -g openlabstock -m 700 /var/lib/openlabstock
sudo install -d -o root -g root -m 755 /etc/openlabstock
sudo install -o root -g openlabstock -m 640 deploy/openlabstock.env.example /etc/openlabstock/openlabstock.env
```

至少设置：

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=4388
DATA_DIR=/var/lib/openlabstock
BACKUP_DIR=/var/lib/openlabstock/backups
INITIAL_ADMIN_PASSWORD=replace-with-a-unique-long-password
TRUST_PROXY=1
COOKIE_SECURE=1
```

HTTP 边界默认允许请求最长 300 秒、请求头最长 60 秒，并在空闲 5 秒后关闭 keep-alive 连接。只有在反向代理和大文件上传确有需要时，才通过 `HTTP_REQUEST_TIMEOUT_MS`、`HTTP_HEADERS_TIMEOUT_MS` 和 `HTTP_KEEP_ALIVE_TIMEOUT_MS` 调整；程序会拒绝超出安全范围、非整数或“请求头超时长于总请求超时”的配置。JSON 请求体上限固定为 5,000,000 字节，数据库恢复文件上限由 `DATABASE_UPLOAD_MAX_BYTES` 控制。

API 的资源 ID 只接受一个安全路径片段。损坏的百分号编码、控制字符以及解码后包含 `/` 或 `\` 的片段会返回 400“请求路径无效”，不会进入数据库查询或文件系统路径解析。

请求目标解析使用内部固定基准，不依赖客户端 `Host` 头；反向代理仍应传递正确的 Host 和协议头供同源校验使用，但异常 Host 不会改变应用路由。

`INITIAL_ADMIN_PASSWORD` 只用于空库创建第一个系统所有者。首次启动成功并修改密码后，应从环境文件移除该明文值。

## systemd

完整构建或生产包解压到 `/opt/openlabstock` 后：

```bash
sudo cp /opt/openlabstock/deploy/openlabstock.service /etc/systemd/system/openlabstock.service
sudo systemctl daemon-reload
sudo systemctl enable --now openlabstock
sudo systemctl --no-pager --full status openlabstock
curl --fail --show-error http://127.0.0.1:4388/api/health
```

服务以无登录权限的 `openlabstock` 用户运行，只允许写入数据目录。

## HTTPS 反向代理

[`deploy/Caddyfile.example`](./deploy/Caddyfile.example) 提供最小 Caddy 片段。只把片段合并到操作者自己的配置，不要用示例覆盖已有 Caddyfile：

```caddyfile
www.inventory.example.org {
    redir https://inventory.example.org{uri} permanent
}

inventory.example.org {
    reverse_proxy 127.0.0.1:4388
}
```

修改后先验证配置，再平滑加载：

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl --fail --show-error https://inventory.example.org/api/health
```

不得直接把 Node 端口暴露到公网。登录和摄像头扫码需要 HTTPS；局域网明文 HTTP 只适合受控测试环境。

## Docker

Docker 路线见 [`deploy/docker/README.md`](./deploy/docker/README.md)。默认 Compose 也只绑定 `127.0.0.1:4388`，数据库卷和备份卷独立持久化，并使用单个 `app` 实例。

## 备份和恢复

### 自动备份与数据保护

进入「系统设置 → 数据管理」查看备份时间、位置及恢复验证结果。展开「查看备份详情」可核对副本、上次验证时间、恢复点和估计的损失范围。仅系统所有者能看到本机绝对路径或触发备份、下载与恢复。故障显示在首页和通知铃，应用打开时每分钟刷新，服务端同时写错误日志。没有人在用时，请独立监测进程、备份新鲜度和错误日志，配置值班通知。

Windows 本机账本在运行时约每 15 分钟检查，按日生成快照，本机 automatic 目录保留 14 天。首次设置后可点「立即备份」。在「备份设置」选择文件夹或映射好的异地网络盘。确认存储与原机不在同一故障范围、传输和磁盘加密、访问受限后再绑定。软件不会判断物理地点，普通同步目录的本地文件验证也无法证明远端收到。副本含账号与库存，目标端另设保留策略和独立防删除快照。不要把密钥放进备份目录。

单实例 SQLite 自托管服务可设置 OPENLABSTOCK_AUTO_BACKUP=1 启用内置任务。默认保留原有外部计划，外部任务的验证结果不会自动接入。使用与服务一致的账号、DATA_DIR 和 BACKUP_DIR，在停服时为已初始化的账本绑定受控的异地挂载点。容器需持久化目录并确保路径与运行时一致。

```sh
DATA_DIR=/srv/stock/data BACKUP_DIR=/srv/stock/backups node scripts/pair-backup.mjs --offsite /mnt/stock-replica
```

启动后执行一次验证，确认接收端有配套的 SQLite 与清单。断开挂载后测试告警，接回后重试。解绑用相同环境执行 `node scripts/pair-backup.mjs --disable`，历史副本保留。不得在未挂载的空目录重新绑定。多实例、分仓同步和接收端继续遵循各自的备份恢复流程。

每个新快照优先从副本读回，隔离恢复，检查清单、摘要、数据库、外键及所有者，清理测试库登录会话后重新打开验证。预留至少一份完整数据库的本机临时空间。故障时不会用本机成功代替异地成功。上次通过的时间仅供定位历史文件，恢复前需确认文件仍在并复验。损失时长按服务器时钟与已验证快照之差向上取整到分钟，不保证数据损失上限。关机或断网期间风险会增加。

### 业务数据与项目交接

OpenLabStock 把业务数据备份和项目交接备份分开处理：

- `corepack pnpm run backup` 保护 SQLite 业务数据，包含成员、账号、库存和流水，只交给获准的运维人员；
- `corepack pnpm run handoff` 保护网站代码、完整 Git 历史、当前开发改动、公共文档和交接说明，默认不包含数据库、环境变量、日志或应用中的成员/库存数据。完整 Git 历史仍可能包含提交者姓名、邮箱或历史内容，因此只应交给可信维护者或受控 AI 环境。

在开发仓库根目录生成项目交接包：

```bash
corepack pnpm run handoff
```

也可以从统一维护入口运行同一套交接逻辑：

```bash
corepack pnpm run maintenance -- handoff
```

`corepack pnpm run maintenance -- database` 只执行 SQLite 业务数据备份，不会把数据库并入项目交接包。

如果需要在交接或重大变更前一次完成两类备份，可运行 `corepack pnpm run maintenance:all`。它仍会把代码交接包与 SQLite 业务备份分别写出、分别校验，不会把数据库放入 handoff，也不会上传任何公开仓库。

默认输出到仓库同级的 `openlabstock-handoffs/`，并生成同名 `.sha256` 文件。另一台电脑可以先执行 `corepack pnpm run handoff:inspect -- <包路径>` 验证，再执行 `corepack pnpm run handoff:restore -- <包路径> --target <空目录>` 恢复。Windows 维护者也可以双击根目录的 `handoff-backup.cmd`。完整流程见 [`docs/HANDOFF_BACKUP.md`](./docs/HANDOFF_BACKUP.md)。

一致性备份：

```bash
sudo -u openlabstock env \
  DATA_DIR=/var/lib/openlabstock \
  BACKUP_DIR=/var/lib/openlabstock/backups \
  /usr/bin/node /opt/openlabstock/scripts/backup.mjs
```

脚本会先写入临时快照，完成 SQLite 完整性、外键、初始化标记和结构版本校验后，再原子改名为 `.sqlite`，并生成同名 `.sqlite.json` 清单。清单包含生成时间、文件大小、SHA-256、结构版本和校验结果，适合在异机同步后做完整性复核；`.partial-*` 文件不应作为备份使用。

新备份统一命名为 `openlabstock-database-YYYYMMDDTHHMMSSmmmZ.sqlite`。实时数据库仍保持兼容名称 `labstock.sqlite`，已有 `labstock-<UTC 时间戳>.sqlite` 备份不需要改名，运维脚本会继续识别。

备份必须同步到另一台机器、对象存储或独立磁盘；同一服务器上的第二份文件不能覆盖整机故障。定期执行恢复演练，不能只确认备份文件存在。

标准 systemd 部署可选择启用仓库提供的每日备份 timer，详见 [`deploy/systemd/README.md`](./deploy/systemd/README.md)。它默认不随首次安装开启，启用前应先确定异机同步和保留策略。

### 换电脑或恢复到新实例

正常启动时，先暂停旧机登记，确认最后一笔已入账。由系统所有者在系统设置的数据管理中下载完整备份，存到另一台设备。新实例选择“从备份恢复 / 换电脑”，用**新实例当前的所有者密码**授权。确认前核对文件和当前账本，整库替换会覆盖备份之后的登记。完成后使用**备份中的账号和密码**登录。旧的登录会话会失效。

仅在单个可写进程上执行网页恢复。替换前系统会保存一份 `pre-restore-*.sqlite`。网络中断时，先重新登录并核对最新流水，确认结果后再决定是否重试。同步登记机与分仓接收端需先核对未上传登记、配对和回执，按对应迁移流程处理，不能将绑定的数据库当作普通单机副本恢复。

### 原机无法启动或仅需核对备份

停止服务，保留原始数据目录、日志、备份和同名清单。不要删除 `-wal`、`-shm`、`-journal` 或 `.restore-rollback-*.sqlite`，也不要在原目录重建空库。零字节主库、主库缺失且留有日志或回退文件时，程序会停止初始化。磁盘完全丢失时，新建的空目录无法证明原有账本已经找回。

在程序根目录，用有权限的本机账号和可信的独立备份运行。下方文件名为示例。先确认备份时点，在支持硬链接的本地磁盘上选择一个**不存在**的新目录。父目录必须已存在且仅对获准人员开放。

```sh
node scripts/restore-backup.mjs "/backup/example.sqlite" --check
node scripts/restore-backup.mjs "/backup/example.sqlite" --into "/recovery/new-ledger"
```

`--check` 只检查临时副本。若有同名 `.sqlite.json`，会核对文件名、字节数和 SHA-256。网页下载通常无清单，需自行核实来源。工具检查结构、完整性、外键与所有者，拒绝附带数据库日志的文件。`--into` 清除副本中的会话并创建新目录，只写入其中的 `labstock.sqlite`，不会切换正在运行的实例。若恢复中断且无法自动回退，服务会暂停，须保留现场并用独立备份或经验证的回退副本核对。

将测试实例的 `DATA_DIR` 指向新目录，使用单独的备份目录、回环地址和未占用端口启动。核对所有者与成员权限、停用账号、耗材与余额、最新流水、盘点和审计。复核快照后发生的账号变更与登记，外部配置、设备凭证和密钥需分别核对。确认无误后再安排切换，保留旧库，始终只允许一个写入源。

**仅误删个别记录时**，先在独立副本定位受影响的编号和变动范围。可撤销的归档优先恢复档案，业务登记错误走原单更正。若历史流水确实丢失，保留故障库并交由管理员核对余额、原始单据和关联记录，切勿直接再次扣减或用旧库覆盖新流水。

## 所有者密码恢复

只有具有服务器和数据目录权限的维护人员可以运行。先核对实例目录；只忘记登录名时用第一条，不会修改密码或注销会话。第二条会先创建并校验备份，失败即停止，成功后显示账号和临时密码。只在私密终端运行，不要将输出写入共享日志。

```bash
sudo -u openlabstock env DATA_DIR=/var/lib/openlabstock \
  /usr/bin/node /opt/openlabstock/scripts/reset-owner-password.mjs --show-account

sudo -u openlabstock env DATA_DIR=/var/lib/openlabstock \
  /usr/bin/node /opt/openlabstock/scripts/reset-owner-password.mjs
```

工具生成临时密码并清空现有会话，不修改成员 UUID、库存或流水。登录后立即设置新密码。

## 更新原则

1. 先运行发布要求的完整验证并生成一致性备份。
2. 把新版本解压到独立暂存目录，不在数据目录内解压。
3. 停止服务，原子切换 `/opt/openlabstock`，再启动并等待两秒。
4. 检查本地和公网 `/api/health`、网页侧栏版本与 `package.json` 一致。
5. 健康检查失败时只回滚程序目录，不删除或覆盖数据目录。

发布包契约见 [`deploy/PRODUCTION.md`](./deploy/PRODUCTION.md)。

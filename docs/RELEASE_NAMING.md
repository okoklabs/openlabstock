# OpenLabStock 版本与命名规范

本文是版本、发布物、镜像、备份和交接包命名的单一事实来源。其他文档只引用这里的规则，不再各自发明 `r56`、`r2`、`final2` 或 `latest` 等名称。

## 1. 核心规则

- 项目名称在人类可见文本中写作 **OpenLabStock**。
- 机器目录、服务名、Docker Compose 项目名和环境变量前缀使用小写 **openlabstock**。
- 每一次正式发布只有一个 release id。不要在同一组改动上另外创建 `final`、`final2`、`latest`、`最新版` 或没有日期的 `rN` 文件。
- 历史标签只读保留，不重命名、不删除；从本规范生效后创建的新发布统一使用下面的格式。
- 版本、发布标签、文件名和镜像标签必须互相可推导，不能只凭文件名判断线上版本。

## 2. 发布身份

| 对象 | 规范格式 | 示例 | 用途 |
| --- | --- | --- | --- |
| `package.json` `version` | `YYYY.M.D-rN` | `2026.9.19-r1` | npm/Node 兼容的应用版本，作为源码中的权威版本 |
| Git tag / GitHub Release | `YYYYMMDD-rN` | `20260919-r1` | 公开发布、GitHub Actions 触发器和部署输入 |
| 生产包 | `OpenLabStock-production-YYYYMMDD-rN.tar.gz` | `OpenLabStock-production-20260919-r1.tar.gz` | systemd/Windows 离线部署包 |
| 发布清单 | `OpenLabStock-production-YYYYMMDD-rN.manifest.txt` | `OpenLabStock-production-20260919-r1.manifest.txt` | 包名、版本、release id、条目和 SHA-256 |
| 官网静态包 | `openlabstock-website-YYYYMMDDTHHMMSSmmmZ.tar.gz` | `openlabstock-website-20260919T120000000Z.tar.gz` | 独立宣传页的原子部署包 |
| 官网包清单 | `openlabstock-website-YYYYMMDDTHHMMSSmmmZ.manifest.txt` | `openlabstock-website-20260919T120000000Z.manifest.txt` | 官网包与首页 SHA-256、条目清单 |
| Docker 镜像标签 | `openlabstock:YYYYMMDD-rN` | `openlabstock:20260919-r1` | 可回滚、可复现的镜像标签 |
| Docker Hub/GHCR 镜像 | `ghcr.io/okoklabs/openlabstock:YYYYMMDD-rN` | `ghcr.io/okoklabs/openlabstock:20260919-r1` | 公开镜像（如未来启用） |
| 代码交接包 | `openlabstock-handoff-YYYYMMDDTHHMMSSZ.tar.gz` | `openlabstock-handoff-20260919T120000Z.tar.gz` | AI/维护者接手，使用 UTC 时间戳避免覆盖 |
| SQLite 业务备份 | `openlabstock-database-YYYYMMDDTHHMMSSmmmZ.sqlite` 及同名 `.json` | `openlabstock-database-20260919T120000000Z.sqlite` | 运行数据恢复，不进入源码或 handoff |
| 数据库结构版本 | 非负整数 | `17` | 迁移协议，不等同于应用版本 |
| CLA 文本版本 | `Individual CLA v1.0` | `v1.0` | 法律文本版本，不等同于应用发布版本 |
| 实例标识 | `[a-z0-9-]` 稳定名称 | `example-lab-prod` | 区分部署实例，不随应用发布变化 |

本地正式生产包和清单默认成对输出到仓库同级的 `openlabstock-releases/`，不再堆放在源码仓库根目录。发布命令会自动创建该目录；GitHub Actions 也从同一目录上传 Release 资产。历史上留在仓库根目录的归档不会自动移动或删除，Windows 向导只把它们作为兼容候选读取。

官网静态包单独输出到仓库同级的 `openlabstock-website-releases/`，不与应用生产包、数据库备份、handoff 或公开源码快照混放。使用 `corepack pnpm run website:package` 生成新的 UTC 时间戳包，再交给 `openlabstock-landing/publish-website.ps1` 做校验、暂存、原子切换和失败回滚。

本地生成物按用途分开保存：`openlabstock-releases/` 只放可部署的生产包和清单，`openlabstock-handoffs/` 只放含完整 Git 历史的维护者交接包，`openlabstock-public-snapshots/` 只放公开同步前的干净源码快照和检查清单，`openlabstock-website-releases/` 只放官网静态部署包和清单。实例数据库备份继续放在部署者配置的受限备份目录，不进入这四个源码维护目录。既有 `openlabstock-backups/` 文件不自动移动或删除，仍可按原文件路径检查和恢复；新产物不再写入这个含义模糊的目录。

`N` 是当天的发布序号，从 `r1` 开始；同一天需要第二个正式发布时使用 `r2`。`N` 不使用前导零，因此 `r01` 不属于规范名称。`2026.9.19-r2` 和 `20260919-r2` 是同一个发布的两种规范表示，而不是两个版本线。

## 3. 为什么 `package.json` 和 Git tag 不完全一样

`package.json` 需要保持 npm 兼容的三段数字版本，因此使用 `2026.9.19-r1`。GitHub tag 和部署脚本更适合使用不带分隔点的日期，因此使用 `20260919-r1`。两者通过日期和序号一一对应：

```text
package.json: 2026.9.19-r1
Git tag:      20260919-r1
```

生产脚本会校验两者对应关系；日期不一致、序号不一致或混入 `final` 的包会被拒绝。公开 Release 工作流还会确认标签指向的提交已经进入 `main`，避免从未合并分支或临时提交发布同名正式产物。

## 4. 哪些名称不能使用

禁止把下面的名称用于正式发布物、部署目录或公开 Release：

- `latest`、`current`、`stable`、`最新版`；
- `final`、`final2`、`new`、`test2`；
- 没有日期的 `r56`、`r2`；
- 把数据库备份放进源码、生产包或 handoff 的自定义名称；
- 把官网静态包命名为 `website-...-rN`、`OpenLabStock-website-...` 或 `website-final`，使它看起来像应用 Release；
- 使用真实客户名、服务器 IP、域名、账号或环境名作为公共发布文件名。

`latest` 只允许作为本地开发者明确选择的临时别名，生产环境必须使用固定 release id。备份目录可以按文件系统时间选择“最近一份”，但文件本身仍必须使用 UTC 时间戳。

## 5. 发布流程中的命名检查

命名契约由 `corepack pnpm run check:naming` 自动检查，包括应用版本、release id、生产包名称、官网静态包入口、默认 PWA 图标和 Service Worker 资源缓存代际。完整验证、公开同步和正式打包都会调用它；不要只靠人工目测文件名。考虑维护者与 CI 可能处于相邻日历日，门禁允许最多一天的时区边界，但会拒绝更远的未来日期；实际升版仍由 `version:next` 按维护机当天日期生成。

正式发布只使用：

```bash
corepack pnpm run release:prepare -- --next
```

这一步先生成候选版本和生产包，使版本号能够随公开同步 PR 一起进入 `main`。PR 合并后，使用下面的受控入口预览并创建标签：

```bash
corepack pnpm run release:tag
corepack pnpm run release:tag -- --push --yes
```

它会拒绝未合并的版本、公开文件树漂移、本地生产包与源码指纹漂移、非 `main` 分支、已有冲突标签以及任何不规范 release id；推送使用公开主线提交的精确 SHA，不会把私有仓库的 `HEAD` 当作发布提交。生产包 manifest 中的 `source-sha256` 用于证明该包来自当前候选源码，它与生产包自身的 `sha256` 分别校验来源和归档内容。

只想预览下一版本而不修改文件时使用：

```bash
corepack pnpm run version:next -- --dry-run
```

官网静态页单独发布时不递增应用版本，也不创建 Git Release：

```powershell
corepack pnpm run website:package
powershell -NoProfile -ExecutionPolicy Bypass -File .\openlabstock-landing\publish-website.ps1 `
  -SshTarget '<SSH_USER>@<SERVER_HOST>' `
  -Archive '..\openlabstock-website-releases\openlabstock-website-YYYYMMDDTHHMMSSmmmZ.tar.gz' `
  -PublicUrl 'https://<PUBLIC_HOST>/'
```

官网包使用 UTC 时间戳保证每次产物唯一；若官网文案或图片与应用代码同一批发布，仍应先按应用发布流程生成生产包，再分别生成官网包。

它会递增 `package.json` 版本、运行门禁、计算对应 release id、生成生产包和 manifest。发布前查看来源：

```bash
corepack pnpm run verify:status
```

发布后应能在以下位置看到同一发布身份：

1. 已登录网页显示的应用版本；
2. `/api/health` 的 `version`；
3. 安装目录中的 `package.json`；
4. GitHub Release/tag；
5. 生产包 manifest 的 `version`、`release` 和 `archive`；
6. Docker 镜像的固定标签或 OCI `org.opencontainers.image.version`。

源码仓库不提交生产包、manifest、SQLite、日志或 handoff。它们分别由 GitHub Release、实例备份和仓库外交接目录保存。

## 6. 提交、分支和文档名称

- 主分支：`main`。
- 公开同步临时分支：`codex/public-sync-<UTC 时间戳>`，合并后可删除。
- 功能分支：`codex/<简短主题>`，不把版本号写进长期分支名。
- 已发布变化写入 `CHANGELOG.md`；方向写入 `ROADMAP.md`；当前可执行事项写入 `TODO.md`；不要用新文档复制同一事实。
- AI/维护者交接资料使用 `handoff`，生产业务数据使用 `backup`；两者永远分开。

## 7. 迁移说明

已有的 `2026.8.13-r34`、`20260813-r36`、`20260901-r54` 等历史标签和文件不需要重命名。它们继续作为历史证据保留；新流程只负责阻止继续产生含糊的新名称。

实时数据库文件继续使用历史兼容名称 `labstock.sqlite`，不得在普通发布中直接重命名。旧版生成的 `labstock-<UTC 时间戳>.sqlite` 备份同样原样保留；备份检查、保留策略、systemd 和 Docker 运维工具会同时识别新旧两种文件名，新生成的备份只使用 `openlabstock-database-*`。

## 8. 如何读取发布状态

开发阶段以下状态可以暂时不同，它们不是多个版本线：

| 状态 | 来源 | 含义 |
| --- | --- | --- |
| 工作树版本 | 当前目录的 `package.json` | 本机正在编辑或准备发布的候选版本，可能尚未提交 |
| `HEAD` 版本 | 最近一次 Git 提交 | 当前分支最后保存的版本，不一定包含未提交改动 |
| 公开主线版本 | `upstream/main` 的 `package.json` | GitHub 公共仓库当前已合并的版本 |
| 线上应用版本 | 登录后侧栏和 `/api/health` | 实际正在运行的应用版本，必须通过部署后检查确认 |
| 官网静态版本 | 官网包清单与首页 SHA-256 | 独立宣传页的内容身份，不递增应用版本，也不创建 Git Release |

因此，`2026.9.19-r2`（工作树）和 `2026.9.3-r2`（公开主线或线上）同时出现并不代表命名错误，而是说明本机候选尚未完成公开同步和生产部署。正式发布完成后，应核对公开主线、Git tag、生产包 manifest、线上 `/api/health` 和已登录网页版本；官网另核对首页 SHA-256。`corepack pnpm run verify:status` 会把这些来源分开显示，不能只看压缩包文件名推断线上状态。

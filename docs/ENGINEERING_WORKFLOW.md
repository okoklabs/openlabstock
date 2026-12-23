# OpenLabStock 工程工作流

本文是开发、设计评审、调试、验证、发布和回滚的单一流程入口。其他文档只补充领域细节，不重复定义门禁。

版本、Git tag、生产包、镜像、备份和 handoff 的格式统一见[版本与命名规范](./RELEASE_NAMING.md)。

## 1. 原则

- **按风险验证**：验证强度由变更风险决定，不由改动行数决定。
- **同一事实只验证一次**：源码完整验证通过后，发布包只做生产烟测，不在解包目录重跑完整测试。
- **构建一次，发布已验证产物**：`corepack pnpm run verify:auto` 按输入指纹复用仍有效的凭据；正式发布只打包已验证产物，发布脚本拒绝打包验证后变更过的运行时代码。
- **快速失败**：先运行最小相关检查，确认修复方向后再运行该风险等级的最终门禁。
- **小批量发布**：一次发布只包含可解释的一组改动，发生问题时能快速定位和回滚。
- **生产数据不进入开发链路**：测试、截图和发布烟测一律使用隔离临时数据库。

这些取舍参考 Google SRE 的[发布工程](https://sre.google/sre-book/release-engineering/)原则：自助自动化、可重复构建、持续测试与发布目标一致，并让部署强度匹配服务风险。交付改进参考 [DORA 指标](https://dora.dev/guides/dora-metrics-four-keys/)，同时避免为了测量而先建设复杂平台。

## 2. 从需求到实现

### 开发基线

- 在新任务或交接时核对公开仓库的 `main`，不要仅比较 `package.json` 的版本号。独立公开 checkout 的示例：`git fetch origin --tags`，然后运行 `corepack pnpm run developer -- status`；把 `origin` 换成实际指向规范公共仓库的远程名。
- 状态命令不联网，报告当前 checkout、HEAD、已获取的公开主线提交、领先或落后的提交数、工作树变更和可复用的验证凭据。版本号相同但主线在发行标签之后还有提交时，它不会把主线内容当成已发行制品。
- 新任务从已获取的公开主线新建分支，范围不明的未提交改动保留在原工作树；续办已有分支先核对其改动是否已进入公开主线。发布附件和线上构建指纹分别核验，本地标签或文件不能代替它们。

### 需求与设计

1. 先写清使用者、触发场景、成功结果、误操作恢复方式和权限边界。
2. 识别不可破坏的数据事实，例如流水不可静默修改、所有者唯一、二维码绑定 UUID。
3. 查阅成熟产品时提炼领域模型和交互惯例，不照搬与当前规模无关的模块。
4. 界面改动先确定信息层级、主操作、次要操作、空状态、错误状态和手机单列结构。
5. 只有同类需求重复出现并形成稳定字段集合时才增加抽象；不提前建设通用表单、工作流或插件平台。

### 调试

1. 在隔离数据中复现，记录最短操作路径和实际结果。
2. 判断问题属于前端显示、API 校验、事务写入、数据迁移还是部署配置。
3. 先运行最小相关测试或浏览器流程；修复后增加能覆盖根因的回归检查。
4. 同一轮细节调整不反复执行完整构建；实现稳定后按风险矩阵只跑一次最终门禁。
5. 生产问题先保留日志、版本、健康检查和数据库备份证据，再决定修复或回滚。

## 3. 风险矩阵

| 变更类型 | 开发中 | 完成前门禁 | 额外验收 |
| --- | --- | --- | --- |
| 纯文档 | 直接编辑 | `corepack pnpm run check:docs` | 核对命令和链接；涉及版本/产物命名时再运行 `check:naming` |
| 普通前端/文案 | 受影响页面 | `corepack pnpm run verify:auto` | 布局或交互改动检查桌面和 `390 x 844` |
| 普通后端逻辑 | 相关 API 测试 | `corepack pnpm run verify:quick` | 核对错误口径和事务边界 |
| 数据库、认证、权限、恢复、共享库存写入 | 最小回归 | `corepack pnpm run verify` | 按改动验证迁移升级、越权及失败路径 |
| 备份、交接、实例健康或更新回滚协议 | 最小回归 | `corepack pnpm run verify` | 核对清单、失败恢复、告警状态和不执行任意命令 |
| 二维码、PWA、输入法、摄像头 | 最小回归 | `corepack pnpm run verify` | 按对应文档做真机或浏览器专项验收 |
| Docker/部署脚本 | ShellCheck/配置检查 | `corepack pnpm run verify` | 有 Docker Engine 时运行隔离 smoke |
| 正式发布 | 不增加新代码 | 见下一节 | 自动包烟测 + 生产健康检查 |

`verify:auto` 会根据实际文件变化选择 `check:docs`、`verify:ui`、`verify:quick` 或完整 `verify`。单独交付高风险改动时运行完整 `verify`。同一改动直接制作候选包时，从最小回归进入 `release:prepare -- --next`，由它对升版后的输入执行本地完整验证。

GitHub `Quality` 在完整验证后运行 `corepack pnpm run test:e2e`，以桌面、900px 平板和 `390 x 844` 手机视口检查登录、二维码定位、确认登记及库存只写入一次；响应式记录列表也会确认耗材标识按设备密度统一显示或隐藏。首次在本机运行前执行 `corepack pnpm exec playwright install chromium`；测试只使用系统临时目录中的隔离数据库，失败截图、trace 和 HTML 报告位于被 Git 忽略的 Playwright 输出目录。

完整浏览器回归启用 `OPENLABSTOCK_FLOW_MATRIX=1` 时，`scripts/flow-matrix.mjs` 按稳定的 `@flow-*` 标签汇总三种视口的实际结果，输出到控制台及 GitHub 任务摘要。必测项缺失、跳过、重试才过或失败均不能放行；仅明确的桌面专属项在其他视口不适用。新增关键流程时同步登记标签和适用范围。局部调试不要启用此变量。模拟设备不能替代 Windows 实机、物理外设或独立托管环境的验收。

## 4. 正式发布

### 4.0 开发者最短路径

开发者入口已经把常用动作收敛到一个命令，避免在 `verify-auto`、`release:prepare`、`handoff` 和公开仓库脚本之间来回切换：

```powershell
corepack pnpm run developer -- status
corepack pnpm run developer -- doctor
corepack pnpm run developer -- check
corepack pnpm run developer -- release
corepack pnpm run developer -- public-check
corepack pnpm run developer -- handoff
```

Windows 可直接双击 `OpenLabStock-Developer.cmd`。入口会优先使用仓库声明的 Corepack 版本，旧环境才兼容 PATH 中的 `pnpm`；如果依赖尚未安装，还会自动执行一次 `corepack pnpm install --frozen-lockfile`，因此不要求维护者先把 `pnpm` 单独加入 PATH 或手工拼接安装命令。`release` 只生成产物；公开同步和生产部署仍是明确的后续动作，避免一次双击同时改变 GitHub 和线上服务。

推荐的开发者发布路径只有四步：

1. `OpenLabStock-Developer.cmd` → `release`：递增版本、按变更风险验证并生成带 manifest 的生产包；
2. `public-publish`：检查公开边界并显式确认推送公开同步分支，随后在 GitHub 创建或合并 Pull Request；
3. Pull Request 合并后运行 `OpenLabStock-Developer.cmd` → `release-tag`：确认公开 `main` 的版本和完整文件树与本机公开候选一致，再创建唯一标签触发 GitHub Release；
4. `OpenLabStock-Operations.cmd` → 更新：使用已有生产包或固定 GitHub Release，服务器先做数据库一致性备份，再原子切换并检查本地/公网健康状态。

运维向导在“生产包路径”处直接回车会复用仓库中最新且已有 manifest 的生产包；只有明确输入 `BUILD` 才会重新升版和打包。这样重复更新同一版本时不再意外生成新的 revision。

这些阶段不能合并成一个自动推送命令：开发者可以快速完成重复劳动，但公开代码审查、版本标签和生产切换仍保留人为确认点。

接手已验证但未发布的改动时，先在原 PR 或 Issue 核对公开 `main` 是否已经包含实现或等效修复。对有意拆出本次发版的功能，在原任务记录剩余门禁与下一次交付目标；不要把一个旧试验工作树当作完整的后续版本。

Windows 发布门禁直接测试解包后的 ZIP（含本机密码恢复和离线摄像头扫码），并在存在公开旧版本时用其校验过的 Setup.exe 实测升级。标签推送后必须确认 Release 发布任务成功且下载资产齐全，才算用户可下载；工作流失败时保留原标签，修复后使用新候选。

发布涉及界面时，实际登录检查受影响的桌面和 `390 x 844` 流程，留存截图并核对溢出、弹窗、菜单、按钮状态和控制台错误。输入法、摄像头、PWA 与二维码改动按对应的专项文档完成设备验收。制作候选包使用下面的命令。

```powershell
corepack pnpm run release:prepare -- --next
```

这条命令会在验证前临时递增版本；如果验证、打包或生产烟测失败，会自动恢复 `package.json` 的原版本，避免留下“版本已经升了但没有发布”的半成品状态。需要查看版本来源时运行：

```powershell
corepack pnpm run verify:status
```

它会分别显示工作树版本、`HEAD` 提交版本、规范公共远程的 `main` 版本、最新本地标签和当前版本的生产包证据，并根据实际阶段提示下一步：生成锁定版本生产包、公开同步、创建标签或结束。四者用途不同，不能只看压缩包文件名或某个旧标签判断线上版本。

`release:prepare` 调用 `verify:auto --full --refresh-audit`，复用有效的构建、测试、文档、公共边界和许可证结果，但每次打包前重新执行生产依赖审计。日常完整验证最多复用 24 小时内的审计结果，复用不延长有效期。`release` 会：

1. 拒绝缺少凭据、版本不一致或验证后代码发生变化的发布；
2. 拒绝覆盖已有版本的压缩包或清单，要求先递增版本或选择新的输出路径；
3. 按白名单制作压缩包并拒绝数据库、环境文件、日志和旧归档；部署端在解包前还会拒绝符号链接和硬链接，避免归档条目绕过程序目录边界；
4. 自动在临时目录解包，以生产模式创建空库并启动服务；
5. 校验健康接口、公开版本、所有者登录、结构版本和空库存；升级临时 SQLite 库后，用旧域名标签定位批次，重复提交同一笔小数出库，核对回执、余额、单笔流水和数据库完整性；
6. 把生产包和清单成对写入仓库同级的 `openlabstock-releases/`，并记录生产包 SHA-256 与生成时的源码指纹；源码仓库根目录不再积累发布归档。

普通文档修正后可以沿用运行验证结果，发布脚本会重新检查文档和公共边界。`AGENTS.md`、版本、运行代码、测试、依赖、构建配置或部署脚本变化会使对应的运行验证凭据失效。`verify:auto` 会补做必要门禁。发布脚本要求候选版本满足公开主线和标签的版本约束。

上传生产包后仍需执行一致性备份、暂存目录切换、本地和公网健康检查。生产部署不会由本地发布脚本自动触发，避免误操作。

### 4.1 公共仓库上传门禁

公共源码同步和生产部署各有独立的发布入口。源码同步按当前目的选一条命令：

| 目的 | 命令 |
| --- | --- |
| 预检公开边界和历史 | `corepack pnpm run public:check` |
| 交付离线公开源码快照和摘要 | `corepack pnpm run public:prepare` |
| 上传已确定的改动，创建供 PR 使用的分支 | `corepack pnpm run public:publish -- --message "说明本次公开改动" --push --yes --ack-history-review` |

`public:publish` 本身包含预检、完整验证和干净源码快照。分支已上传时，从对应 PR 或标签工作流的状态继续。

脚本默认只接受 `https://github.com/okoklabs/openlabstock.git`，会拒绝私有远程或不一致的 fetch/push 地址。它运行公共边界、文档、许可证和（发布时）完整验证，扫描当前候选文件中的 SQLite、环境文件、日志、发布归档、生产路径、真实地址及凭据模式，并在仓库外生成干净源码快照、SHA-256 和发布清单。`prepare` 不修改当前仓库的暂存区。

发布时程序以规范公共远程的 `main` 为父提交创建临时工作树，删除其旧文件后只复制当前通过检查的公开文件，提交到新的 `codex/public-sync-*` 分支。因此本地私有仓库的提交历史和私有远程不会成为公开提交的祖先。程序仍会提示公开基线中已存在的历史风险；`--ack-history-review` 表示理解这一边界，不会关闭当前文件扫描。发布前会自动生成不含业务数据库的 handoff 备份，失败时保留临时工作树供检查。

该流程不会把 `.tar.gz`、`.manifest.txt`、数据库、`.env` 或备份目录提交到公开仓库。合并 PR 后先运行 `corepack pnpm run release:tag` 预览；确认公开 `main` 的版本和文件树完全一致后，再运行 `corepack pnpm run release:tag -- --push --yes`。该命令只推送公开主线提交对应的一个规范标签，不会给私有 `HEAD` 打标签；标签随后触发 GitHub Actions 重新生成 Release 资产。

发布后，独立的只读任务 `verify-downloads` 从公开下载地址读取三个发行包及配套清单，核对标签提交、源码指纹、清单条目数、文件名与实际下载的 SHA-256。此步骤不安装或执行下载的程序，也不代表生产实例已升级。若检查失败，资产可能已经公开；先检查对应文件和下载服务，禁止重推已有标签。可以在该公开标签的干净 checkout 内运行 `node scripts/verify-release-downloads.mjs` 单独复核，不需要安装依赖。

## 5. 回滚与发布后确认

- 发布失败先查看服务日志和四处版本：网页侧栏、本地健康接口、对外 HTTPS 健康接口、`/opt/openlabstock/package.json`。
- 程序启动失败时切回上一程序目录；不要删除或替换 `/var/lib/openlabstock`。
- 数据迁移后的旧程序可能无法读取新结构，因此数据库问题优先从发布前一致性备份恢复到隔离环境确认，不盲目双向迁移。
- 发布完成只记录包名、版本、SHA-256、部署时间、是否回滚和异常摘要，不在 TODO 中复制整段测试日志。

## 6. 轻量效率指标

当前阶段只记录四项，不建设商业化研发大屏：

- 从明确需求到上线的大致周期；
- 每月实际发布次数；
- 需要回滚或紧急修复的发布次数；
- 生产故障从发现到恢复的时间。

每月回顾一次即可。指标用于发现等待和返工，不作为个人绩效目标。若发布耗时仍高，先看失败发生在哪个步骤，再决定是否增加自动化。

## 7. 专项文档

- [系统架构](./BUILD_ARCHITECTURE.md)
- [部署概览](../DEPLOYMENT.md)
- [Docker 部署](../deploy/docker/README.md)
- [二维码工作流](./QR_CODE_WORKFLOW.md)
- [PWA 与手机验收](./PWA_MOBILE_APP.md)
- [库存追踪模型](./INVENTORY_TRACKING.md)

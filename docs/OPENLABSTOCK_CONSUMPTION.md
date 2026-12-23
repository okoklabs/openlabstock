# OpenLabStock 版本消费与架构契约

## 当前阶段的架构决策

采用“一套库存应用源码、多个明确的运行组合、按精确版本独立发布”。这是当前维护成本最低且可验证的路径；它不是要求立即拆成多个仓库、多个 npm 包或微服务。Windows 便携版、Setup.exe 与 Linux 自托管先继续共用公共应用。托管层只在确有身份、租户和存储差异处提供私有组合与适配，不复制库存业务规则。

落地顺序以最小、可回退的边界为准：

1. 让每个公共发行物和运行实例能显示并验证其来源版本/提交；公共 tag、归档、Windows 包及 `/api/health` 应能相互核对。
2. 由托管组合固定消费一个已发布的公共版本，不消费浮动分支或 `latest`；升级先通过隔离环境和共同应用契约，再单独提升线上版本。
3. 用部署能力配置驱动通用界面，不以域名推断运行模式；对公共 SQLite 和托管存储运行相同业务契约测试。
4. 只有当稳定的模块边界和独立测试/发布需求已在上述路径中得到验证，再抽离 `server.mjs` 的组合根或将 core/workbench 发布为独立包。

这样既能得到可追踪、可回滚的版本消费链，又避免在仍快速迭代时先引入包版本协调、跨仓联调、服务间协议和额外发布流水线。若后续证明共享代码无法独立测试或部署，再基于实际痛点拆分，而不是预先按目录图重写。

### 参考项目与适用边界

- [Bitwarden 客户端环境配置](https://bitwarden.com/help/change-client-environment/)允许相同客户端选择官方托管或自托管服务地址；可借鉴“产品客户端共用、运行环境显式配置”，不需要为每种部署复制客户端。
- [Nextcloud 桌面同步客户端](https://docs.nextcloud.com/server/stable/user_manual/en/desktop/index.html)连接 Nextcloud Server 同步本地文件，并显示离线/同步状态；其[文件冲突处理](https://docs.nextcloud.com/server/stable/user_manual/en/desktop/conflicts.html)是文件级规则，不能直接照搬为库存流水冲突策略。

这些案例支持的是共享产品能力、显式配置和独立部署/升级路径，并不能证明任何项目都应使用相同仓库数量。对 OpenLabStock 来说，最省维护的阶段性做法是先保持公共应用主仓与独立私有组合，等实际的发布、测试或部署痛点证明需要时再拆包。代码仓库边界也不是授权边界：OpenLabStock 使用 AGPL-3.0-only，托管组合及其对公共程序的修改仍须单独完成许可证审查；物理拆仓本身不会消除许可义务。

状态：已采用。本文把公共 OpenLabStock、单机版、自托管服务器和 OKK Lab 托管版之间的关系固定下来，避免“改了很多版但线上不知道用了哪一版”。

## 1. 交付形态与代码现状

下表说明希望维持的产品边界。Windows 与 Linux 自托管形态由当前公共应用实际提供；OKK 专属部署与 SaaS 行描述目标组合，不代表本公共仓库含有或已验证那些私有实现。

| 交付形态 | 运行组合 | 数据边界 | 发布来源 |
| --- | --- | --- | --- |
| Windows 便携版 / Setup.exe | 本地账号 + 单实验室 + SQLite | 一台电脑本地实例 | GitHub Release 资产 |
| Linux/Docker 自托管 | 本地账号 + 单实验室 + SQLite | 一个部署实例 | GitHub Release 生产包或镜像 |
| OKK Lab 专属部署 | OKK 账号/团队上下文 + 托管适配器 | 一个团队租户 | 私有组合根消费公共版本 |
| OKK Lab SaaS | OKK 账号、权益、团队路由 + PostgreSQL/RLS | 共享数据库中的租户 | 私有组合根消费公共版本 |

公共仓库提供一套可独立运行的单实验室应用。OKK 的身份、租户、计费、PostgreSQL/RLS、监控和运营控制面按架构目标留在私有组合根；本仓库无法证明私有组合根当前的版本消费和发布状态。

## 2. 哪些代码共享，哪些代码隔离

可以共享并应回流公共仓库的内容：

- 库存数量、状态、有效期、二维码定位、流水和导入导出规则；
- 出入库事务、幂等、仓库同步协议和冲突语义；
- 工作台的表格、登记表单、扫码流程、键盘模式和响应式可访问性；
- SQLite 适配器、备份恢复、迁移和公共部署脚本；
- 不带客户数据的通用测试、契约测试和基准工具。

只能留在 OKK 私有组合根的内容：

- Fine/OKK 身份认证和登录跳转；
- 团队、成员权益、租户解析和客户门户；
- PostgreSQL 连接池、RLS、租户级备份恢复和计费；
- 生产域名、监控、密钥、实例注册表和运维编排；
- OKK 专属营销页、运营控制面和不适用于自托管的品牌流程。

如果一个视觉或交互改进不依赖 OKK 身份、租户或商业能力，它应先落到公共工作台，再由 OKK 消费；如果只服务于 OKK 托管运营，则留在私有层。不要在两个仓库复制同一份库存组件后分别修 bug。

## 3. 版本消费链路

公共仓库发布不是 OKK 线上部署。采用以下单向、可回退链路：

```text
OpenLabStock PR
  -> main
  -> tag / GitHub Release
  -> 私有组合根更新精确 tag 或 commit
  -> OKK 隔离环境构建
  -> 共享契约、租户隔离和公网回归
  -> 生产提升
```

每个运行实例的 `/api/health`、`/api/bootstrap` 和 `/api/public-settings` 都返回 `build`：

- `appVersion`：应用发行版本；
- `sourceCommit`：构建时注入的源码提交（可为空）；
- `packages.core` 与 `packages.contracts`：共享核心包版本；
- `deployment`：身份、存储和部署组合；
- `capabilities`：人工登记、二维码、仓库终端、仓库同步和备份恢复能力。

因此 OKK 部署验收不能只看网页有没有变化，而要记录实际运行的公共核心版本和提交。线上仍显示旧版本时，说明私有组合根尚未完成依赖提升或生产切换，不能把它误认为公共仓库没有更新。

### 核对正在运行的版本

在维护端使用本仓库的检查脚本，读取目标实例的普通健康响应。标签和完整提交必须来自独立审核过的发布记录，不从待检查的响应反推。例如，核对本机的 r10 公开发行包：

```bash
curl -fsS --max-time 5 http://127.0.0.1:4388/api/health | node scripts/verify-runtime.mjs 20261223-r10 5d53e47544e709095e418c7fc85772caa78dc7b1 self-hosted
```

脚本从标准输入读取 JSON，不自行连接实例。通过时只打印标签、提交和模式；响应无效、已过期、版本或完整提交不匹配、组件版本缺失、身份与存储组合错误时退出码非零。没有嵌入提交号的本地构建不能通过精确核验。托管组合传入 `hosted`，不能声明本机登记终端或本地备份恢复能力。

若维护端有对应的本地 Git 标签及可信发行清单，可将上例的标签和提交替换成 `--manifest OpenLabStock-production-20261223-r10.manifest.txt`，模式仍须独立指定。该方式和[升级演练](./ENGINEERING_WORKFLOW.md)共用清单校验；健康响应只能证明实例自报的版本与提交，不能替代归档文件校验。

需要同时锁定组件版本时，调用 `verifyRuntime(health, { tag, commit, mode, packages: { core, contracts } })`，将组件版本取自固定提交的包清单。核对的是运行实例自报的构建信息，不替代归档 SHA-256 核对、隔离环境业务验收或部署回退演练。

部署脚本在 `verifyRuntime` 通过后，复用同一份健康响应，调用同模块的 `await verifyPublicSettings(health, response)`。传入匿名 GET `/api/public-settings` 的原始 Fetch 响应，禁用重定向并设置超时。检查要求 HTTP 200、`Cache-Control: no-store`、应用版本和完整构建信息一致。旧版升级前可记录旧策略；切换到采用此契约的新版后必须通过。不要将公开设置内容或登录信息写入发布记录。

## 4. 更新和回流规则

1. 发现通用库存 bug：在 OpenLabStock 公共仓库修复，补回归测试，合并并发布。
2. 发现 OKK 租户或 Fine 登录 bug：在私有组合根修复，不把身份实现复制进公共仓库。
3. OKK 需要通用 UI 改进：先判断是否可脱离品牌/租户运行；可以则回流公共工作台，不能则保留私有壳层。
4. 公共版本升级后，OKK 先在隔离租户运行同一套应用契约测试，再切生产；失败时回到上一公共版本和上一私有组合根构建。
5. 自托管用户只升级 GitHub Release；便携版和 Setup.exe 都从同一公共版本构建，不另外维护桌面源码。

未发布的试点格式可以重新定版，但已有试点或生产数据在升级前必须备份；回退始终回到“旧程序 + 旧数据库备份”这一可验证组合，而不是把新程序强行指向旧库。

## 5. 当前仓库状态与未完成边界

- `packages/core` 和 `packages/contracts` 已存在，但仍处于逐步抽取阶段；`server.mjs` 仍是较大的自部署组合入口。
- 公共发行物明确排除 OKK hosted adapter，因此发布公共版本不会自动让 OKK Lab 获得 SaaS 能力；托管组合必须显式升级其固定依赖。
- `/api/health` 等接口提供构建来源字段。公开预览 `20261214-r1` 已从标签提交 `bc75c5a13b03f734811f216a2372ab389e9c8a27` 构建；GitHub Actions 的生产包、Windows 便携版、安装器和发布任务均成功。未嵌入来源的本地开发构建仍可能没有 `sourceCommit`。托管版本提升仍需在目标环境独立验收。
- `packages/core` 目前承载一部分领域规则与用例，`packages/contracts` 承载存储/分页/仓库同步契约；这不是完整的应用服务层。`server.mjs` 仍集中大量 HTTP 路由和库存事务编排。
- `src/storage/open.mjs` 仅在测试或显式注入 PostgreSQL adapter 时允许选择 PostgreSQL；公开发行物不含该 adapter。当前公共仓库没有可运行的 PostgreSQL SaaS 存储层、租户控制面或共享租户容量测试。
- 公共 SQLite 和登记机使用同一套仓库同步协议。托管接收端独立验收；登录后由服务端通过 `warehouseSettings: receiver` 指示配对管理入口，公开配置不披露团队、成员或配对状态。
- 工作台从 `/api/bootstrap` 读取 `build`，未登录（401）时从 `/api/public-settings` 读取同一契约。两者都必须提供 `format: 1`、`product: openlabstock`、`deployment` 和布尔能力 `capabilities.warehouseTerminal`、`capabilities.backupRestore`。仅接受 `self-hosted/local/sqlite` 和 `hosted/fine/postgres` 两种组合，登录入口与团队样式按组合选择，不再从域名推断。缺失或矛盾时提示重新加载，不回退到本地登录。托管端升级时先提供这两个接口，再切换工作台资源。
- 本机备份限自托管所有者；仓库登记还要求服务端返回 `warehouseSettings: terminal`。配对管理由 `warehouseSettings` 决定，首次配对时 `warehouseSync` 仍可能为 `false`。这些显示规则不替代服务端授权。

### 成员目录：沿用 SQLite 与现有拉取协议

独立单机只写本机 SQLite。配对终端通过同一套 HTTP 接口连接自托管 SQLite 或托管 PostgreSQL。生产同步必须能完全使用免费开源组件，不引入第二份本地数据库、付费适配器或额外同步服务。以下方案不能直接满足这组约束：

- [PowerSync](https://docs.powersync.com/intro/powersync-overview) 的客户端 SQLite 不等于支持 SQLite 作为上游源库；当前不能直接覆盖两类服务端。
- [Electric](https://electric-sql.com/docs/guides/writes) 适合 PostgreSQL 下行，写入仍需应用接口；会留下另一条 SQLite 下行路径。
- [PouchDB](https://pouchdb.com/faq.html) 的原生同步要求 CouchDB 兼容接口，现有两类接收端都需适配。

SQLite 两端各保存一个最多 1 MiB 的快照，按内容版本恢复增量基准。断点缺失、损坏、超限或版本不匹配时重新读取完整快照，不重放库存流水。托管端须单独验收，不能据此推断 PostgreSQL 的重启行为。

在源码根目录运行 `node tests/benchmarks/directory.mjs`。使用 1,000 名合成成员和空库存，经本机 HTTP 在真实 SQLite 两端同步。每轮依次验证初次接收、无变动、单人停用、同批修改首尾两人，以及两端重启后名单不变和只改一人。重启使用新子进程，只保留磁盘数据；这不是断电测试。每步核对全部成员 ID、姓名、分组和启用状态。

三轮中每次非首次拉取的 JSON 响应总量均须小于 1 KiB。一次本机测量中，初次接收为 120,223 字节，重启后名单不变为 273 字节、只改一人为 537 字节。脚本另报三次耗时中位数，不以本机延迟作为通过条件。

终端仅在持有对应快照时声明 `delta=1&sparseMembers=1`。名单 ID 顺序不变时，服务端可用 `changes.members.byId` 发送分散变更的完整成员行（本例原连续区间传输 120203 字节）。增删、重排、未声明支持时仍可用连续区间或完整快照。终端拒绝重复或未知 ID，恢复后仍校验字段和整份内容版本；异常时不提交，下次重新读取。此优化不更改库存写事务、补传或回执。

### 首次迁入与日常配对

同一份库存只有一个接入流程。空电脑从服务器下载，同源电脑核对库存和历史后原地接入；只有目标为空且所有者签发迁入码，才允许把本机库存和历史发送到服务器。双方有独立流水时停在差异核对，不按名称合并、不覆盖余额，也不另建可写库存。

- 配对能力不代表可迁入。托管团队设置只能在接收端提供 `authorizeWarehouseMigration` 且当前操作者、目标状态都允许时返回 `canMigrate: true`。生成 `migration-code` 时必须重新核对所有者与空库存，授权限时、绑定设备和团队；普通配对不授权上传历史。
- `POST /api/warehouse-sync/migrate` 只使用服务端解析的团队。先调用 `authorizeWarehouseMigration({ teamSlug, authorization, ticket })`，通过后再解包。公共层按 [传输字段](../packages/contracts/src/warehouse/migration.mjs) 和 [库存规则](../packages/core/src/domain/inventory/migration.mjs) 核对摘要、分组、当前关联与数量；历史快照无需对应仍在职的成员。不得迁入密码、个人码、卡片、会话或管理员权限。
- 适配器的 `grant.commit(snapshot)` 在一致性备份后，按租户串行化首次迁入。在同一事务内复核授权、设备、目标仍为空且没有迁入回执，保留服务器所有者，写入后复核余额，持久化摘要回执并消耗授权。失败整笔回滚；提交成功才返回 `{ digest }`。丢失响应时先通过原配对流程核对回执，不能再次追加历史。
- 公共测试覆盖 SQLite 实写和模拟托管接口，不是 PostgreSQL 验收。真实托管端启用前要在隔离库测试双租户、并发迁入、授权过期、写入中断和回执丢失。未实现时仍可普通配对，不显示迁入入口。

首次核对时，服务器可在已授权的历史核对响应中返回 `migrationAvailable: true`，用于提示用户找所有者生成或更换迁入码。它不代替 `migrationReady`、有效迁入凭证或写入时的授权校验。当前库存逐字段比较，忽略对象字段排列，但保留记录顺序、字段类型和历史摘要核对；传输摘要仍基于原始序列化顺序。

#### 两端历史不同的只读核对

首次接入仍以完整历史摘要和当前库存为准。只有本机所有者主动核对时，登记机才在首次基线请求的 `initialize=1&history=1` 上增加 `historyIndex=1`。接收端必须先校验设备和仓库归属，托管适配器须在同一租户快照中读取数据。日常拉取、补传和普通测试连接不下发逐笔索引。

[历史核对契约](../packages/contracts/src/warehouse/history.mjs) 按固定表序、表内编号顺序读取[公共投影](../packages/contracts/src/warehouse/migration.mjs)。每项只包含带表名的记录编号摘要和内容摘要。索引仅用于说明差异，不是合并依据、授权或回执。超过 32,768 笔返回空值而非截断；缺失、格式错误或重复键时不显示统计。服务器明细不进入登记机，浏览器仅收到核对所需的展示字段和临时标识。各类分页沿用同一份有时限的所有者会话预览，重新测试会替换旧清单。

[库存试算](../packages/core/src/application/inventory/merge-preview.mjs)在本机进行，不要求服务器增加写接口。只在索引完整、存在本机未匹配编号的流水、无待补传且无同号内容冲突时生成计划。向本机 `/api/warehouse-sync/settings` 提交 `review-estimate`、`planId`、`confirmed` 档案候选键列表和两个互斥的计划内序号列表（`include` 计入，`recorded` 已登记），不接受客户端提供的数量或目标编号。仅原所有者会话可用，有效期从核对起算 10 分钟；重新试算会替换上次结果分页，若本机库存、目录或历史已变化则要求重新核对。序号在分页、搜索、按时间重排前分配；越界、重复、互相冲突和不可试算的序号一律拒绝。只有整项核对完的耗材才以服务器快照为起点，按发生时间应用明确选入的普通出入库，复用正式数量规则。计入、排除、已登记三项合计等于本机编号未匹配的记录总数；待核对是排除的子集。历史姓名及来源或去向仅从本机读取，核对选择不写入流水。试算结果不是实时余额，也不构成可提交的导入计划。

### 独立流水合并：内部事务契约

[合并模块](../src/server/warehouse-merge.mjs)目前只在[隔离 SQLite 测试](../tests/warehouse-merge.test.mjs)中通过进程内传输执行写入，**未开放合并 HTTP 接口或网页提交**。空服务器首次迁入仍走独立授权；普通配对码不授予合并权限。

- 只有原所有者会话最近一次完整试算（没有未决、未匹配或无法核算的流水，至少一笔可计入）可准备清单。发送前使用两端最新档案、余额、历史摘要和设备范围重建对应关系。只发送选入的普通流水；保留历史编号、时间、姓名、耗材名和分组名，关联编号按核对结果转换。不能覆盖或删除旧记录。
- 本机与接收端各自先创建并校验备份。接收端要求独立的所有者确认，绑定范围、清单摘要和有效期。在写事务中复核并按发生时间执行原数量登记规则，流水、余额、回执及审计一起提交或回滚。同一摘要重试只读原回执。
- 本机发送前持久化摘要、笔数、设备范围和所有者编号，不保存配对码。未收到匹配回执时禁止再发；重启后只向原接收端查询。未找到回执不代表未提交。备份用于人工恢复，不能为了回退一次合并自动覆盖后续登记。
- 启用前仍须完成双方授权交互、有限时的传输与回执查询、可证明未提交时的取消、合并后本机档案与历史的接续以及真实网络和恢复演练。不能把试算标识当作写入许可。

### 复用数量库存契约

从固定提交的源码 `tests/contracts/quantity-inventory.mjs` 导入 `quantityInventoryContract`，传入 Node 的 `test` 与 `openFixture(t)`。在源码目录运行 `node --test tests/quantity-inventory-sqlite.test.mjs` 可验证 SQLite 参考实现。测试使用隔离数据，生产包不包含根目录下的 `tests/`。

- 每次 `openFixture` 创建独立空实验室，提供不同组织的成员 `actor`、管理员 `other`、写事务 `run(operation)`、提交后查询 `read` 和重复流水主键错误匹配器 `duplicateLedgerError`。同一测试可同时持有两个实验室。通过 `t.after` 清理。
- `run` 将同一事务内的 `readMaterial(id)`、`readMaterials()`、`readGroup`、`readTransaction`、`hasTransactionCorrection` 和 `write` 传给用例。按 ID 查询应返回当前实验室的单条耗材或 `null`，含归档状态。名称查重和整批导入仍读取目录。`read.balance(id)`、`read.transaction(id)`、`read.transactionCount()` 从已提交数据核对结果。托管端必须使用自身的真实事务和并发控制，不能在测试中借用 SQLite 队列串行化请求。
- 两人同时领取最后一件、两次同时更正同一单，都应一笔成功、一笔业务冲突，且只追加一笔流水。两个 SQLite 实例独立记账只证明单机边界，不证明共享库的租户隔离。

### 复用仓库补传接收端

- `parseWarehouseOperation` 校验并规范化仓库终端提交。`applyWarehouseOperation` 统一处理回执重放、成员及课题组核对、批次冲突和调减/作废。配对授权、数据库事务和库存登记仍由接收端适配器负责。
- 冲突回执不带成功流水编号。可省略 `balances`；如提供，只能列出原单按数量登记的耗材，每种至多一条，余额为有限非负数。登记机收到异常回执时保留原单。并发复核同一轮次时只有一个决定可生效，相同决定重放原回执，不同决定返回 409。
- 调用方先从验证过的设备配对确定仓库和租户，再在单一写事务中执行用例。适配器在查回执之前锁住对应设备或回执键，即使该回执还不存在；库存登记沿用在线写入的并发控制。业务冲突先回滚整个批次，再在外层事务提交冲突回执；未知异常回滚外层事务。不要直接复制账本、覆盖余额或在提交前发送回执。
- 源码目录中的 `tests/contracts/warehouse-receiver.mjs` 导出 `warehouseReceiverContract`，以 `openFixture(t)` 提供真实设备请求、库存登记和已提交账本查询。从源码目录运行 `node --test --test-name-pattern="warehouse receiver contract" tests/api.test.mjs` 可启动隔离 SQLite 接收端；生产包不包含测试。多租户接收端须在同一个隔离数据库中用不同租户验证同一契约，另验物理终端断网后的补传。SQLite 通过不等于托管或线上已验收。

- 夹具提供 `updateMember({ name })` 和 `updateMember({ active })`，通过各自的管理端更新测试成员。目录契约接受完整快照或增量，检查改名、停用、重新启用和停用后拒绝登记，操作期间余额与流水不变。
- 登记机联验（仅源码仓库 `tests/contracts/warehouse-terminal.mjs`）随接收端契约运行。它启动独立 Node 进程和临时 SQLite 库，通过本地转发器将设备请求交给同一 `deviceRequest`。只替换配对目标地址，不替换仓库、设备、凭证或服务器回执。先离线登记两种耗材，再让第一笔库存不足、第二笔服务器提交成功后断开连接；停用成员并重启登记机，重传必须拿回同一回执。核对停用生效、库存未被提前覆盖、作废后余额恢复且没有重复流水。两仓用例同时核对首次配对、普通快照和带账号的目录。
- 托管测试入口在隔离环境中导入公共源码的 `warehouseReceiverContract(test, openFixture)`。每个夹具需提供独立测试仓库的 `pairing`（`warehouseId`、`deviceId`、`token`）、`member`（`id`、`groupId`）、`deviceRequest(path, { method, token, body })`（返回 `{ status, body }`）、`seedMaterial(quantity)`、`moveStock(id, type, quantity)`、`readBalance(id)`、`readLedger(id)` 及上述成员更新操作。每次运行只使用合成数据；请求经真实租户路由与事务，禁止在夹具内伪造回执或复用生产配对。公共源码按冻结锁文件安装并构建，终端进程不继承托管环境变量。

## 6. 托管版本提升门槛

仓库接收端的双仓用例要求两个夹具配对到不同的仓库，托管实现应将它们放在同一个隔离 PostgreSQL 数据库中的不同租户。两个设备提交相同的登记编号时，各自只能查到自己的回执和余额；日常快照只返回所属仓库的耗材、组织及登记所需的成员信息，默认不返回登录账号。已验证设备显式请求 `accounts=1` 时可返回登录名，不能返回密码、会话或管理权限。不能用两套互不相连的 PostgreSQL 数据库代替这项验收。

在把 OKK 线上切换到新的公共版本前，必须同时具备：

- SQLite 与 PostgreSQL 对同一应用契约的测试结果；
- 跨租户读取、写入、导出、同步和恢复拒绝测试；
- 共享工作台的桌面、手机和仓库键盘模式回归；
- 版本/提交/数据库结构/备份状态的线上验收记录；
- 一键回到上一版本的程序和数据备份。

没有这些证据时，“GitHub 已更新”与“OKK 已更新”必须分开表述。

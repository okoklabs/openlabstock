<div align="center">
  <img src="./public/icons/openlabstock-192-v1.png" alt="OpenLabStock 标志" width="88" />
  <h1>OpenLabStock</h1>
  <h2>让实验室库存真正跟得上实验台</h2>
  <p>从普通耗材到高价值、可复用或需逐件追踪的实验室物品，把出入库、扫码登记、盘点与追溯放进同一个工作台。</p>
  <p><strong>简体中文</strong> · <a href="./README.en.md">English</a></p>
  <p>
    <a href="https://github.com/okoklabs/openlabstock/actions/workflows/quality.yml"><img src="https://github.com/okoklabs/openlabstock/actions/workflows/quality.yml/badge.svg" alt="质量检查" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-0b7a63" alt="AGPL-3.0-only 许可证" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.12-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.12 或更高版本" />
    <img src="https://img.shields.io/badge/status-public_preview-e6a23c" alt="公开预览状态" />
  </p>
  <p><a href="#快速启动"><strong>快速启动</strong></a> · <a href="./DEPLOYMENT.md"><strong>部署文档</strong></a> · <a href="./ROADMAP.md"><strong>路线图</strong></a> · <a href="./CONTRIBUTING.md"><strong>参与贡献</strong></a></p>
</div>

## 选择部署方式

- **OKK Lab 云托管**。OKK Lab 为课题组托管 OpenLabStock，负责服务器部署和日常运行。团队负责人可申请开通，开通后通过团队专属网址使用。[了解 OKK Lab 云托管](https://okklab.com/)
- **自行部署**。OpenLabStock 采用 AGPL-3.0-only 许可证。可在自己的服务器上运行并管理数据。[查看自部署指南](./DEPLOYMENT.md)
- **Windows 单机或仓库共用电脑**。从 [GitHub Releases](https://github.com/okoklabs/openlabstock/releases) 下载 Windows x64 的 **Portable EXE**，双击即可打开工作台。需要开始菜单快捷方式时可选 **Setup EXE**。两者都内置 Node.js。没有服务器也能管理成员、盘点、出入库、导出和备份。共用电脑可设置启动时直接进入仓库登记，断网仍能扫码或手工填写。[仓库登记指南](./docs/WAREHOUSE_TERMINAL.md)

![OpenLabStock 产品封面：普通耗材按数量，高价值或可复用物品按单件](./docs/assets/openlabstock-readme-hero-v2.png)

## 当前数据架构

GitHub 源码提供单实验室自部署应用：本地账号、独立 SQLite 数据库和独立备份。OKK Lab 托管服务是另行运营的产品。公共版本的产品范围、两种模式的代码职责和建议目录结构见[部署模式与代码边界](./docs/DEPLOYMENT_MODES.md)。

## 实验室库存真正难的，不是做一张表

<p align="center"><strong>信息散、更新慢、发生了什么说不清，才是库存失真的开始。</strong></p>

在线表格可以统计“还有多少”，但很难长期回答：谁领用了、具体用了哪一件、为什么出现差异、填错后怎样规范纠正。OpenLabStock 把这些日常问题做成明确流程，而不是继续增加更多互相联动的表格和表单。

<table>
  <tr>
    <td width="50%">
      <h3>扫码就到，确认才扣</h3>
      <p>把二维码贴在耗材或盒子上。微信或系统相机扫码后直达登记界面，成员确认数量、去向和时间后才写入库存。</p>
    </td>
    <td width="50%">
      <h3>普通耗材算数量，重点物品追单件</h3>
      <p>手套、枪头保持简单；高价值、可复用或质量敏感的物品再按盒号、格位、状态与自用人追踪。</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <h3>状态不变，也能记录一次使用</h3>
      <p>“使用”是事件，“状态变化”是生命周期。可复用物品被多人使用时，不必伪造状态变化也能留下事实。</p>
    </td>
    <td width="50%">
      <h3>填错可以更正，历史不会消失</h3>
      <p>错误登记通过反向更正处理；原记录、纠正原因和后续变化都保留，盘点与管理员操作也能追溯。</p>
    </td>
  </tr>
</table>

## 把登记入口贴到耗材上

![OpenLabStock 扫码登记流程：盒子贴码、手机扫描、确认后保存](./docs/assets/openlabstock-scan-workflow-v2.png)

二维码绑定不可变的耗材或库存单元 UUID，而不是可能被修改的名称。扫码只负责定位，不会绕过登录、数量确认和后端校验，也不会发生“一扫就误扣库存”。

## 常用功能，开箱就能用

<table>
  <tr>
    <td width="33%"><h3>出入库与领用</h3><p>入库、领用 / 使用、来源与去向、备注和发生时间统一生成流水。</p></td>
    <td width="33%"><h3>安全库存预警</h3><p>逐耗材设置安全库存线，在总览和库存页及时看到需要补货的品类。</p></td>
    <td width="33%"><h3>搜索与我的记录</h3><p>搜索耗材、盒号、格位、状态或成员；成员可以快速回看自己的登记。</p></td>
  </tr>
  <tr>
    <td width="33%"><h3>Excel / CSV</h3><p>受控导入当前库存，导出库存、完整流水和组织消耗统计。</p></td>
    <td width="33%"><h3>盘点与差异复核</h3><p>创建盘点批次、冻结账面快照、登记实盘数量并解释差异后再调整。</p></td>
    <td width="33%"><h3>权限、审计与备份</h3><p>四级角色由后端校验，关键管理操作留痕，并提供 SQLite 一致性备份与受控恢复。</p></td>
  </tr>
</table>

此外还包括耗材归档与恢复、分页流水、库存预警、分组与成员标签、自定义品牌、二维码标签下载与打印、数据库完整性检查、PWA 和健康检查。

## 普通耗材保持简单，重点物品才追到单件

| 库存模型 | 适用对象 | 系统记录什么 |
| --- | --- | --- |
| **普通数量** | 手套、枪头、试剂瓶、离心管 | 当前数量、安全库存、入库与领用流水 |
| **按状态统计** | 可清洗滤芯、石英比色皿等需要区分状态但不需要盒号的物品 | 各状态、开放或自用范围下的数量 |
| **按库存单元追踪** | 精密探针、参比电极、校准件、传感器模块、批次和序列化物品 | 盒号或单元、精确位置、状态、自用人、可选有效期和每次使用事件 |

这三种模型共用同一套成员、权限、流水、盘点、审计和备份能力。团队可以先从普通数量库存开始，只在确实需要时为某类耗材启用状态或单元追踪。

批次级有效期按库存单元选填；未填写有效期的库存单元不会提醒。每种耗材可独立设置提前提醒天数，默认 30 天。过期数量仍保留在总库存和历史流水中，但不会计入开放可用库存；过期批次不能继续入库、使用或出库，需先登记处置或由管理员维护。

### 哪些物品值得逐件追踪

只要下面任意一项成立，逐件或按批次追踪通常就有价值：

- **单件价值较高**：丢失、损坏或误领的成本明显高于一次登记的成本。
- **需要重复使用**：当前状态、累计使用和最近使用人会影响下一次实验。
- **需要再次找到同一件**：物品有盒号、格位、序列号或固定位置。
- **质量、安全或校准敏感**：批次、有效性、责任人或处置原因需要追溯。

常见例子包括精密探针与探针卡、石英比色皿、参比电极、可清洗滤芯、校准标准件、参考样品、传感器模块、微流控芯片、专用色谱柱、样品托与夹具、气瓶和小型工具套件。若这些条件都不成立，就继续使用普通数量模式，不给成员增加逐件登记负担。

## 一个代表场景：一盒 50 根，也能知道 2-3 发生了什么

<table>
  <tr>
    <td width="68%">
      <img src="./docs/assets/openlabstock-probe-tablet.png" alt="OpenLabStock 平板端探针库存明细" />
      <br /><sub><strong>平板横屏：</strong>盒子默认折叠，展开后查看开放、自用与不同状态的格位明细。</sub>
    </td>
    <td width="32%">
      <img src="./docs/assets/openlabstock-probe-mobile.png" alt="OpenLabStock 手机端探针库存明细" />
      <br /><sub><strong>手机端：</strong>同一套 50 根探针流程压缩为紧凑的 Material 3 操作界面。</sub>
    </td>
  </tr>
</table>

- 同一个物理盒内可以同时存在全新、已启用、不可用、开放使用和成员自用的探针。
- 可按耗材、盒号、完整编号、格位、状态或成员搜索，`2-3` 可以成为真正可查询的位置。
- 可用库存优先展示，不可用明细折叠收起，减少手机端滚动负担。
- 状态名称可以由库存管理员配置；处置、状态变化、使用范围变化与重复使用分别留痕。

## 桌面、平板、手机都能做正事

OpenLabStock 采用紧凑的 Material 3 工作台，不把手机端做成只能查看的附属页面。成员可以扫码、登记和查询，管理员可以盘点、维护库存单元与处理异常。受限联网型 PWA 可安装到桌面，但 Service Worker 不缓存、排队或重放库存写请求。

README 中的产品界面来自实际运行的应用和隔离的合成数据；扫码流程图按同一界面结构绘制，不包含生产数据库或真实成员资料。

## 适合哪些团队

- 仍在用在线表格、在线表单或群消息联动管理耗材的科研团队。
- 同时存在普通数量耗材和高价值、可复用或质量敏感物品的实验室。
- 需要成员自助登记，但又希望库存管理员能盘点、纠错和审计的公共平台。
- 希望数据留在自己的服务器，并能直接备份 SQLite 文件的小型或中型团队。

OpenLabStock 当前定位是单实验室或单组织的库存工作台，不试图替代大型多仓 ERP、采购财务系统、LIMS 或电子实验记录本。

## 快速启动

想试用自部署版，可以从 [GitHub Releases](https://github.com/okoklabs/openlabstock/releases) 下载 `OpenLabStock-production-*.tar.gz` 和对应的校验清单，按 [Docker 首次安装](./deploy/docker/README.md#首次安装)启动。下面的命令用于从源码开发和测试。

要求 Node.js `>=22.12.0`，以及仓库声明的 pnpm 版本。

```bash
git clone https://github.com/okoklabs/openlabstock.git
cd openlabstock
corepack pnpm install --frozen-lockfile
corepack pnpm run verify:quick
corepack pnpm run build
corepack pnpm run start
```

打开 <http://127.0.0.1:4388/>。仅本地非生产数据库会创建两个演示账号：

- 系统所有者：`admin` / `admin123`
- 普通成员：`student` / `demo123`

生产模式不会创建这些演示密码。第一次生产启动必须通过文档规定的环境变量设置独立的所有者密码。运行数据默认保存在被 Git 忽略的 `data/` 目录。

## 部署与运维

- [部署概览](./DEPLOYMENT.md)：Node/systemd、HTTPS、持久数据、备份、更新和回滚边界。
- [Docker 部署](./deploy/docker/README.md)：仅环回地址监听、数据与备份卷、健康检查和隔离烟测。
- [systemd 安装与更新](./deploy/systemd/README.md)：固定版本安装、更新、备份、回滚和 doctor。
- [Windows 运维向导](./deploy/windows/README.md)：双击仓库根目录的 `OpenLabStock-Operations.cmd`，配置 SSH、上传发布包、更新、备份、回滚和生成 handoff。
- [生产包约定](./deploy/PRODUCTION.md)：发布内容、版本、完整性清单和独立解包启动。
- [版本与命名规范](./docs/RELEASE_NAMING.md)：package 版本、Git tag、生产包、镜像、备份和 handoff 的对应关系。
- [AI / 维护者交接备份](./docs/HANDOFF_BACKUP.md)：保存完整 Git 历史、源码、当前改动、文档和恢复说明，不携带数据库或环境凭据。
- [部署模式与代码边界](./docs/DEPLOYMENT_MODES.md)：自部署单实验室应用与托管服务的职责、目录边界和验收顺序。
- [后台管理决策](./docs/ADMIN_CONSOLE_DECISION.md)：为什么暂不做公共客户后台，以及未来控制面的触发条件。

开发者日常不必记住所有底层脚本。Windows 可以双击仓库根目录的 `OpenLabStock-Developer.cmd`；如果本地还没有 `node_modules`，入口会自动按 `pnpm-lock.yaml` 安装依赖。终端统一入口如下：

```bash
corepack pnpm run developer                 # 菜单
corepack pnpm run developer -- doctor       # 检查 Node、Git、Corepack 和依赖状态
corepack pnpm run developer -- status       # 查看版本和验证状态
corepack pnpm run developer -- check        # 按变更风险验证
corepack pnpm run developer -- release      # 升版、完整验证并生成生产包
corepack pnpm run developer -- public-check # 检查公开边界
corepack pnpm run developer -- handoff      # 生成 AI / 维护者交接包
```

按目的选择一条路径即可，不需要每次把所有命令连续执行：

| 目的 | 最短路径 |
| --- | --- |
| 日常改代码 | `corepack pnpm run developer -- check` |
| 生成正式生产包 | `corepack pnpm run developer -- release` |
| 审查公开内容 | `corepack pnpm run developer -- public-check` 或 `public-prepare` |
| 推送公开同步分支 | `corepack pnpm run developer -- public-publish --message "说明" --push --yes --ack-history-review` |
| 交接或维护快照 | `corepack pnpm run developer -- maintenance` |

`public-check` 和 `public-prepare` 只读；只有 `public-publish` 带齐确认参数时才会创建并推送公开同步分支。

`release` 只生成已验证的生产包，不会自动上传、部署或推送 GitHub。公开仓库同步必须显式使用 `public-publish` 并经过 GitHub Pull Request；生产服务器更新仍使用 Windows 运维向导或 `deploy/openlabstock.sh`。

推荐的最短发布路径是：开发者入口选择“升版并生成生产包”，公开发布入口选择“检查并推送公开同步分支”，合并 PR 后选择“核对公开主线并发布版本标签”，最后在运维向导中选择已有生产包或固定 GitHub Release 更新。各阶段分别保留公开边界审查、GitHub 审核、标签核对和生产前数据库备份，不把高风险动作隐藏在一次不可逆的双击里。

运维向导已经生成过生产包时，生产包路径直接回车会使用本地最新的 `.tar.gz + .manifest.txt`；只有输入 `BUILD` 才重新升版。重复部署不会因为一次回车又产生新的 revision。

多实例运维可以先使用受限的本地代理协议运行就绪检查、查看健康状态、执行一致性备份或生成待审核的更新/回滚任务：`corepack pnpm run instance-agent -- doctor`。它不会把任意命令执行能力暴露给应用或未来控制台。

OpenLabStock 默认只监听 `127.0.0.1:4388`，公网访问应通过受控的 HTTPS 反向代理。生产数据库、备份、`.env`、凭据和服务器清单绝不能进入源码、发布包或 Issue。

## 技术基础

| 层级 | 实现 |
| --- | --- |
| Web 应用 | Astro、React、TypeScript、响应式 Material 3、受限联网型 PWA |
| API | Node.js HTTP API、后端权限校验和可信输入校验 |
| 数据 | SQLite、事务写入、自动迁移、不可变历史快照 |
| 运维 | 原生 systemd 或单实例 Docker、健康检查、一致性备份和受控恢复 |

```bash
corepack pnpm run verify:auto    # 日常：按变更风险选择门禁并复用未失效凭据
corepack pnpm run verify:status  # 查看工作树、HEAD、公开主线和本地标签的版本来源
corepack pnpm run verify         # 完整构建、测试、审计和发布验证
corepack pnpm run release:prepare -- --next  # 正式发布：升版、完整验证、打包和生产烟测
corepack pnpm run release:tag                # PR 合并后预览公开 main 的对应标签
corepack pnpm run release:tag -- --push --yes # 只给已核对的公开 main 创建标签
corepack pnpm run public:check   # 检查公开仓库边界、候选文件和可达 Git 历史
corepack pnpm run public:prepare # 生成仓库外的干净公开源码快照、SHA-256 和发布清单
corepack pnpm run public:publish -- --message "说明本次公开改动" --push --yes --ack-history-review
corepack pnpm run handoff        # 生成可供另一台电脑或 AI 恢复的代码交接包
corepack pnpm run maintenance -- handoff  # 维护入口：生成同一份项目交接包
corepack pnpm run maintenance:all # 一次生成代码交接包和独立的 SQLite 业务备份
corepack pnpm run check:naming   # 检查版本、发布物、PWA 图标和缓存命名契约
corepack pnpm run check:docs     # Markdown 本地链接检查
```

正式生产包与 manifest 默认成对写入仓库同级的 `openlabstock-releases/`，不会继续堆放在源码根目录。

Windows 也可以双击 `public-publish.cmd` 启动同一套公开边界检查和安全同步流程；它会安全传递发布说明，要求再次输入 `PUBLISH`，不会推送私有 `origin` 或执行 force-push。

公开仓库上传使用 `public:publish`，它包含检查和快照。单独使用 `public:check` 可预检公开边界，`public:prepare` 可生成离线公开源码快照。程序只接受 `https://github.com/okoklabs/openlabstock.git`，会自动优先使用规范的 `upstream`，普通 GitHub 克隆只有 `origin` 时也能工作，并拒绝其他远程。它扫描数据库、环境文件、日志、归档、生产地址和私密标记，并把公开源码快照与发布清单写到仓库外的 `openlabstock-public-snapshots/`。上传时以规范公共远程的 `main` 为父提交创建独立同步分支，只复制通过审查的当前文件树，保留本地私有 Git 历史的隔离。生产压缩包和 manifest 由版本 tag 触发的 GitHub Actions 生成，作为 Release 资产交付。

修改共享行为前，请先阅读[系统架构](./docs/BUILD_ARCHITECTURE.md)、[库存追踪模型](./docs/INVENTORY_TRACKING.md)、[二维码流程](./docs/QR_CODE_WORKFLOW.md)和[工程工作流](./docs/ENGINEERING_WORKFLOW.md)。

## 项目状态

OpenLabStock 当前处于公开预览阶段。`20261209-r5` 已在 Linux Docker 验证空库启动、持久卷、备份、恢复、升级和镜像回退。实体手机上的 PWA、扫码和输入法仍待验收。评估阶段请使用合成数据，规划生产使用前请查看[路线图](./ROADMAP.md)和[当前公开任务](./TODO.md)。

## 许可证与社区

OpenLabStock 原始源代码采用 [GNU AGPL v3.0 only](./LICENSE)，SPDX 标识为 `AGPL-3.0-only`。第三方组件继续适用各自许可证，见 [NOTICE](./NOTICE) 和 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

AGPL 允许商业使用，但网络部署、修改和再分发需要遵守源代码可得性义务。项目计划提供单独的商业许可，但目前**尚未开放签约**。[个人贡献者 CLA v1.0](./CLA.md) 已于 2026-09-03 启用，用于确认外部版权性贡献的授权；它不代表商业许可已经开始销售，也不覆盖未经授权的公司、学校或其他组织所有贡献。

- [贡献指南](./CONTRIBUTING.md)
- [安全策略](./SECURITY.md)
- [行为准则](./CODE_OF_CONDUCT.md)
- [项目治理](./GOVERNANCE.md)
- [支持边界](./SUPPORT.md)
- [商标政策](./TRADEMARKS.md)

<p align="center"><strong>OpenLabStock</strong> · 让实验台前的人愿意登记，也让每条记录经得起追溯。</p>

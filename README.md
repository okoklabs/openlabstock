<div align="center">
  <img src="./public/icons/openlabstock-192-v2.png" alt="" width="68" />
  <h1>OpenLabStock</h1>
  <p><strong>开源的实验室库存管理软件</strong></p>
  <p>登记入库与领用，打印二维码标签，盘点库存，及时发现缺货。</p>
  <p><a href="https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Portable-windows-x64-20261228-r10.exe"><img src="./docs/assets/openlabstock-download-zh.svg" width="272" alt="下载 Windows x64 免安装版 EXE" /></a></p>
  <p><a href="#快速启动"><strong>三分钟入门</strong></a> · <a href="https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Setup-windows-x64-20261228-r10.exe">Windows 安装版</a> · <a href="https://github.com/okoklabs/openlabstock/releases">所有版本</a> · <a href="./README.en.md">English</a></p>
</div>

**第一次用，选 Windows 免安装版。** 下载[单个 EXE](https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Portable-windows-x64-20261228-r10.exe)，双击即可在这台电脑的浏览器中使用。无需注册云端账号、安装开发工具或配置服务器，断网也能登记。想从开始菜单打开，可以选安装版。两种版本选一个就好。

[公开预览 20261228-r10](https://github.com/okoklabs/openlabstock/releases/tag/20261228-r10) · Windows x64 · 两个程序均未签名，Windows 可能提示未知发布者。请从本仓库下载，打开前核对 [免安装版 SHA-256](https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Portable-windows-x64-20261228-r10.exe.sha256) 或 [安装版 SHA-256](https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Setup-windows-x64-20261228-r10.exe.sha256)。

## 快速启动

**三分钟上手，记下第一笔入库。** 下面用 10 盒丁腈手套演示。保存会写入本机账本，正式建库请填写实际库存。

1. **打开程序。** 双击免安装版 EXE，为本机管理员 `warehouse-admin` 设置至少 8 位密码。再输入一次，点「创建管理员并进入工作台」。如果出现登录页，用刚设置的密码登录。
2. **选择入库。** 在「开始使用库存工作台」点第一项「在本机登记第一笔入库」。已有库存服务器的实验室请先配对，换电脑请先从备份恢复。
3. **填三项，保存一次。** 耗材名称填「丁腈手套」，数量填 `10`，单位填「盒」。单位可以自定义。核对「将入库」里的名称和数量，点「保存记录」。系统会同时建立耗材档案。

看到 **丁腈手套 已入库 · 10 盒** 就完成了。点「查看库存」核对数量，到「库存活动」查看这一笔记录。

![首次入库成功后，可直接添加成员或打印耗材标签](./docs/assets/openlabstock-receipt.png)

<details>
<summary><strong>对照截图看每一步</strong> · 找不到入库入口或保存按钮时展开</summary>

#### 选第一项

<img src="./docs/assets/openlabstock-choose.png" alt="空账本第一项是在本机登记第一笔入库，下方还有配对、恢复和 Excel 导入" width="580" />

跳过了引导？在「总览」的「快捷操作」中点「入库登记」。库存已经在表格里？可以从空账本页面点「从 Excel 导入库存」，避免逐条录入。

#### 只填标有「必填」的三项

<img src="./docs/assets/openlabstock-form.png" alt="登记入库示例，名称为丁腈手套、数量为 10、单位为盒，核对预览后点保存记录" width="484" />

若保存后没有看到提示，先到「库存活动」核对是否已经登记，避免重复入库。

</details>

## 日常登记

- **已有 Excel 表格**　管理员点「批量导入库存」，下载 Excel 模板或直接粘贴。每种耗材一行，最多 500 行。新建耗材填名称、当前库存和单位。更新已有耗材可省略单位，留空保留原资料。数量填清点后的总数，清零填 0。第二张表有填写示例。
- **查库存并登记**　可组合搜索名称和规格，例如「移液管 20 mL」。点耗材名或右侧 ⓘ 打开详情，选择「领用」或「入库」。扫码和选数量只预填表单，点「保存记录」后才更新库存。
- **摄像头对准**　手机直接显示原画面。电脑登记机默认镜像预览，可手动切换。识别始终读取原始画面。
- **再次领用**　在工作台「最近领用」点耗材名，用加减号调整数量或直接输入。核对预计余量，保存后才扣库存。探针等追踪物品会打开库存明细，方便选择格位和查看使用记录。
- **刚才多记了**　点「更正这笔」。例如领了 3 盒却填了 5 盒，实际数量填 3，选原因后保存，库存会补回 2 盒。少记了就补登差额。
- **账面数量对不上**　管理员在库存里打开普通耗材详情，点「盘点这项」，按实物清点、说明差异，再确认完成盘点。调整会留下记录。

## 查看库存与预警

![Windows 单机版库存总览，示例实验室有 8 种耗材，封口膜和防护眼镜低于安全库存](./docs/assets/openlabstock-overview.png)

*截图来自 Windows 单机版，使用模拟数据。新建账本从空库存开始。*

- **领用和使用**　从「领用 / 使用登记」选择已有耗材。普通耗材按数量记录，可重复使用的物品可以单独记录使用事件。
- **补货提醒**　可用库存降到安全库存或更低时，点右上角的铃铛，选「登记入库」或「查看明细」。标为已读后，库存继续下降会再次提醒。已读状态只保存在当前浏览器的个人账号下。
- **扫码登记**　给耗材或盒子打印[二维码标签](./docs/QR_CODE_WORKFLOW.md)，可选择标准、精简或自定义内容。扫码定位物品，确认后才扣库存。只有一台电脑时，输入名称也能用。
- **盘点和纠错**　核对账面与实盘数量，记录差异原因。登记有误可做更正，原记录留在历史中。
- **查找与追踪**　手套、枪头按数量管理即可。贵重探针、校准件可[按盒号、格位或单件追踪](./docs/INVENTORY_TRACKING.md)，查询状态、使用人和有效期。
- **提醒和报表**　为每种耗材设置安全库存，查看低库存和临期提醒，导出库存、流水与分组消耗统计。

## 一台电脑还是多人协作？

**没有服务器也能用。** 独立账本支持本机成员按角色登录、个人码和刷卡、标签、导入、出入库、盘点纠错、统计导出和备份恢复。跨电脑同步需要配置服务器。已配对的登记机使用实验室账号，本机维护账号单独保留。

**管理员交接**　独立账本请先在「系统设置 → 数据管理」下载完整备份。用所有者账号打开「成员管理」，把接任人设为系统管理员并保存。确认对方能用自己的账号登录，再打开其「管理成员」，用你自己的密码确认转移所有权。原账号仍是管理员，离组时由新所有者停用。

**共用电脑换人**　登录页点「进入仓库登记」，或从侧栏点「退出并进入仓库登记」。看到「请扫个人码或刷卡」后再交接。每位成员单独确认身份。换人前先提交或结束当前登记。

| 你的使用场景 | 从这里开始 |
| --- | --- |
| 一个人管理，或大家轮流在仓库电脑上登记 | [Windows 单机版](https://github.com/okoklabs/openlabstock/releases/download/20261228-r10/OpenLabStock-Portable-windows-x64-20261228-r10.exe)。添加成员后，在登录页点「进入仓库登记」 |
| 希望成员用各自的手机或电脑访问同一份库存 | [申请 OKK Lab 云托管](https://okklab.com/)，由 OKK Lab 维护服务器 |
| 实验室有自己的服务器和维护人员 | [自部署指南](./DEPLOYMENT.md) · [Docker 安装](./deploy/docker/README.md#首次安装) · [systemd 安装](./deploy/systemd/README.md) |

**数据跟着账本走。** 单机版把数据保存在当前 Windows 用户目录。复制 EXE 不会带走库存，单机账本也不会自动上传至云端。已有库存服务器时，按[仓库登记与配对指南](./docs/WAREHOUSE_TERMINAL.md)连接。两边已有独立记录时，先核对再合并。

### 退出、升级与换电脑

- 免安装版可右键点击任务栏通知区的 OpenLabStock 图标，选择「退出」。只关闭浏览器窗口时，程序仍可能在运行。
- 升级前先在「系统设置 → 数据管理」下载完整备份，退出旧程序，再用同一 Windows 账号打开新版。请另存一份备份到其他设备。
- 换电脑时先完成新机的管理员设置，选择「从备份恢复」。恢复会替换目标账本，操作前请确认备份和目标电脑。[查看备份与换机步骤](./docs/WAREHOUSE_TERMINAL.md#单机备份与换电脑)

## 开发与部署

[工程工作流](./docs/ENGINEERING_WORKFLOW.md) · [系统架构](./docs/BUILD_ARCHITECTURE.md) · [部署模式](./docs/DEPLOYMENT_MODES.md) · [发布包](./deploy/PRODUCTION.md) · [公开同步](./docs/PUBLIC_PUBLISH.md)

<details>
<summary>从源码运行、开发验证与维护工具</summary>

仅从源码开发时需要 Node.js 22.12.0 或更高版本，以及仓库声明的 pnpm 版本。

```bash
git clone https://github.com/okoklabs/openlabstock.git
cd openlabstock
corepack pnpm install --frozen-lockfile
corepack pnpm run build
corepack pnpm run start
```

打开 <http://127.0.0.1:4388/>。本地非生产环境的演示账号为 `admin` / `admin123` 和 `student` / `demo123`。仅限隔离测试，Windows 单机版请使用首次设置的密码。生产环境首次启动须按部署指南配置独立的所有者密码。数据库、备份与凭据请保存在源码目录之外。

- 用 `corepack pnpm run developer -- check` 按改动验证，完整检查用 `corepack pnpm run verify`。Windows 开发者也可运行 `OpenLabStock-Developer.cmd`。
- [Windows 运维向导](./deploy/windows/README.md) · [版本与命名](./docs/RELEASE_NAMING.md) · [交接与备份](./docs/HANDOFF_BACKUP.md) · [后台管理决策](./docs/ADMIN_CONSOLE_DECISION.md)

</details>

## 项目状态

OpenLabStock 处于公开预览阶段。建议先用模拟数据评估。实体手机上的 PWA、扫码和输入法仍待验收。[路线图](./ROADMAP.md) · [当前任务](./TODO.md) · [自动化检查](https://github.com/okoklabs/openlabstock/actions/workflows/quality.yml)

## 许可证与社区

OpenLabStock 原始源代码采用 [GNU AGPL v3.0 only](./LICENSE)，SPDX 标识为 `AGPL-3.0-only`。第三方组件继续适用各自许可证，见 [NOTICE](./NOTICE) 和 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

AGPL 允许商业使用，但网络部署、修改和再分发需要遵守源代码可得性义务。项目计划提供单独的商业许可，但目前**尚未开放签约**。[个人贡献者 CLA v1.0](./CLA.md) 已于 2026-09-03 启用，用于确认外部版权性贡献的授权；它不代表商业许可已经开始销售，也不覆盖未经授权的公司、学校或其他组织所有贡献。

- [贡献指南](./CONTRIBUTING.md)
- [安全策略](./SECURITY.md)
- [行为准则](./CODE_OF_CONDUCT.md)
- [项目治理](./GOVERNANCE.md)
- [支持边界](./SUPPORT.md)
- [商标政策](./TRADEMARKS.md)

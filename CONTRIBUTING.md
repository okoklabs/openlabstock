# Contributing to OpenLabStock

感谢你参与 OpenLabStock。库存、权限和审计代码会直接影响实验室真实记录，因此贡献流程强调可复现、可审查和数据安全。

## 开始之前

1. 阅读 [`README.md`](./README.md)、[`AGENTS.md`](./AGENTS.md)和[工程工作流](./docs/ENGINEERING_WORKFLOW.md)。
2. 发布或部署前阅读[版本与命名规范](./docs/RELEASE_NAMING.md)，不要自行创建 `final`、`latest` 或无日期的 `rN` 名称。
3. Bug、安全问题和功能讨论使用不同入口；安全漏洞必须按 [`SECURITY.md`](./SECURITY.md)私下报告。
4. 较大的功能、数据模型变化或界面重构先创建 Issue，确认问题和验收口径后再实现。
5. 不得提交真实数据库、备份、账号、日志、服务器信息、客户资料、凭据或从生产环境截取的个人数据。

## 本地开发

要求 Node.js `>=22.12.0` 和仓库声明的 pnpm 版本：

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run verify:auto
corepack pnpm run dev
```

本地地址为 <http://127.0.0.1:4388/>。测试必须使用临时数据库和合成数据。

上面是新维护者的最短路径。`verify:auto` 会根据实际改动选择文档、快速回归、界面或完整门禁，并复用仍然有效的验证回执；不需要每次手动串行执行一整套审计。只改文档时它不会重新构建应用，数据库、权限、备份恢复、部署和发布脚本改动仍会自动升级到完整门禁。

日常只记住三条路径即可：

- **开发**：普通实现改动先运行 `corepack pnpm run verify:dev`，需要按风险补充检查时运行 `corepack pnpm run verify:auto`；不要手动重复串行执行所有检查。
- **发布**：确认界面和需求验收后运行 `corepack pnpm run release:prepare -- --next`，它负责升版、完整门禁、生产包和清单。
- **公开 Release**：把该版本同步到公开仓库并合并 PR 后，运行 `corepack pnpm run release:tag` 预览；确认无误再加 `-- --push --yes`，只给公开 `main` 的精确提交创建标签。
- **生产更新**：Windows 使用 `deploy/windows/OpenLabStock-Operations.cmd`；Linux 使用 `deploy/openlabstock.sh update --release <版本标签>`。两条路径都会先备份、校验、切换并做健康检查。

如果系统提示找不到 `pnpm`，不要安装一个未固定版本的全局 pnpm；直接使用 `corepack pnpm ...`，这样会遵循 `package.json` 中声明的版本，也不要求先把 pnpm 写入 PATH。

正式发布使用一个命令：

```bash
corepack pnpm run release:prepare -- --next
```

Windows 维护者可双击仓库根目录的 `public-publish.cmd` 做公开同步；它仍会要求发布说明和二次确认，并执行同一套公开边界扫描，不会把私有远程直接推送出去。

## 修改要求

- 保持提交聚焦，不夹带无关重构或生成文件。
- 后端权限校验是最终边界，不能只隐藏前端按钮。
- 所有库存写入必须保持事务、流水和审计不变量。
- 数据库结构变化必须包含事务迁移、旧库升级测试和失败路径。
- 用户可感知变化更新 `CHANGELOG.md`；长期方向、短期任务和历史变化不得混写。
- 界面修改遵守 Material 3、键盘可访问性以及桌面与 `390 x 844` 手机验收要求。

日常实现改动运行：

```bash
corepack pnpm run verify:dev
```

需要根据文件变化选择文档、公开边界、构建或审计门禁时，再运行 `corepack pnpm run verify:auto`。

### 三条最短路径

新维护者不需要记住整套审计命令，只按工作目标选择一条：

| 目标 | 命令 | 结果 |
| --- | --- | --- |
| 修改代码并快速确认 | `corepack pnpm run verify:dev` | Astro 类型检查和全部单元测试，不执行发布审计 |
| 按风险补充检查 | `corepack pnpm run verify:auto` | 按改动范围选择门禁，并复用仍有效的验证回执 |
| 发布一个可部署版本 | `corepack pnpm run release:prepare -- --next` | 自动升版、完整验证、生成生产包和 SHA-256 清单 |
| 更新线上实例 | Windows 双击 `deploy/windows/OpenLabStock-Operations.cmd`；Linux 运行 `deploy/openlabstock.sh update --release <版本>` | 先备份，再校验、切换、健康检查；失败自动保留旧版本 |

`corepack pnpm run verify:status` 用来解释“哪个版本才是当前版本”：它分别显示工作树、`HEAD`、公开主线和最新标签。工作树有未提交改动时，版本只代表本机候选，不代表已经推送到 GitHub。

发布失败时，`release:prepare -- --next` 会恢复它刚刚修改的 `package.json` 版本；不需要手工把版本号改回去。公开同步仍建议使用仓库根目录的 `public-publish.cmd`，避免把私有远程、数据库、环境文件或发布包误推送到公开仓库。PR 合并后使用 `release:tag`，它会拒绝本机版本、公开文件树或公开 `main` 不一致的情况，也不会给当前私有 `HEAD` 打标签。

数据库、认证、权限、备份恢复、二维码、Docker、共享库存写入或正式发布相关改动运行：

```bash
corepack pnpm run verify
```

## Pull Request

PR 应说明：

- 要解决的问题和选择该方案的原因；
- 用户可见行为、数据结构或权限是否变化；
- 已运行的自动化和人工验证；
- 数据迁移、回滚、安全和隐私影响；
- 关联 Issue。

维护者可以要求拆分过大的 PR。合并需要 CI 通过、评审意见处理完毕，并满足相应贡献许可要求。

## 贡献许可

项目计划采用 `AGPL-3.0-only + 替代商业许可`。为保留双授权能力，外部代码、文档、设计和翻译贡献在合并前必须通过已经启用的 CLA 流程。

[`CLA.md`](./CLA.md) 中的个人 CLA v1.0 已于 2026-09-03 启用，被授权方为 **郝春霖 (Hao Chunlin)**。贡献者必须通过 CLA Assistant 展示的正式协议完成签署，并以 `license/cla` 成功状态作为合并依据；仅在 PR 文本中勾选一句话、评论或发送邮件，不能替代有效且可追踪的签署记录。

需要提交由公司、学校或其他组织所有的材料时，应先联系项目；个人 CLA 不当然覆盖组织权利，当前也尚未开放 Entity CLA。正式协议的中文解释见[个人 CLA 中文说明](./docs/legal/CLA_GUIDE.zh-CN.md)，签署数据范围见[CLA 隐私说明](./docs/legal/CLA_PRIVACY_NOTICE.md)。CLA Assistant 不可用、协议修订未完成重新签署验证或 `license/cla` 未成功时，维护者不得绕过门禁合并外部版权性贡献。

提交 Issue、复现信息和不构成版权性作品的简短建议不要求签署 CLA。

## 社区行为

所有参与者均须遵守 [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)。一般使用问题见 [`SUPPORT.md`](./SUPPORT.md)。

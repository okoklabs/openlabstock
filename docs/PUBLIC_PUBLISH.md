# 公开仓库发布

OpenLabStock 的源码公开上传与生产部署是两条不同流程：

- **公开上传**：把经过边界检查的源码、测试和公共文档推送到 `okoklabs/openlabstock`。
- **生产发布**：先递增版本、生成生产包和 manifest，把同版本源码合并到公开 `main`，最后由受控版本标签触发 GitHub Actions Release。

不要把生产压缩包、manifest、SQLite 数据库、环境文件或备份目录提交到 Git。

## 一次标准公开上传

在仓库根目录运行：

```powershell
corepack pnpm run public:check
corepack pnpm run public:prepare
corepack pnpm run public:publish -- --message "说明本次公开改动" --push --yes --ack-history-review
```

也可以使用 `corepack pnpm` 代替 `pnpm`。Windows 没有把 pnpm 加入 PATH 时，脚本会尝试使用 Corepack。

Windows 维护者也可以双击仓库根目录的 `public-publish.cmd`。它会调用同目录的 ASCII `public-publish.ps1`，要求输入本次公开同步说明，再要求输入 `PUBLISH` 二次确认；消息作为独立参数传递并拒绝命令控制字符。取消或失败都不会显示成功，也不会改推私有 `origin`。

### 三个命令分别做什么

`public:check` 会刷新指定远程的 `main` 跟踪引用，再执行只读候选检查；它不会修改源码、暂存区或提交，不会推送。若无法读取公开 `main` 的 `package.json` 版本，检查会失败，不会把缺失基线当成通过。它验证：

- 远程地址必须是 `https://github.com/okoklabs/openlabstock.git`；默认自动优先选择 `upstream`，普通 GitHub 克隆只有 `origin` 时也能工作；
- 工作树候选文件不能包含 SQLite、`.env`、日志、发布归档、生产路径、私密地址或凭据；
- 公共边界、Markdown 链接和生产依赖许可证检查通过；
- 当前分支可达 Git 历史没有已知私密标记。

`public:prepare` 会先刷新指定远程的 `main`，并完成同样的检查，然后在仓库外生成干净源码快照、SHA-256 和 JSON 发布清单。它不会修改当前仓库源码、暂存区、提交或远程分支。快照阶段会在临时副本中移除 PostgreSQL/Supabase 托管适配器与专属测试、剔除 `pg`/Supabase 依赖、离线重算锁文件，并将组合入口替换为只支持本地 SQLite 的 fail-closed 运行时；随后检查实际快照中的文件、依赖、入口和 Markdown 本地链接。

合并公开 PR 前，核对候选 Git 树和准备发布的归档，确认 Docker 冷启动、空库登录、库存读写和健康检查均有通过记录。已有检查与候选内容一致时可以复用。托管层按精确 Git 提交和树摘要固定公共源码，共用包的独立发版可随接口演进推进。

`public:publish` 默认仍只准备，不会上传。只有同时提供 `--push --yes --ack-history-review`，并且给出 `--message`，才会：

1. 再跑一次完整 `verify:auto --full`；
2. 生成仅含 OpenLabStock 公开文件树的恢复快照和 SHA-256；
3. 以规范公共远程的 `main` 为父提交创建临时公共同步工作树；
4. 用经过检查的当前文件树替换公开基线文件，重新扫描并提交；
5. 推送新的 `codex/public-sync-*` 分支，输出创建 Pull Request 的地址。

程序不会 force-push，也不会把当前私有分支直接推向公开仓库。公开分支保护仍然生效，合并通过 GitHub Pull Request 完成。

## 为什么还要确认 Git 历史

删除当前文件不能删除旧提交中的内容。程序因此不会推送本地 `HEAD` 的提交链，而是只把当前公开文件树提交到已经公开的公共远程 `main` 之后。它会提示公开基线历史中已经存在的敏感标记，但本地私有历史不会成为新同步分支的祖先。`--ack-history-review` 表示你理解这一边界，不能绕过当前文件、版本和远程检查。

历史清理属于不可逆的仓库治理操作，不由日常发布脚本自动执行。应在副本中使用经过审查的 Git 历史重写流程，完成后让另一位维护者复核，再更新公开远程；不要在正式工作树上盲目执行 force-push。

已经公开且人工确认过的旧历史提示只以 SHA-256 指纹保存在 `.github/public-history-baseline.json`，不保存匹配原文、邮箱或签署记录。文件、风险类型、最新证据提交、行号或命中版本数任一变化都会产生新指纹并重新提示，候选当前文件仍始终接受完整阻断扫描。

## 发布清单与备份

公开源码快照和发布清单写在 OpenLabStock 子项目目录外的独立输出目录：

```text
../openlabstock-public-snapshots/
├─ openlabstock-public-source-YYYYMMDDTHHMMSSmmmZ.tar.gz
├─ openlabstock-public-source-*.tar.gz.sha256
└─ openlabstock-public-publish-YYYYMMDDTHHMMSSmmmZ.json

```

公开快照本身就是本次发布的恢复副本，只包含已检查的 OpenLabStock 文件树，不含父级 OKK 工作区文件或 Git 历史。公开快照和清单使用毫秒级 UTC 时间戳并拒绝覆盖已有文件；候选中的符号链接会被阻断，避免链接目标绕过路径和内容扫描。清单记录目标远程、公开基线的精确提交、同步分支、候选文件、暂存文件、检查结果、历史审阅状态和恢复快照 SHA-256。清单不保存签署记录、数据库或账号数据。

独立运行 `scripts/handoff.mjs` 创建的维护交接包仍包含所在 Git 仓库的完整历史，只能交给可信维护者或受控 AI，不要上传到公开 Issue 或 Gist。OpenLabStock 位于私有多产品工作区子目录时，公开同步流程不生成这种全仓库交接包，以免把其他产品或私有历史混入候选。

## 生产 Release

生产包必须在公开同步之前按工程工作流生成，使版本号随同源码一起进入 Pull Request：

```powershell
corepack pnpm run release:prepare -- --next
```

生成的 `.tar.gz` 和 `.manifest.txt` 位于本地仓库之外的发布工作目录，不进入 Git。接着运行本页前述公开同步流程并合并 Pull Request。合并后先预览标签计划：

```powershell
corepack pnpm run release:tag
```

它会抓取公开 `main`，核对 `package.json` 版本，逐文件确认公开树与本机公开候选完全一致，并验证本地生产包、manifest、包 SHA-256 和生成时的源码指纹仍然匹配。确认后才执行：

```powershell
corepack pnpm run release:tag -- --push --yes
```

该命令只给公开 `main` 的精确提交创建规范标签。`.github/workflows/release.yml` 确认标签属于 `main`，在 Linux 构建生产归档，再将同一份归档交给 Windows 打包和验收。公开预览 Release 上传 6 个文件，包括生产归档及 manifest、Windows x64 便携 EXE 和安装器 EXE，以及两个 EXE 各自的 SHA-256 文件。便携版与安装版共用同一份已验收的内部 ZIP，仅在构建任务间传递。工作流还会独立运行便携 EXE，检查首次设置、重复启动、库存保留、退出清理与端口冲突。Windows 工作流会在临时用户目录实际安装、启动、升级、卸载和复装，验证库存与备份保留。两个 EXE 均未签名，Release 说明提示 SmartScreen 警告。需要预验收时，可手动运行发布工作流生成候选产物。手动运行只生成工作流产物。生产服务器更新继续使用 manifest、SHA-256、一致性数据库备份和失败回滚流程。

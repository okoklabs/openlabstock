# Windows 运维向导

## 仓库电脑安装版

Windows x64 安装器和免安装便携版都从 [GitHub Releases](https://github.com/okoklabs/openlabstock/releases) 获取。Setup EXE 按当前 Windows 用户安装并创建开始菜单入口；程序与本地 SQLite 数据分开放置，卸载会保留数据库和备份。两个 EXE 尚未代码签名，Windows SmartScreen 可能提示未知发布者；分发时应同时提供 `.sha256` 校验文件和包内 `BUILD.txt`。

免安装请下载 `OpenLabStock-Portable-windows-x64-版本.exe`，双击后在默认浏览器工作。右键点击通知区图标可以备份、重置本机管理员密码和退出。每次启动会临时解包到当前用户的 `OpenLabStock\Run` 子目录，正常退出时清理本次程序文件。两种模式都无需另装 Node.js，本机库存和备份均保存在 `%LOCALAPPDATA%\OpenLabStock\Warehouse\`。

安装包的可重复构建和隔离安装/升级/卸载验收脚本见 [`installer/`](./installer/)。

首次安装请选择空文件夹，升级时保留原安装路径。安装器停止已登记的旧工作台，直接更新随包提供的文件。卸载只清理本版安装清单中的路径和空目录。额外保存的文件和旧版不再使用的资源可能留在原处，再次安装时程序会避开被占用的默认目录。请勿将个人文件保存成程序自带文件的同名副本。

已配对的电脑请先升级库存服务器，在实验室网页确认能查看「个人码」后再升级登记机。保留账本和待上传记录，联网同步后核对库存和成员。原有独立登记密码和本机旧码停用，已绑定的卡片可继续使用。

在「系统设置 → 数据管理」核对备份时间并下载完整备份。升级前保存所有窗口中的登记。新版单文件便携程序检测到旧版正在运行时，会显示两个版本号。确认后先备份当前账本并校验，通过后退出旧版并启动新版。取消或备份失败时旧版继续运行。同版本双击会打开正在运行的服务。如果没有提示，请从通知区退出旧版再启动新文件。安装版仍需先退出旧版。

「系统设置 → 系统状态」可手动检查更新，或在当前浏览器选择每天检查。默认关闭。开启后仅在 Windows 本地工作台的管理员会话中查询 GitHub 发行信息，失败后可手动重试。检查更新不会自动下载安装器。

### 安装包签名

默认构建沿用未签名发布流程。需要签名时，在受控 Windows 签名机上调用 `installer/build.ps1`，为现有命令追加以下参数。证书由本机 Windows 证书库或硬件提供程序管理，不在仓库保存私钥。仅提供签名参数之一也会开启强制检查。

```powershell
-RequireSignature -SigningThumbprint $thumbprint -TimestampUrl $timestampUrl -SignToolPath $signToolPath
```

选择当前用户个人证书库中有私钥的有效代码签名证书，指定受信任的 HTTPS 时间戳服务和 Windows SDK 的 signtool.exe。安装器使用 SHA-256 签名和时间戳，验签并核对签名者后再计算分发摘要。若失败，停止生成安装包。生效范围为 Setup EXE，便携 EXE 仍由摘要校验。正式启用前，须将发布任务接至受控签名机，验证下载后的签名、升级及卸载行为。

`OpenLabStock-Operations.cmd` 是面向 Windows 维护者的双击入口，用于连接一台已经安装好 OpenLabStock 的 Linux/systemd 实例。它把常用操作收敛为一个菜单：

1. **更新 VPS 应用**：选择或生成生产包，先备份数据库，再安全切换程序并检查健康；不更新 GitHub 或公开官网。
2. **备份数据库**：在服务器生成一致性 SQLite 快照，不把数据库下载到本机。
3. **生成代码交接包**：在本机备份源码、Git 历史、文档和当前改动，不包含业务数据库与凭据。
4. **完整维护快照**：先做远程数据库备份，再另行生成本机代码交接包，两类备份保持分离。
5. **更新公开官网**：只发布静态宣传页，不修改库存应用、systemd 服务或业务数据库。
6. **回滚应用程序**：切换到最近一个旧程序目录，不回滚或覆盖数据库。
7. **查看运行状态**：查看服务状态、当前版本、健康检查和可回滚版本。
8. **检查部署是否就绪**：只读检查目录、服务、Node.js、健康状态和最近数据库备份。
9. **修改连接配置**：设置 SSH、程序目录、数据目录、服务名、更新脚本和公网健康地址。
10. **清理旧程序目录**：删除超过 30 天的旧程序副本，不删除数据库和数据库备份。

## 使用前

- Windows 已启用 **OpenSSH Client**，可在 PowerShell 中运行 `ssh -V` 和 `scp -V` 检查；
- 本机已安装 Node.js `>=22.12.0`。如果仓库依赖尚未安装，选择“构建并更新”时向导会按 `pnpm-lock.yaml` 自动安装；向导优先使用仓库声明的 Corepack pnpm 版本，只有旧 Windows 环境没有 Corepack 时才兼容使用 PATH 中的 pnpm；
- 服务器已经完成一次 systemd 部署，并且生产包中的 `deploy/systemd/update-openlabstock.sh` 已安装到服务器；
- 维护账号具有上传文件、执行更新脚本和操作 systemd 的权限。推荐使用 SSH 密钥；Windows OpenSSH 默认使用普通 SSH/SCP 连接，密码可能按连接次数再次询问，但密码不会写入文件。部分 Windows OpenSSH 版本的 ControlMaster 会报 `getsockname failed: Not a socket`，因此只有设置 `OPENLABSTOCK_ENABLE_SSH_MULTIPLEX=1` 并确认客户端支持后才启用连接复用；SSH 密钥仍是减少提示和提高安全性的推荐方式。

开发者发布与服务器维护是两个入口：仓库根目录的 `OpenLabStock-Developer.cmd` 负责验证、升版、生产包和公开边界；本目录的 `OpenLabStock-Operations.cmd` 负责连接服务器、备份、更新、回滚和状态检查。这样开发者不需要在发布时输入服务器信息，维护者也不需要安装完整开发依赖。

更新时，请只选择自己构建或从可信发布渠道获得的生产包及对应清单。向导先在本机核对文件名和 SHA-256；上传后，服务器在提取更新脚本前再次核对收到的两个文件。校验失败会停止更新，不会切换已运行的服务。

## 双击使用

双击：

```text
deploy\windows\OpenLabStock-Operations.cmd
```

只更新公开官网时，也可以直接双击仓库根目录的 `OpenLabStock-Website.cmd`。它会复用同一份 SSH 配置，自动选择仓库同级 `openlabstock-website-releases/` 中最新且带清单的官网包；没有官网包时输入 `BUILD`，向导会先生成一个。发布器会先比较公网首页 SHA-256；如果线上已经是同一份内容，会直接结束而不要求 SSH 密码。需要更新时才会校验 SHA-256、暂存解包、原子切换并检查公网首页，失败会恢复上一份官网目录。

首次运行时输入：

- SSH 目标，例如 `maintainer@inventory.example.org`；只输入主机名或 IP 时，向导默认使用 `root@主机`；
- SSH 端口；
- 标准目录确认；如果服务器沿用 `/opt/openlabstock`、`/var/lib/openlabstock` 和 `openlabstock.service`，直接接受默认值即可；
- 非标准部署才需要继续填写服务器上的程序、数据、环境、备份目录、systemd 服务名和更新脚本路径；
- 可选的公网 `/api/health` 地址。

这些非敏感配置保存在当前 Windows 用户的：

```text
%LOCALAPPDATA%\OpenLabStock\operations.json
```

文件不保存密码、私钥、数据库或生产包。删除该文件即可重新填写服务器配置。
如果配置文件损坏或无法解析，向导会停止使用它并要求重新选择“修改连接配置”；它不会猜测标准目录或服务名，以免把更新、备份或回滚发送到错误实例。

首次配置后，普通操作会直接复用已保存的连接信息，不会每次重复询问目录。需要更换服务器或修正路径时，在菜单选择“修改连接配置”。“检查部署是否就绪”会检查 systemd、程序目录、数据目录、环境文件、Node.js 和最近备份；旧版服务器如果还没有该命令，会退回显示状态，不会阻塞维护。

“生成代码交接包”是本机项目操作，不连接服务器。它调用仓库唯一的 `corepack pnpm run handoff`（双击入口实际通过 `node scripts/developer.mjs handoff` 调用同一逻辑），在项目同级的 `openlabstock-handoffs/` 生成带 `.sha256` 的交接包，包含 Git 历史、源码快照、文档、当前未提交改动和恢复说明；默认排除数据库、`.env`、日志、`node_modules`、构建缓存和凭据。它和“备份数据库”是两件事，接手者若确实需要业务数据，必须通过受控渠道单独传递已验证的 SQLite 备份。

“完整维护快照”先在远程实例运行同一套 SQLite 一致性备份，再在本机生成 handoff。它不会下载数据库或把两类内容压进同一文件；服务器备份仍留在配置的备份目录，本机 handoff 仍写到仓库外。任一步失败都会停止并显示错误，不能把部分完成误认为完整快照。

“更新公开官网”只处理静态宣传页，不会触碰 `/var/lib/openlabstock`、systemd 应用服务或业务数据库。首次使用时填写官网 URL（例如 `https://openlabstock.com/`），之后会保存在本机 `%LOCALAPPDATA%\OpenLabStock\operations.json`；密码仍只由 `scp`/`ssh` 在终端中临时询问，不会写入配置。

## 不经过 GitHub 直接升级线上应用

如果只是把本机已经验证的代码部署到自己的服务器，不需要先推送 GitHub，也不需要创建 GitHub Release。按下面的顺序操作：

1. 双击仓库根目录的 `OpenLabStock-Developer.cmd`，选择“升版并生成生产包”；它只在本机运行验证，并在仓库同级 `openlabstock-releases/` 生成 `.tar.gz` 和 `.manifest.txt`。
2. 双击 `OpenLabStock-Operations.cmd`，选择“构建并更新”。首次运行先配置 SSH 目标和服务器目录；之后在生产包路径提示处直接回车，向导会选用刚才生成的最新生产包。
3. 输入 SSH 密码。服务器会先备份 SQLite，再校验清单、原子切换程序目录，并检查本地和公网健康接口。

也可以跳过第 1 步，在“构建并更新”的生产包路径处输入 `BUILD`；向导会本机生成生产包后立即上传。这个快捷方式适合确认改动很小的维护，不适合还没有看过验证结果的大批量改动。

这条路径不会修改 GitHub，但仍会产生固定版本和 SHA-256 清单；以后若要公开代码，再单独运行开发者入口的公开同步流程。应用服务器若使用非标准目录（例如自定义的 `/opt/...`、数据目录或 systemd 服务名），请选择“修改连接配置”，不要接受标准 OpenLabStock 默认值。

## 更新流程

选择“构建并更新”后：

1. 输入已有生产包路径；直接回车会优先使用仓库同级 `openlabstock-releases/` 中最新且带 manifest 的生产包，并兼容读取仓库根目录的历史包；只有明确输入 `BUILD` 才会递增版本、运行发布验证并在外部发布目录生成新的生产包和 manifest；
2. 向导只接受 `OpenLabStock-production-YYYYMMDD-rN.tar.gz` 及同版本 manifest；
3. 先创建远程临时目录并上传两个文件；
4. 服务器脚本先做 SQLite 一致性备份，再校验 manifest、解包、原子切换和健康检查；
5. 成功后清理远程临时目录；失败时保留服务器的失败程序目录，方便排查和回滚。

向导不会执行任意服务器命令，也不会移动 `/var/lib/openlabstock`。更新时优先使用上传包内经过校验的新辅助脚本，因此旧服务器即使还不认识 `--manifest` 也能升级；回滚只切换程序目录，不恢复数据库。

## 服务器端动作

菜单中的备份、回滚、状态、就绪检查和清理分别调用固定的 systemd 更新脚本动作：

```bash
backup
rollback
status
doctor
prune 30 --yes
```

每个动作都使用同一个锁，避免更新、回滚和备份并发操作。需要恢复数据库时，仍使用网页的系统所有者二次授权流程或正式的 SQLite 恢复手册，不把数据库恢复放进“一键回滚”。

## 安全边界

- 不要把 `operations.json`、SSH 私钥或生产 manifest 提交到 Git；
- 服务器应使用独立维护账号，生产环境更推荐 SSH 密钥和受限 `sudo`，而不是长期使用 root 密码；
- 第一次使用后核对本地与公网 `/api/health`、网页侧栏版本和服务器 `package.json`；
- 自动化降低的是复制命令的错误，不替代发布包 SHA-256、数据库备份和健康检查。

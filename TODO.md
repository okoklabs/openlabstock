# OpenLabStock 短期待办

本文件只保存公共仓库当前 5-10 个可执行事项。超过一个迭代、需要多人协作或需要公开讨论的事项应转为 GitHub Issue；长期方向进入 [`ROADMAP.md`](./ROADMAP.md)，已发布变化进入 [`CHANGELOG.md`](./CHANGELOG.md)。

## 发布后维护

以下事项不阻塞本次代码冻结，但在对应环境具备后必须单独验收；它们不会作为“已完成”混入稳定版本声明。

## Now

- [ ] `[PUBLIC]` 闭合发行物来源指纹：在干净解包的生产 tarball、Windows 便携版和 Setup.exe 上核对 `/api/health` 的应用版本与源码提交，修复缺失注入或不一致，并把该检查加入发布门禁。
- [ ] `[PUBLIC]` 使用非维护者测试账号完成“协议修订后重新签署”、多提交者、CLA 服务权限撤销和 Dependabot 明确豁免验收；个人数据与截图只保存在私有合规记录。
- [ ] `[PUBLIC]` 启用并测试 GitHub Private Vulnerability Reporting，补齐公开安全报告入口。
- [ ] `[PUBLIC]` 配置并测试 `conduct@okoklabs.com` 后，移除行为准则中的待启用说明。
- [ ] `[PUBLIC]` 在全新 Linux 环境验收原生 Node/systemd 安装、升级与回滚。Linux Docker 路径已有验收，见 [公开预览发布记录](https://github.com/okoklabs/openlabstock/releases/tag/20261209-r5)。

## Manual Verification

- [ ] 用仓库 Windows 电脑断开 Wi-Fi 并重启，实测 USB 扫码枪、支持键盘输入的 NFC 读卡器和无外设的手工登记。[验收流程](./docs/WAREHOUSE_TERMINAL.md#试点验收)
- [ ] 在实际双仓测试环境验收自动补传和中心快照下发，并定义冲突原单的作废、改量及新成员开户流程。[当前试点](./docs/WAREHOUSE_TERMINAL.md#自动补传试点)
- [ ] 在 Android Chrome 和 iOS Safari 验收 PWA 安装、版本更新、登录保持和断网不重放写请求。
- [ ] 验收二维码后置摄像头、拒绝后重新授权、后台切换和关闭弹窗后的摄像头释放。
- [ ] 在目标 Android 浏览器与常用输入法复测弹窗：输入法打开后底边贴合、遮罩完整、背景不滚动；收起后恢复安全区和圆角。

## 维护规则

- 新需求先分类，不得因插入新事项而遗忘仍未交付的问题。
- 完成意味着实现、相应风险级验证和必要的实际界面或设备检查均已完成。
- 已完成事项从本文件删除；用户可感知变化写入 `CHANGELOG.md`，重要决策进入 Roadmap、Issue 或 ADR。
- 安全漏洞不进入普通公开 Issue，按 [`SECURITY.md`](./SECURITY.md) 私下报告。

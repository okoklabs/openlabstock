# OpenLabStock 短期待办

本文件只保存公共仓库当前 5-10 个可执行事项。超过一个迭代、需要多人协作或需要公开讨论的事项应转为 GitHub Issue；长期方向进入 [`ROADMAP.md`](./ROADMAP.md)，已发布变化进入 [`CHANGELOG.md`](./CHANGELOG.md)。

## 发布后维护

以下事项不阻塞本次代码冻结，但在对应环境具备后必须单独验收；它们不会作为“已完成”混入稳定版本声明。

## Now

- [ ] `[PUBLIC]` 使用非维护者测试账号完成“协议修订后重新签署”、多提交者、CLA 服务权限撤销和 Dependabot 明确豁免验收；个人数据与截图只保存在私有合规记录。
- [ ] `[PUBLIC]` 启用并测试 GitHub Private Vulnerability Reporting，补齐公开安全报告入口。
- [ ] `[PUBLIC]` 配置并测试 `conduct@okoklabs.com` 后，移除行为准则中的待启用说明。
- [ ] `[PUBLIC]` 在全新 Linux 环境从本仓库完成安装、构建、空库启动、旧库升级、备份、恢复和回滚演练。
- [ ] `[PUBLIC]` 在具备 Docker Engine 的 Linux 环境运行 `bash deploy/docker/openlabstock.sh smoke`，确认 Compose 不连接任何正式卷。

## Manual Verification

- [ ] 在 Android Chrome 和 iOS Safari 验收 PWA 安装、版本更新、登录保持和断网不重放写请求。
- [ ] 验收二维码后置摄像头、拒绝后重新授权、后台切换和关闭弹窗后的摄像头释放。
- [ ] 在目标 Android 浏览器与常用输入法复测弹窗：输入法打开后底边贴合、遮罩完整、背景不滚动；收起后恢复安全区和圆角。

## 维护规则

- 新需求先分类，不得因插入新事项而遗忘仍未交付的问题。
- 完成意味着实现、相应风险级验证和必要的实际界面或设备检查均已完成。
- 已完成事项从本文件删除；用户可感知变化写入 `CHANGELOG.md`，重要决策进入 Roadmap、Issue 或 ADR。
- 安全漏洞不进入普通公开 Issue，按 [`SECURITY.md`](./SECURITY.md) 私下报告。

# CLA Assistant 启用与维护

本文记录 `okoklabs/openlabstock` 使用托管版
[CLA Assistant](https://cla-assistant.io/) 的公共配置边界与维护清单。它不替代
[`CLA.md`](../CLA.md) 的法律审查，也不保存任何签署人的法定姓名、邮箱、签署导出
或其他个人数据。

个人 CLA v1.0 已于 **2026-09-03** 激活。外部版权性贡献必须通过 CLA Assistant
接受当前协议，并由 `license/cla` 成功状态确认。个人 CLA 不覆盖未经授权的公司、
学校或其他组织所有贡献，也不代表项目已经开放商业许可签约。

## 1. 激活依据

激活前完成并由项目负责人保存在私有合规记录中的事项包括：

- 联系邮箱的站外投递与回复验证；
- 公共仓库、被授权个人身份与权利链边界确认；
- 熟悉中国大陆适用法律的专业人士对完整 v1.0 文本、准据法和争议处理条款的复核；
- CLA Assistant 服务、隐私说明、数据位置和导出能力复核；
- 正式协议 Gist、metadata、自定义字段及仓库连接；
- 组织所有贡献不由个人 CLA 自动覆盖的处理原则。

公共仓库只记录状态和流程，不保存法律意见、身份材料、Gist 精确 revision、文件哈希
或签署人导出。公共 PR #10 可证明 CLA Assistant 曾在合并前报告
`license/cla: success`，同一 PR 的 `verify` 与 `smoke` 也成功。2026-09-19 通过 GitHub
公开 API 复核的 active ruleset `Protect main` 要求 `verify` 与 `license/cla`，且没有
配置 bypass actors；更完整的测试过程与截图仍属于私有合规证据。

## 2. 正式协议 Gist

1. Gist 的 `CLA.md` 只承载正式英文协议正文，不复制仓库中的状态提示、维护说明或
   Activation Record。
2. 同一 Gist 的 `metadata` 文件必须与
   [`.github/cla/metadata.json`](../.github/cla/metadata.json) 保持一致。文件名是
   `metadata`，不是 `metadata.json`。
3. 当前表单要求法定姓名、联系邮箱、法律行为能力、权利授权、隐私说明阅读，以及
   对隐私说明所述境外处理与传输的单独同意；不要求家庭住址、证件号码、电话或
   雇主名称。
4. Gist revision、`CLA.md` SHA-256、metadata SHA-256、冻结时间和复核人只记录在
   私有合规系统。不要把签署记录或邮箱列表放进公共 Gist 或公共仓库。
5. 拼写修正也会形成新修订并可能触发重新签署。先在仓库候选变更中评审，再更新
   Gist，最后完成重新签署验收；不要静默覆盖已签署版本。

CLA Assistant 的自定义字段格式以其官方
[JSON Schema](https://raw.githubusercontent.com/cla-assistant/cla-assistant/main/custom-fields-schema.json)
为准。

## 3. 仓库连接与门禁

1. CLA Assistant 由 `okoklabs` Organization 的受控 Owner 账号授权，只连接
   `okoklabs/openlabstock` 和正式协议 Gist。
2. 托管服务通过 GitHub 身份和独立签署记录核验贡献者；不要创建使用
   `pull_request_target` 和仓库写令牌的自制 CLA 工作流。
3. 合并外部版权性贡献前，维护者必须实际看到该 PR 的 `license/cla` 成功，并同时
   要求质量 CI。PR 模板勾选项、评论、提交信息或普通邮件都不是签署。
4. GitHub Ruleset `Protect main` 已要求实际出现的 `license/cla` 与 `verify`，并启用
   严格状态检查；规则仍应使用具备仓库管理权限的账号定期复核。
5. CLA Assistant 不可用、仓库权限被撤销或协议修订未完成重新签署验证时，暂停合并
   外部版权性贡献，不得用管理员绕过替代签署记录。

## 4. 验收矩阵

| 场景 | 要求 |
| --- | --- |
| 未签署 | CLA 评论出现，`license/cla` 为 pending/failure，分支规则阻止合并 |
| 完成签署 | 显示正式协议和全部必填字段，签署后状态变为 success |
| 重新检查 | 已签署用户触发 recheck 后仍为 success，不重复产生无意义记录 |
| 多提交者 PR | 每位非豁免提交者都满足要求后才能通过 |
| Gist 新修订 | 新 PR 要求重新签署，旧修订与历史贡献仍可审计 |
| Dependabot | 仅在确认机器人无法签署且更新仍经 CI/评审后显式豁免，不使用通配豁免 |
| 权限撤销 | CLA 检查失败可见并阻止合并，不能静默放行 |

首次激活已经验证托管服务可产生成功状态，公开 ruleset 也已要求 CLA 与质量检查。
协议修订后的重新签署、多提交者、Dependabot 和权限撤销场景仍应按
[`TODO.md`](../TODO.md) 与私有合规计划定期演练；未完成
这些维护演练不改变已签署 v1.0 对既有贡献的效力，但会阻止合并无法可靠核验的新贡献。

## 5. 激活后的维护

- 每季度把签署清单和 Gist 修订索引导出到访问受限的私有合规系统；导出文件加密，
  并纳入恢复演练。
- 不在 Issue 或 PR 中处理法定姓名、私人邮箱、雇主授权或更正材料；转入已验证邮箱
  和私有记录。
- 协议变更先形成新候选版本并复核，记录旧版本适用范围，再更新 Gist、测试重新
  签署，最后更新仓库中的正式版本与必需版本。
- 定期核对仓库 `CLA.md` 的正式法律正文、Gist 正文和 metadata；状态说明与
  Activation Record 可以只存在仓库中，但签署人实际接受的条款不能发生漂移。
- 联系邮箱、CLA Assistant 或 GitHub 组织所有权发生变化时，先暂停外部合并，再
  完成权限、恢复路径和隐私说明复核。

## 参考

- [CLA Assistant README](https://github.com/cla-assistant/cla-assistant)
- [CLA Assistant custom-fields schema](https://raw.githubusercontent.com/cla-assistant/cla-assistant/main/custom-fields-schema.json)
- [Harmony Agreements](https://www.harmonyagreements.org/)
- [GitHub rulesets documentation](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets)

# 工作台组件与交互约定

## 组件分工

| 改动 | 入口 | 约定 |
| --- | --- | --- |
| 弹窗外壳 | [WorkbenchDialog](../src/components/WorkbenchDialog.astro) | 共用标题、关闭按钮和[滚动布局](../src/styles/workbench-dialog.css)。底部操作放进 actions 插槽，正文滚动时仍可操作。沿用工作台的打开、关闭、焦点返回和 Escape 处理。 |
| 控件 | [ui-controls.ts](../src/scripts/ui-controls.ts) | 保留原生 select、label 和输入校验。动态加入的选择器只增强一次。程序改变原生选项时同步可见文字，用户选择由 change 事件处理。 |
| 表单和文本 | [ui.ts](../src/scripts/ui.ts) | 表单用 onFormSubmit 取得当前表单。优先用 textContent 显示数据，生成标记时转义文本及属性，库存共用 formatNumber。 |
| 外观 | [stock-tools.css](../src/styles/stock-tools.css) | 继承已有主题、间距和按钮样式。主操作用 button primary，行内操作用 text-button。按状态显示文字，颜色只作辅助。 |
| 个人偏好 | [member-preference.ts](../src/scripts/member-preference.ts) | 限当前浏览器和当前账号。仅保存界面偏好，无法持久化时仍可操作。权限、账本、凭证和共享设置均由服务端管理。 |

## 切换与登记

- 「全部 / 我的」和「入库 / 领用」使用 [WorkbenchSwitch](../src/components/WorkbenchSwitch.astro)。保留原生按钮和可读组名，选中效果与辅助技术都读 `aria-pressed`。轨道圆角 12 px，选中块内缩 4 px、圆角 8 px，点击区至少 44 px 高。工具栏只分配宽度，不另改选中块形状。面板导航仍用 tablist。
- 首页、我的记录、库存详情、预警和扫码通过 [registration.open](../src/scripts/registration.ts) 进入同一登记表单。已选耗材使用当前库存，不复制历史数量、去向和备注。表单内扫码保留正在编辑的内容。提交结果未确认时优先核对原记录。普通数量可用加减或直接填写，追踪库存进入明细。
- 工作台启动时先显示首页。库存行、成员卡和审计人员选项在首次打开相应页面时生成。切换账号时清理旧内容，数据刷新后从最新快照渲染。

## 表单和详情

- [成员管理](../src/components/MemberDialogs.astro)中，添加成员只有一个表单，用 layout 插槽让表单包住滚动正文和固定操作区。编辑成员有多项独立操作，每个提交按钮紧跟对应的字段，底部只放关闭按钮。
- [系统设置](../src/components/SettingsDialog.astro)通过 layout 排列分类和面板，窄屏用 back 插槽返回分类。标签组用 bindTabNavigation 按方向响应方向键，Home 和 End 跳到首尾。手机上的普通分类按钮保留浏览器默认行为。
- [库存明细](../src/components/InventoryDetailDialog.astro)打开时先隐藏上次内容。收到明细、异常或操作记录后，只有仍属于当前打开的耗材才能更新界面。关闭或退出账号后忽略迟到的响应。

## 增加业务功能

- [补货提醒](../src/scripts/stock-alerts.ts)从可用库存计算。安全线判断与汇总放在[库存领域规则](../packages/core/src/domain/inventory/stock-alert.mjs)。归档耗材不触发提醒，同一耗材可有多个有效期批次，总数按耗材去重。实验室开关影响显示，个人已读只影响新提醒。进入登记时按当前权限重新查找耗材，沿用现有入库表单。
- [标签模板](../src/scripts/label-template.mjs)定义可选字段和实际输出内容。[单张与批量弹窗](../src/components/LabelDialogs.astro)复用同一组选项。[绘制器](../src/scripts/label-renderer.ts)只接收尺寸、二维码和文字。新增模板时保留稳定标识，避免把实时库存印在纸上。
- 单机和团队工作台使用相同组件。设备、成员权限和可用能力由当前会话提供。各功能通过初始化函数接收必要回调，避免相互读写弹窗内部状态。

## 验证

在源码仓库运行 `check` 检查工作台脚本和 Astro 页面。规则测试见 `tests/workbench-tools.test.mjs`。单机和团队交互回归分别见 `tests/e2e/critical-flow.spec.mjs` 和 `tests/e2e/shared-stock-registration.spec.mjs`。用键盘、鼠标和触屏检查模板选择、只读权限、换账号以及窄屏按钮可见性。

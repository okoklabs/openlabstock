# OpenLabStock 部署模式与代码边界

状态：目标架构已确定；运行时正在分阶段拆分。2026-12-08 已将 Fine/Supabase 与 OKK 共享 PostgreSQL 从默认自部署启动的静态依赖改为显式动态装配；业务路由、授权和组合根仍未完全拆开。最后审查：2026-12-08。

## 决策

维护一套库存产品和业务规则，组合成两种部署模式；不维护“OKK 私有版”和“GitHub 开源版”两份产品源码。

| 模式 | 使用者 | 身份与租户来源 | 数据库 | 运维责任 |
| --- | --- | --- | --- | --- |
| 自部署单实验室 | 实验室自行部署者 | 本实例的本地账号；独立实验室数据，不接受浏览器切换租户 | 默认 SQLite；由部署者管理备份 | 部署者 |
| OKK Lab 云托管 | OKK Lab 团队 | 服务端验证身份、成员关系与有效权益；租户只能由服务端解析 | 共享 PostgreSQL 与 RLS | OKK 平台 |

两种模式共用库存领域规则、应用用例、工作台 UI 和公开 API 契约。身份认证、租户解析、存储事务和部署入口由不同服务端组合根接入。UI 不依据公开环境变量或请求体中的 `team_id` 决定授权。

## 仓库与发布边界

公共 `openlabstock` 仓库应包含：

- 可独立构建和运行的自部署应用；
- 与部署模式无关的库存领域规则、应用用例、HTTP 契约和存储端口；
- 本地账号、单实验室上下文和 SQLite 自部署适配器；
- 合成数据的单元测试、契约测试、隔离测试和通用部署模板。

私有 OKK 工作区负责：

- OKK Fine 身份桥接、团队成员关系、权益和开通续期；
- OKK 域名到团队的解析和服务端团队上下文；
- Supabase 控制面、共享 PostgreSQL/RLS 适配器、生产密钥、备份和监控。

私有实现依赖不可变的 OpenLabStock Release/tag，不复制库存业务文件。公共自部署应用不依赖 OKK 账号、订阅或生产控制面；OKK 私有组合根不进入自部署生产包。

## 目标代码结构

这是供渐进重构使用的目标图，目录尚未全部建立。OpenLabStock 保持独立、可下载和可部署的 GitHub 项目；OKK 私有工作区只实现托管适配器与运维，不维护第二份库存业务规则。

```text
okkgym/                              # 私有多产品工作区
├─ okklab/openlabstock/              # 同步到 GitHub 的 OpenLabStock 源码根
│  ├─ src/
│  │  ├─ domain/                     # 库存、流水、成员等纯业务规则
│  │  ├─ application/                # 入库、出库、盘点、导入/导出用例
│  │  ├─ contracts/                  # Storage、AuthContext、TenantContext
│  │  ├─ adapters/self-hosted/
│  │  │  ├─ auth-local/              # 本地账号与会话
│  │  │  ├─ tenant-single/           # 单实验室上下文，服务端固定
│  │  │  └─ storage-sqlite/          # 自部署默认数据库
│  │  ├─ http/                       # 路由、DTO、错误映射
│  │  ├─ ui/                         # 工作台组件、页面与浏览器脚本
│  │  └─ composition/self-hosted.mjs # 自部署组合根
│  ├─ deploy/self-hosted/            # Compose、systemd、反向代理样例
│  └─ tests/
│     ├─ unit/                       # 领域规则
│     ├─ contracts/                  # 存储和身份适配器共用契约
│     ├─ tenancy/                    # 合成双租户越权与并发测试
│     └─ e2e/                        # 自部署关键流程
├─ web/lib/okklab/openlabstock/      # 只在 OKK 私有工作区
│  ├─ auth/                          # Fine 身份验证桥接
│  ├─ tenancy/                       # 成员、团队和租户上下文解析
│  ├─ entitlements/                  # 开通、状态和有效期校验
│  ├─ storage-postgres/              # 共享 PostgreSQL 与 RLS 适配器
│  └─ composition/okklab-saas.mjs    # OKK 托管组合根
├─ supabase/                         # 私有控制面 schema、RLS 与迁移
└─ infra/okklab/                     # 私有部署、备份、监控和发布记录
```

OKK SaaS 以不可变 OpenLabStock Release/tag 作为核心和 UI 依赖，不能从其目录拷贝一份后单独改库存逻辑。开发期间可用本地 workspace 链接；部署构建必须锁定确切 tag/commit，并把 OKK 适配器放进 SaaS 运行包。公共自部署生产包只装配 `composition/self-hosted.mjs`、本地认证、单实验室上下文与 SQLite。共享 PostgreSQL 不能由公开自部署环境变量切换启用。

这是有界模块的单体应用，不必一开始拆成微服务。只有当独立扩缩、独立发布或故障隔离成为实际需求时，才把边界拆成进程或服务。

## 当前实际边界与阻断

- `server.mjs` 仍是约 3,400 行的混合组合根，并直接处理 Fine 会话与团队 Host。`src/server/composition/runtime.mjs` 让默认自部署启动不静态加载 Fine/Supabase 与共享 PostgreSQL 运行时；共享模式仍由公开源码中的显式 `SHARED_POSTGRES_API` 开关启用，尚未移入 OKK 私有组合根。
- `scripts/check-public-boundary.mjs` 已防止自部署入口重新静态导入两个托管适配器；它证明默认启动的模块加载边界，不证明私有实现已经从公开源码树或公开 Docker 上下文中删除。
- `src/storage/postgres.mjs` 与 `deploy/postgres/schema.sql` 依赖 `okklab_shared` 和 OKK 控制面，不是可独立部署的通用 PostgreSQL 单租户适配器。
- 现有组件测试覆盖一些共享 PostgreSQL 命令和身份路径，但尚未为 SQLite 与 SaaS 适配器运行同一套应用服务契约测试。
- 当前 `public:check` 通过可证明治理、许可和默认启动静态导入边界检查完成；在 SaaS 代码移出公开源码、生产包白名单与共同应用服务合同测试完成前，不能据此推断自部署产物已和 SaaS 运行时完全分离。

## 必须固定的安全契约

1. 团队 ID 只来自经过验证的服务端上下文；忽略或拒绝客户端提交的租户字段。
2. 每次共享数据库事务在同一个事务上下文内设置租户，再执行所有读写；不能把连接池中的会话级租户状态留给下一请求。
3. 共享模式的每张业务表都必须有租户归属与 RLS 策略；运行角色不得是超级用户或 `BYPASSRLS`。
4. 授权检查与写操作需要形成可测试的事务边界；跨团队读写、导出、二维码、附件和恢复都要纳入隔离测试。
5. 自部署模式只暴露一套本地身份和数据；不得因为启用某个环境变量就自动变成多租户 SaaS。
6. 两种模式运行同一组应用服务契约测试；至少验证重复请求、回滚、角色拒绝、两租户同名对象和并发写入。

## 落地顺序

1. 从 `server.mjs` 抽出库存应用服务及其存储、身份、租户端口；保持单实验室 SQLite 组合根为默认入口。
2. 将 Fine、Supabase、团队解析、权益与 SaaS PostgreSQL 组合移到私有 `web/lib/okklab/openlabstock/`，自部署构建不得导入这些模块。
3. 为 SQLite 与 SaaS 存储运行同一套应用服务契约测试；补齐双租户越权、导出、恢复、重复提交及并发测试。
4. 为自部署生产包建立文件/依赖白名单检查，并在新建空库上运行构建、启动、登录、库存与备份 smoke test。
5. 通过公共边界、完整验证和发布检查后，再公开同步到 GitHub；OKK 云端部署另外执行数据库备份、候选包验收、健康检查和回滚记录。

## 首发阶段的数据策略

OpenLabStock 和 OKK Lab 尚未正式开放。首次正式开放前可直接重做实验性 schema、API 与迁移设计，不为未发行数据保留兼容分支；从空白 schema 验证自部署和 SaaS 的初始化。自部署用户产生正式数据后，迁移才进入兼容契约。每个对外 Release 仍需写清备份及恢复步骤。

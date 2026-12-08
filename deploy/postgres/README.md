# Shared PostgreSQL prototype

`schema.sql` is an isolated schema contract for the future shared OpenLabStock worker. It is not included in the production Compose startup and must not be applied to the current SQLite instance or to the production database without a reviewed migration.

The script expects the OKK control-plane tables from migrations `0099`–`0102`, especially `private.okklab_teams` and `private.okklab_team_members`. It creates a prototype settings, materials, quantity transactions, inventory-unit, inventory-event, and stocktake slice so the adapter and RLS contract can be tested first. Attachment handling, tenant restore, and production HTTP integration still need subsequent work.

The application connection must use a dedicated PostgreSQL role with no `BYPASSRLS`. Each transaction must set the following values before any business query:

```sql
select set_config('app.tenant_id', $1, true);
select set_config('app.actor_user_id', $2, true);
select set_config('app.request_id', $3, true);
```

Create and grant that runtime role in the isolated database separately. The
schema intentionally does not guess a role name or grant access to the
Supabase `authenticated` role:

```sql
grant usage on schema okklab_shared to okklab_runtime;
-- 0103 also grants conditional USAGE on private for the team-access resolver.
grant select, insert, update, delete on all tables in schema okklab_shared to okklab_runtime;
grant usage, select on all sequences in schema okklab_shared to okklab_runtime;
```

The role must be denied `BYPASSRLS`, and the connection string must be kept in
the server environment only.

The values are set by `src/storage/postgres.mjs`. Do not place a service-role key or a production connection string in a fixture, browser bundle or benchmark command.

## Supabase 请求上下文

`src/server/supabase-context.mjs` 提供 HTTP 迁移阶段使用的认证边界。它在请求进入存储层前完成以下工作：

- 使用 `SUPABASE_JWT_SECRET` 校验 HS256 access token，并检查 `exp`、可选的 `nbf`、`iss`、`aud` 和 `authenticated` 角色；service-role token 会被拒绝。
- 要求调用方注入 `resolveTeamAccess`，由控制面查询团队状态、成员状态、角色、计划和到期时间。
- 只有 active team、active membership、允许的角色和未过期权益才能生成 `StorageContext`。
- `teamId` 必须是请求边界解析出的 UUID。请求里的 `x-request-id` 只有在是 UUID 时才复用，否则生成新的 UUID。

生产环境应同时设置 `SUPABASE_JWT_ISSUER` 和 `SUPABASE_JWT_AUDIENCE`。模块目前只作为可测试的请求边界，尚未替换现有 `server.mjs` 的 SQLite 会话路由。接入时应让控制面 RPC 或等价的服务端查询实现 `resolveTeamAccess`，再把返回的上下文传入 `adapter.withRead` 或 `adapter.withWrite`。

`src/server/supabase-team-access.mjs` 封装迁移 `0103` 提供的 runtime-only 解析函数。它使用参数化 UUID 查询，将空 JSON 返回转换为无权限结果，并拒绝跨团队、无效角色或非 active 状态。数据库异常只返回稳定的服务不可用错误，不向 HTTP 响应泄露连接或 SQL 细节。

The first command slice lives in `src/storage/postgres-commands.mjs`. It covers settings, materials, quantity transactions, inventory-unit state changes, stocktake workflow and audit records. Callers receive it through `adapter.createCommands(client, context)` inside `withRead` or `withWrite`. The commands do not start or commit transactions, so quantity changes and their audit record remain in the same caller transaction. Quantity-based stocktakes lock the material, verify the expected snapshot, write an `inventory_adjustment` transaction for each difference, and finish with one idempotent completion audit. Inventory-unit and tracked items must first pass `resolveStocktakeItem`, which verifies the usable unit balance against the count, and never rewrite aggregate quantity. Tenant export is available for the prototype tables. Restore only validates a snapshot and returns a plan until merge and attachment semantics are finalized.

## HTTP 迁移第一步

`src/server/postgres-inventory-api.mjs` 提供独立的结构化控制器，覆盖共享设置、耗材列表与创建、数量流水列表与登记。调用方先用 `src/server/supabase-context.mjs` 验证 Supabase Bearer token，再把得到的 `StorageContext` 传入控制器。控制器会再次校验 UUID 租户上下文，所有读写均通过 `withRead` 或 `withWrite` 获取连接和事务，不接受请求体中的租户字段。

正式接入 `server.mjs` 时，先在 `/api/shared/*` 挂载该控制器，完成前端灰度和双读对账后，再迁移同名业务路由。当前控制器不会改变默认 SQLite，也不会自动执行数据库迁移。

`src/server/shared-postgres-handler.mjs` 是挂载层的组合入口。它从 Node 请求读取 Bearer token、请求 ID和来源地址，调用 `resolveSupabaseStorageContext` 完成 JWT 与团队权限校验，再调用库存控制器。挂载方必须显式传入 `resolveTeamAccess`，请求体顶层的 `teamId` 与 `tenantId` 会在进入业务命令前被丢弃。生产反向代理只有在明确配置可信代理时才应把 `x-forwarded-for` 传入来源审计。

## SQLite 到共享 PostgreSQL 的迁移

`scripts/migrate-sqlite-to-postgres.mjs` 是首轮租户迁移工具。它默认只读取 SQLite 并输出计划，必须显式加入 `--apply` 才会写入目标数据库。目标团队、Supabase Auth 用户和 owner 成员必须已经存在。SQLite 密码哈希不会被读取或复制。

先生成计划：

```bash
corepack pnpm migrate:sqlite-to-postgres \
  --sqlite ./data/labstock.sqlite \
  --team-id <team-uuid> \
  --owner-user-id <supabase-auth-uuid> \
  --request-id <new-uuid> \
  --user-map ./user-map.json \
  --json
```

`user-map.json` 只保存旧 SQLite 用户 id 或 username 到 Supabase Auth UUID 的映射，例如：

```json
{
  "legacy-owner-id": "00000000-0000-4000-8000-000000000001",
  "owner-login": "00000000-0000-4000-8000-000000000001"
}
```

计划必须为 `ready` 后，再在只允许内网访问的迁移环境中加入 `--apply --connection "$DATABASE_URL"`。迁移在一个 PostgreSQL 事务中执行，并以 `(team_id, request_id)` 审计记录实现重试幂等。目标团队已有业务数据时会停止，避免覆盖已有库存。当前共享原型还没有迁移附件、历史分组标签和旧盘点表，计划会明确列出这些信息。


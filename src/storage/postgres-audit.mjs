import { encodeRecordCursor } from '../server/record-query.mjs';

const auditTargetTypes = new Set([
  'all', 'user', 'settings', 'group', 'tag', 'material', 'inventory_status', 'inventory_unit',
  'inventory_anomaly', 'stocktake', 'database', 'transaction', 'inventory_event',
]);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const cursorTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u;

// Translate shared command names where the audit screen already has an equivalent action.
const auditActions = {
  'account.create': { action: 'user.create', label: '新增成员账号' },
  'account.update': { action: 'user.update', label: '修改成员账号' },
  'account.delete': { action: 'user.delete', label: '删除成员账号' },
  'account.password_reset': { action: 'user.password_reset', label: '重置成员密码' },
  'account.status_update': { label: '修改账号状态' },
  'account.group_update': { action: 'user.group_change', label: '调整成员分组' },
  'account.profile_update': { action: 'user.profile_update', label: '修改个人资料' },
  'account.password_change': { action: 'account.password_change', label: '修改自己的密码' },
  'account.owner_bootstrap': { label: '创建系统所有者账号' },
  'account.owner_password_reset': { label: '重置系统所有者密码' },
  'team.group_create': { action: 'group.create', label: '新增组织分组' },
  'team.group_update': { action: 'group.update', label: '修改组织分组' },
  'team.group_delete': { action: 'group.delete', label: '删除组织分组' },
  'team.tag_create': { action: 'tag.create', label: '新增成员标签' },
  'team.tag_update': { action: 'tag.update', label: '修改成员标签' },
  'team.tag_delete': { action: 'tag.delete', label: '删除成员标签' },
  'inventory.transaction': { label: '登记库存流水' },
  'inventory.import': { label: '批量导入库存' },
  'inventory.unit_transition': { label: '登记库存单元操作' },
  'stocktake.complete': { action: 'stocktake.complete', label: '完成盘点任务' },
  'stocktake.cancel': { action: 'stocktake.cancel', label: '取消盘点任务' },
};

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function decodeAuditCursor(value) {
  if (!value) return null;
  try {
    if (!/^[\w-]{1,250}$/u.test(value)) throw new Error();
    const { occurredAt, id } = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (typeof occurredAt !== 'string' || !cursorTimePattern.test(occurredAt)
      || new Date(occurredAt).toISOString() !== `${occurredAt.slice(0, -4)}Z`
      || typeof id !== 'string' || !/^[1-9]\d{0,18}$/u.test(id) || BigInt(id) > 9223372036854775807n) {
      throw new Error();
    }
    return { occurredAt, id };
  } catch {
    throw badRequest('审计分页位置无效，请重新打开记录页');
  }
}

export function postgresAuditPageOptions(query) {
  const pageSize = Number(query.get('pageSize') ?? 60);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw badRequest('每页数量需为 1-100');
  const keyword = (query.get('q') ?? '').trim();
  if (keyword.length > 100 || keyword.includes('\0')) throw badRequest('搜索内容无效');
  const targetType = query.get('type') ?? 'all';
  if (!auditTargetTypes.has(targetType)) throw badRequest('审计对象类型无效');
  const actor = query.get('actor');
  const actorId = actor && actor !== 'all' ? actor : null;
  if (actorId && !uuidPattern.test(actorId)) throw badRequest('操作者无效');
  const from = query.get('from') || null;
  if (from && (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2}))?$/u.test(from)
    || Number.isNaN(new Date(from).valueOf())
    || new Date(from.slice(0, 10)).toISOString().slice(0, 10) !== from.slice(0, 10))) {
    throw badRequest('起始时间无效');
  }
  const exportAll = query.get('mode') === 'export';
  const cursor = exportAll ? null : decodeAuditCursor(query.get('cursor'));
  return { pageSize, keyword, targetType, actorId, from, cursor, exportAll };
}

// Use the original bigint inside PostgreSQL and cast at projection time so JSON never rounds it.
const matchingLogs = `
  select logs.id, logs.id::text as audit_id, logs.actor_user_id, actor.name as actor_name,
         case when actor.is_owner then 'owner' when actor.role = 'viewer' then 'member' else actor.role end as actor_role,
         logs.action, case logs.object_type when 'account' then 'user' else logs.object_type end as target_type,
         logs.object_id, logs.request_id, logs.occurred_at,
         to_char(logs.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_time,
         target.name as target_name
    from okklab_shared.audit_logs logs
    left join okklab_shared.accounts actor on actor.team_id = logs.team_id and actor.id = logs.actor_user_id
    cross join lateral (
      select case when logs.object_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  then logs.object_id::uuid end as id
    ) target_key
    left join okklab_shared.accounts account on logs.object_type in ('account', 'user') and account.team_id = logs.team_id and account.id = target_key.id
    left join okklab_shared.groups member_group on logs.object_type = 'group' and member_group.team_id = logs.team_id and member_group.id = target_key.id
    left join okklab_shared.tags tag on logs.object_type = 'tag' and tag.team_id = logs.team_id and tag.id = target_key.id
    left join okklab_shared.materials material on logs.object_type = 'material' and material.team_id = logs.team_id and material.id = target_key.id
    left join okklab_shared.inventory_statuses status on logs.object_type = 'inventory_status' and status.team_id = logs.team_id and status.id = target_key.id
    left join okklab_shared.inventory_units unit on logs.object_type = 'inventory_unit' and unit.team_id = logs.team_id and unit.id = target_key.id
    left join okklab_shared.stocktakes stocktake on logs.object_type = 'stocktake' and stocktake.team_id = logs.team_id and stocktake.id = target_key.id
    left join okklab_shared.transactions movement on logs.object_type = 'transaction' and movement.team_id = logs.team_id and movement.id = target_key.id
    left join okklab_shared.inventory_events event on logs.object_type = 'inventory_event' and event.team_id = logs.team_id and event.id = target_key.id
    cross join lateral (
      select coalesce(account.name, member_group.name, tag.name, material.name, status.name,
                      nullif(unit.label, ''), nullif(unit.position_code, ''), stocktake.title,
                      movement.material_name, event.material_name, '') as name
    ) target
   where logs.team_id = $1
     and (select okklab_shared.current_team_role($1, array['owner', 'admin']::text[]))
     and ($2 = 'all' or logs.object_type = $2 or ($2 = 'user' and logs.object_type = 'account'))
     and ($3::uuid is null or logs.actor_user_id = $3)
     and ($4::timestamptz is null or logs.occurred_at >= $4)
     and ($5 = '' or strpos(lower(concat_ws(' ', actor.name, logs.action, logs.object_type, logs.object_id,
           target.name, logs.request_id, $6::jsonb -> logs.action ->> 'action', $6::jsonb -> logs.action ->> 'label')), lower($5)) > 0)`;
const auditSort = 'order by occurred_at desc, id desc';

function mapAuditLog(row) {
  const mappedAction = Object.hasOwn(auditActions, row.action) ? auditActions[row.action] : {};
  return {
    id: row.audit_id,
    actorUserId: row.actor_user_id ?? '',
    actorName: row.actor_name ?? (row.actor_user_id ? '历史成员' : '系统'),
    actorRole: row.actor_role ?? (row.actor_user_id ? '' : 'system'),
    action: mappedAction.action ?? row.action,
    actionLabel: mappedAction.label,
    targetType: row.target_type,
    targetId: row.object_id ?? '',
    targetName: row.target_name,
    summary: mappedAction.action ? '' : mappedAction.label ?? '',
    before: null,
    after: null,
    sourceIp: '',
    requestId: row.request_id,
    occurredAt: row.cursor_time,
  };
}

export async function queryPostgresAuditLogs(client, context, { pageSize, keyword, targetType, actorId, from, cursor, exportAll }) {
  const values = [context.tenantId, targetType, actorId, from, keyword, JSON.stringify(auditActions)];
  if (exportAll) {
    const { rows } = await client.query(`${matchingLogs} ${auditSort}`, values);
    return { items: rows.map(mapAuditLog), total: rows.length, hasMore: false, nextCursor: '', exportedAt: new Date().toISOString() };
  }
  const { rows: [result] } = await client.query(
    `with matching_logs as not materialized (${matchingLogs}),
          page as (
            select * from matching_logs
             where ($7::timestamptz is null or (occurred_at, id) < ($7, $8::bigint))
             ${auditSort} limit $9
          )
     select (select count(*) from matching_logs) as total,
            coalesce((select jsonb_agg(page ${auditSort}) from page), '[]'::jsonb) as records`,
    [...values, cursor?.occurredAt ?? null, cursor?.id ?? null, pageSize + 1],
  );
  const hasMore = result.records.length > pageSize;
  const rows = result.records.slice(0, pageSize);
  const last = rows.at(-1);
  const nextCursor = hasMore ? encodeRecordCursor({ occurredAt: last.cursor_time, id: last.audit_id }) : '';
  return { items: rows.map(mapAuditLog), total: Number(result.total), hasMore, nextCursor };
}

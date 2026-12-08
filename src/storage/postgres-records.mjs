import { PostgresCommandError } from './postgres-commands.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const matchingRecords = `
  select 'transaction' as kind, 2 as source_order, t.id, t.occurred_at, to_jsonb(t) as record
    from okklab_shared.transactions t
   where t.team_id = $1
     and ($2::uuid is null or t.actor_user_id = $2)
     and ($3::timestamptz is null or t.occurred_at >= $3)
     and ($4::timestamptz is null or t.occurred_at < $4 + interval '1 millisecond')
     and ($5 = 'all' or t.type = $5)
     and ($6 = '' or strpos(lower(concat_ws(' ', t.material_name, t.inventory_unit_label,
                t.position_code, t.status_name, t.owner_name, t.actor_name, t.group_name, t.counterparty, t.note)), lower($6)) > 0)
  union all
  select 'event' as kind, 1 as source_order, e.id, e.occurred_at,
         to_jsonb(e) || jsonb_build_object('actor_name', coalesce(a.name, ''), 'material_unit', m.unit) as record
    from okklab_shared.inventory_events e
    left join okklab_shared.accounts a on a.team_id = e.team_id and a.id = e.actor_user_id
    left join okklab_shared.materials m on m.team_id = e.team_id and m.id = e.material_id
   where e.team_id = $1
     and ($2::uuid is null or e.actor_user_id = $2)
     and ($3::timestamptz is null or e.occurred_at >= $3)
     and ($4::timestamptz is null or e.occurred_at < $4 + interval '1 millisecond')
     and ($5 = 'all' or ($5 = 'use' and e.event_type in ('use', 'use_correction'))
                    or ($5 = 'inventory_event' and e.event_type not in ('use', 'use_correction')))
     and ($6 = '' or strpos(lower(concat_ws(' ', e.material_name, e.inventory_unit_label,
                e.from_position_code, e.to_position_code, e.from_status_name, e.to_status_name,
                e.from_owner_name, e.to_owner_name, a.name, e.counterparty, e.note,
                case e.from_access_scope when 'shared' then '开放使用' when 'user' then '成员自用' end,
                case e.to_access_scope when 'shared' then '开放使用' when 'user' then '成员自用' end)), lower($6)) > 0)`;

const recordSort = 'order by occurred_at desc, source_order desc, id desc';
const preciseTime = 'to_char(occurred_at at time zone \'UTC\', \'YYYY-MM-DD"T"HH24:MI:SS.US"Z"\')';

export async function queryPostgresStockRecords(client, context, { userId, from, to, type, query, cursor, pageSize }, { exportAll = false } = {}) {
  const values = [context.tenantId, userId || null, from || null, to || null, type, query];
  if (exportAll) {
    const { rows } = await client.query(`${matchingRecords} ${recordSort}`, values);
    return { rows, total: rows.length, nextCursor: null };
  }
  if (cursor && !UUID.test(cursor.id)) {
    throw new PostgresCommandError('INVALID_INPUT', '记录分页游标无效，请重新打开记录页');
  }
  const { rows: [result] } = await client.query(
    `with matching_records as not materialized (${matchingRecords}),
          page as (
            select *, ${preciseTime} as cursor_time
              from matching_records
             where ($7::timestamptz is null or (occurred_at, source_order, id) < ($7, $8::integer, $9::uuid))
             ${recordSort} limit $10
          )
     select (select count(*) from matching_records) as total,
            coalesce((select jsonb_agg(page ${recordSort}) from page), '[]'::jsonb) as records`,
    [...values, cursor?.occurredAt ?? null, cursor?.sourceOrder ?? null, cursor?.id ?? null, pageSize + 1],
  );
  const hasMore = result.records.length > pageSize;
  const rows = result.records.slice(0, pageSize);
  const last = rows.at(-1);
  const nextCursor = hasMore ? { occurredAt: last.cursor_time, sourceOrder: last.source_order, id: last.id } : null;
  return { rows, total: Number(result.total), nextCursor };
}

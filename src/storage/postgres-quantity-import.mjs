import { createHash } from 'node:crypto';
import { planQuantityImport } from '../server/quantity-import.mjs';

const importAction = 'inventory.import';
const importRoleError = { status: 403, body: { error: '只有库存管理员及以上身份可以批量导入' } };

// Read opening balances before the writes. Compute deltas at the scale used by
// the ledger, so a quantity that rounds to the existing balance adds no entry.
const applyQuantityImport = `
  with batch as materialized (
    select input.id, input.name, input.category, input.quantity::numeric(18,3), input.safety_stock::numeric(18,3),
           input.expiry_warning_days, input.unit, input.spec, material.quantity as previous_quantity
      from jsonb_to_recordset($3::jsonb) as input(
        id uuid, name text, category text, quantity numeric, safety_stock numeric,
        expiry_warning_days integer, unit text, spec text
      )
      left join okklab_shared.materials material on material.team_id = $1 and material.id = input.id
  ), updated as (
    update okklab_shared.materials material
       set category = batch.category, quantity = batch.quantity, safety_stock = batch.safety_stock,
           unit = batch.unit, spec = batch.spec, updated_at = now()
      from batch where material.team_id = $1 and material.id = batch.id
      returning material.id
  ), created as (
    insert into okklab_shared.materials (id, team_id, name, category, quantity, safety_stock, expiry_warning_days, unit, spec)
    select id, $1, name, category, quantity, safety_stock, expiry_warning_days, unit, spec
      from batch where previous_quantity is null
    returning id
  ), changed as (
    select id from updated union all select id from created
  ), actor as (
    select account.name, account.group_id, member_group.name as group_name
      from okklab_shared.accounts account
      join okklab_shared.groups member_group on member_group.team_id = account.team_id and member_group.id = account.group_id
     where okklab_shared.current_auth_mode() = 'internal'
       and account.team_id = $1 and account.id = $2 and account.active
  ), movements as (
    insert into okklab_shared.transactions (
      team_id, actor_user_id, actor_name, group_id, group_name, material_id, material_name,
      type, quantity, unit, counterparty, note, source_type, operation
    )
    select $1, $2, coalesce(actor.name, 'OKK 账号用户'), coalesce(actor.group_id::text, ''), coalesce(actor.group_name, ''),
           batch.id, batch.name, case when batch.quantity > coalesce(batch.previous_quantity, 0) then 'in' else 'out' end,
           abs(batch.quantity - coalesce(batch.previous_quantity, 0)), batch.unit, 'Excel 批量导入',
           case when batch.previous_quantity is null then 'Excel 导入期初库存' else 'Excel 导入库存调整' end,
           'inventory_adjustment', 'stock'
      from batch join changed using (id) left join actor on true
     where batch.quantity <> coalesce(batch.previous_quantity, 0)
    returning id
  )
  select (select count(*)::int from changed) as imported, (select count(*)::int from movements) as adjustments`;

export async function importPostgresQuantities(client, context, rows) {
  const { tenantId, actorUserId, requestId } = context;
  const { rows: [permission] } = await client.query(
    `select okklab_shared.current_team_role($1, array['owner', 'admin', 'inventory']::text[]) as allowed`,
    [tenantId],
  );
  if (!permission.allowed) return importRoleError;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 500) {
    const { status, error } = planQuantityImport({ rows, materials: [], user: { id: actorUserId } });
    return { status, body: { error } };
  }

  // Serialize imports even when a row refers to a previously unknown material.
  await client.query(`select pg_advisory_xact_lock(hashtextextended('okklab.quantity-import:' || $1::uuid::text, 0))`, [tenantId]);
  const inputHash = createHash('sha256').update(JSON.stringify(rows.map((row) => ({
    name: row?.name, category: row?.category, quantity: row?.quantity,
    safetyStock: row?.safetyStock, unit: row?.unit, spec: row?.spec,
  })))).digest('hex');
  const { rows: [prior] } = await client.query(
    `select actor_user_id, action, detail from okklab_shared.audit_logs where team_id = $1 and request_id = $2`,
    [tenantId, requestId],
  );
  if (prior) {
    if (prior.actor_user_id !== actorUserId || prior.action !== importAction || prior.detail.inputHash !== inputHash) {
      return { status: 409, body: { error: '该请求编号已用于其他库存操作' } };
    }
    const { imported, adjustments } = prior.detail;
    return { status: 200, body: { imported, adjustments } };
  }

  // These locks also serialize with ordinary stock registration before we read
  // target quantities. Use a consistent order when taking multiple row locks.
  const { rows: existing } = await client.query(
    `select id, name, category, quantity, unit, tracking_mode, active, expiry_warning_days
       from okklab_shared.materials where team_id = $1 order by id for update`,
    [tenantId],
  );
  const plan = planQuantityImport({
    rows,
    materials: existing.map((material) => ({
      ...material, quantity: Number(material.quantity), trackingMode: material.tracking_mode,
      expiryWarningDays: material.expiry_warning_days,
    })),
    user: { id: actorUserId },
  });
  if (!plan.ok) return { status: plan.status, body: { error: plan.error } };

  const batch = plan.materials.map((material) => ({
    id: material.id, name: material.name, category: material.category, quantity: material.quantity,
    safety_stock: material.safetyStock, expiry_warning_days: material.expiryWarningDays, unit: material.unit, spec: material.spec,
  }));
  const { rows: [result] } = await client.query(applyQuantityImport, [tenantId, actorUserId, JSON.stringify(batch)]);
  if (result.imported !== plan.imported) throw new Error('Inventory import expected every planned material to be written');
  await client.query(
    `insert into okklab_shared.audit_logs (team_id, actor_user_id, request_id, action, object_type, detail)
     values ($1, $2, $3, $4, 'material', $5::jsonb)`,
    [tenantId, actorUserId, requestId, importAction, JSON.stringify({ ...result, inputHash })],
  );
  return { status: 200, body: result };
}

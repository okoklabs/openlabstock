import { createHash, randomUUID } from 'node:crypto';
import { brandIconResource, brandIconUrl, isBrandIconUrl, normalizeBrandIcon } from '../server/brand-icon.mjs';
import { inventoryUnitDisplayLabel } from '../server/inventory-detail.mjs';
import { validateStorageContext } from './port.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class PostgresCommandError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PostgresCommandError';
    this.code = code;
  }
}

const inventoryDetailProjection = `
  select row_to_json(m) as material,
                coalesce((
                  select jsonb_agg(s order by s.sort_order, s.name, s.id)
                    from okklab_shared.inventory_statuses s
                   where s.team_id = m.team_id and s.material_id = m.id
                ), '[]'::jsonb) as statuses,
                coalesce((
                  select jsonb_agg(u)
                    from okklab_shared.inventory_units u
                   where u.team_id = m.team_id and u.material_id = m.id
                ), '[]'::jsonb) as units,
                coalesce((
                  select jsonb_agg(to_jsonb(b) || jsonb_build_object('owner_name', a.name))
                    from okklab_shared.inventory_units u
                    join okklab_shared.inventory_unit_balances b
                      on b.team_id = u.team_id and b.inventory_unit_id = u.id
                    left join okklab_shared.accounts a
                      on a.team_id = b.team_id and a.id = nullif(b.owner_user_id, '')::uuid
                   where u.team_id = m.team_id and u.material_id = m.id
                ), '[]'::jsonb) as balances
`;

function requireClient(client) {
  if (!client || typeof client.query !== 'function') throw new TypeError('PostgreSQL client is required');
  return client;
}

function requireContext(context) {
  return validateStorageContext(context);
}

function uuid(value, field) {
  const text = String(value ?? '');
  if (!UUID.test(text)) throw new PostgresCommandError('INVALID_INPUT', `${field} must be a UUID`);
  return text;
}

function text(value, field, { max = 200, required = false } = {}) {
  const result = String(value ?? '').trim();
  if (required && result.length < 1) throw new PostgresCommandError('INVALID_INPUT', `${field} is required`);
  if (result.length > max || /[\u0000-\u001f\u007f]/u.test(result)) {
    throw new PostgresCommandError('INVALID_INPUT', `${field} is invalid`);
  }
  return result;
}

function quantity(value, field) {
  const result = Number(value);
  if (!Number.isFinite(result) || result <= 0) throw new PostgresCommandError('INVALID_INPUT', `${field} must be positive`);
  return result;
}

function stockOccurrenceTime(value) {
  if (value == null || value === '') return null;
  const invalid = () => new PostgresCommandError('INVALID_INPUT', '发生时间无效，请填写有效日期和时区');
  const format = /^(?!0000)\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;
  if (typeof value !== 'string' || !format.test(value)) throw invalid();

  const calendarDay = value.slice(0, 10);
  const midnight = new Date(`${calendarDay}T00:00:00.000Z`);
  const instant = new Date(value);
  if (!Number.isFinite(midnight.valueOf()) || !Number.isFinite(instant.valueOf())
    || !midnight.toISOString().startsWith(`${calendarDay}T`)
    || instant.getUTCFullYear() < 1 || instant.getUTCFullYear() > 9999) throw invalid();
  return instant.toISOString();
}

function stateChangeQuantity(value, field) {
  const result = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  if (result <= 0 || !Number.isSafeInteger(Math.round(result * 1000))
      || Number(result.toFixed(3)) !== result) {
    throw new PostgresCommandError('INVALID_INPUT', `${field}须大于 0，最多保留三位小数`);
  }
  return result;
}

function nonNegativeNumber(value, field) {
  const result = Number(value ?? 0);
  if (!Number.isFinite(result) || result < 0) throw new PostgresCommandError('INVALID_INPUT', `${field} must be non-negative`);
  return result;
}

function accessScope(value, field) {
  const result = String(value ?? 'shared').trim().toLowerCase();
  if (!['shared', 'user'].includes(result)) throw new PostgresCommandError('INVALID_INPUT', `${field} must be shared or user`);
  return result;
}

function optionalUuid(value, field) {
  if (value == null || value === '') return null;
  return uuid(value, field);
}

function statusInput(input = {}) {
  return {
    materialId: uuid(input.materialId, 'materialId'),
    code: text(input.code, 'code', { max: 80, required: true }),
    name: text(input.name, 'name', { max: 120, required: true }),
    usable: Boolean(input.usable),
    terminal: Boolean(input.terminal),
    sortOrder: Number.isInteger(Number(input.sortOrder)) ? Number(input.sortOrder) : 0,
  };
}

function inventoryUnitInput(input = {}) {
  const unitType = String(input.unitType ?? 'container').trim().toLowerCase();
  if (!['aggregate', 'lot', 'container', 'position'].includes(unitType)) {
    throw new PostgresCommandError('INVALID_INPUT', 'unitType is invalid');
  }
  const expiryDate = input.expiryDate == null || input.expiryDate === '' ? null : text(input.expiryDate, 'expiryDate', { max: 10 });
  if (expiryDate && !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) {
    throw new PostgresCommandError('INVALID_INPUT', 'expiryDate must use YYYY-MM-DD');
  }
  return {
    materialId: uuid(input.materialId, 'materialId'),
    unitType,
    label: text(input.label, 'label', { max: 200 }),
    positionCode: text(input.positionCode, 'positionCode', { max: 120 }),
    capacity: nonNegativeNumber(input.capacity, 'capacity'),
    expiryDate,
    note: text(input.note, 'note', { max: 2_000 }),
  };
}

function materialInput(input = {}) {
  const trackingMode = String(input.trackingMode ?? 'quantity').trim().toLowerCase();
  if (!['quantity', 'stateful', 'tracked'].includes(trackingMode)) {
    throw new PostgresCommandError('INVALID_INPUT', 'trackingMode is invalid');
  }
  const expiryWarningDays = Number(input.expiryWarningDays ?? 30);
  if (!Number.isInteger(expiryWarningDays) || expiryWarningDays < 0 || expiryWarningDays > 3650) {
    throw new PostgresCommandError('INVALID_INPUT', 'expiryWarningDays must be an integer between 0 and 3650');
  }
  return {
    name: text(input.name, 'name', { max: 200, required: true }),
    category: text(input.category, 'category', { max: 120 }),
    safetyStock: Number(input.safetyStock ?? 0),
    expiryWarningDays,
    unit: text(input.unit ?? 'unit', 'unit', { max: 40, required: true }),
    spec: text(input.spec, 'spec', { max: 200 }),
    trackingMode,
    positionCodeHelp: text(input.positionCodeHelp, 'positionCodeHelp', { max: 200 }),
    usageContextHelp: text(input.usageContextHelp, 'usageContextHelp', { max: 200 }),
  };
}

function stocktakeStatus(value, field = 'status') {
  const result = String(value ?? '').trim().toLowerCase();
  if (!['open', 'completed', 'cancelled'].includes(result)) {
    throw new PostgresCommandError('INVALID_INPUT', `${field} is invalid`);
  }
  return result;
}

const stocktakeCounts = `count(i.id) as item_count,
  count(i.counted_quantity) as counted_count,
  count(*) filter (where abs(i.counted_quantity - i.expected_quantity) > 0.000000001) as difference_count,
  count(i.adjustment_transaction_id) as adjustment_count`;

// Tracked stocktakes use the same usable balance as individual resolution.
const stocktakeUnitQuantity = `(select coalesce(sum(b.quantity), 0)
  from okklab_shared.inventory_unit_balances b
  join okklab_shared.inventory_statuses st
    on st.team_id = b.team_id and st.id = b.status_id and st.usable
  where b.team_id = u.team_id and b.inventory_unit_id = u.id)`;

async function stocktakeActorName(client, teamId, actorId) {
  const result = await client.query(
    'select name from okklab_shared.accounts where team_id = $1 and id = $2',
    [teamId, actorId],
  );
  return result.rows[0]?.name ?? 'OKK 账号用户';
}

function stocktakeItemInput(input = {}) {
  const scopeType = String(input.scopeType ?? 'material').trim().toLowerCase();
  const trackingMode = String(input.trackingMode ?? 'quantity').trim().toLowerCase();
  if (!['material', 'inventory_unit'].includes(scopeType)) {
    throw new PostgresCommandError('INVALID_INPUT', 'scopeType is invalid');
  }
  if (!['quantity', 'stateful', 'tracked'].includes(trackingMode)) {
    throw new PostgresCommandError('INVALID_INPUT', 'trackingMode is invalid');
  }
  const expectedQuantity = nonNegativeNumber(input.expectedQuantity, 'expectedQuantity');
  const inventoryUnitId = optionalUuid(input.inventoryUnitId, 'inventoryUnitId');
  if (scopeType === 'inventory_unit' && !inventoryUnitId) {
    throw new PostgresCommandError('INVALID_INPUT', 'inventoryUnitId is required for an inventory-unit stocktake item');
  }
  return {
    id: optionalUuid(input.id, 'itemId') ?? randomUUID(),
    scopeType,
    materialId: uuid(input.materialId, 'materialId'),
    materialName: text(input.materialName, 'materialName', { max: 200, required: true }),
    materialUnit: text(input.materialUnit, 'materialUnit', { max: 40, required: true }),
    trackingMode,
    inventoryUnitId,
    inventoryUnitLabel: text(input.inventoryUnitLabel, 'inventoryUnitLabel', { max: 200 }),
    expectedQuantity,
  };
}

function mapRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    teamId: row.team_id,
    name: row.name,
    category: row.category,
    quantity: Number(row.quantity),
    safetyStock: Number(row.safety_stock),
    expiryWarningDays: Number(row.expiry_warning_days),
    unit: row.unit,
    spec: row.spec,
    trackingMode: row.tracking_mode,
    positionCodeHelp: row.position_code_help,
    usageContextHelp: row.usage_context_help,
    active: row.active,
    updatedAt: row.updated_at,
  };
}

const settingsColumns = `team_id, app_name, lab_name, brand_icon_path, brand_icon_version,
  show_out_of_stock_alerts, show_low_stock_alerts, show_expiry_alerts, updated_at`;

function parseAlertPreferences(input) {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PostgresCommandError('INVALID_INPUT', '首页预警设置格式不正确');
  }
  for (const field of ['showOutOfStock', 'showLowStock', 'showExpiry']) {
    if (input[field] !== undefined && typeof input[field] !== 'boolean') {
      throw new PostgresCommandError('INVALID_INPUT', '首页预警设置必须使用开关值');
    }
  }
  return input;
}

function mapSettingsRow(row) {
  if (!row) return null;
  const { brand_icon_version: version, ...settings } = row;
  return { ...settings, brand_icon_path: version ? brandIconUrl(version) : settings.brand_icon_path };
}

async function settingsBrandChange(client, teamId, input) {
  if (!Object.hasOwn(input, 'brandIcon')) {
    if (!Object.hasOwn(input, 'brandIconPath')) return null;
    return { path: text(input.brandIconPath, 'brandIconPath', { max: 500 }) || null };
  }
  const requested = String(input.brandIcon ?? '').trim();
  if (isBrandIconUrl(requested)) return null;
  if (requested && !requested.toLowerCase().startsWith('data:')) {
    const result = await client.query(
      'select brand_icon_path from okklab_shared.settings where team_id = $1',
      [teamId],
    );
    if (result.rows[0]?.brand_icon_path === requested) return null;
  }
  const data = normalizeBrandIcon(requested) || null;
  return { data, version: brandIconResource(data)?.version ?? null };
}

function existingRequest(result) {
  const row = result.rows[0];
  return row ? { applied: false, transactionId: row.object_id, auditId: row.id } : null;
}

/**
 * Build the first command slice for the shared PostgreSQL worker.
 *
 * The caller must execute the returned commands inside `withRead` or
 * `withWrite`. Commands never start or commit a transaction themselves.
 */
export function createPostgresCommands(client, context) {
  requireClient(client);
  const resolved = requireContext(context);
  const teamId = uuid(resolved.tenantId, 'tenantId');

  const commands = {
    async readSettings() {
      const result = await client.query(
        `select ${settingsColumns}
           from okklab_shared.settings
          where team_id = $1`,
        [teamId],
      );
      return mapSettingsRow(result.rows[0]);
    },

    async readBrandIcon(version) {
      const result = await client.query(
        `select brand_icon_data from okklab_shared.settings
          where team_id = $1 and brand_icon_version = $2`,
        [teamId, version],
      );
      const icon = brandIconResource(result.rows[0]?.brand_icon_data);
      return icon?.version === version ? icon : null;
    },

    async upsertSettings(input = {}) {
      const appName = input.appName === undefined ? null : text(input.appName, 'appName', { max: 120, required: true });
      const labName = input.labName === undefined ? null : text(input.labName, 'labName', { max: 200 });
      const { showOutOfStock, showLowStock, showExpiry } = parseAlertPreferences(input.alertPreferences);
      const change = await settingsBrandChange(client, teamId, input);
      const result = await client.query(
        `insert into okklab_shared.settings
           (team_id, app_name, lab_name, brand_icon_path, brand_icon_data, brand_icon_version,
            show_out_of_stock_alerts, show_low_stock_alerts, show_expiry_alerts, updated_at)
         values ($1, coalesce($2::text, 'OpenLabStock'), coalesce($3::text, ''), $4, $5, $6,
                 coalesce($8::boolean, true), coalesce($9::boolean, true), coalesce($10::boolean, true), now())
         on conflict (team_id) do update set
           app_name = coalesce($2::text, settings.app_name),
           lab_name = coalesce($3::text, settings.lab_name),
           brand_icon_path = case when $7 then excluded.brand_icon_path else settings.brand_icon_path end,
           brand_icon_data = case when $7 then excluded.brand_icon_data else settings.brand_icon_data end,
           brand_icon_version = case when $7 then excluded.brand_icon_version else settings.brand_icon_version end,
           show_out_of_stock_alerts = coalesce($8::boolean, settings.show_out_of_stock_alerts),
           show_low_stock_alerts = coalesce($9::boolean, settings.show_low_stock_alerts),
           show_expiry_alerts = coalesce($10::boolean, settings.show_expiry_alerts),
           updated_at = now()
         returning ${settingsColumns}`,
        [teamId, appName, labName, change?.path ?? null, change?.data ?? null, change?.version ?? null, change !== null,
          showOutOfStock ?? null, showLowStock ?? null, showExpiry ?? null],
      );
      return mapSettingsRow(result.rows[0]);
    },

    async findMaterialByName(nameValue) {
      const name = text(nameValue, 'name', { max: 200, required: true });
      const result = await client.query(
        `select id, team_id, name, category, quantity, safety_stock, expiry_warning_days,
                unit, spec, tracking_mode, position_code_help, usage_context_help, active, updated_at
           from okklab_shared.materials
          where team_id = $1 and lower(btrim(name)) = lower(btrim($2))
          order by active desc, updated_at desc, id
          limit 1`,
        [teamId, name],
      );
      return mapRow(result.rows[0]);
    },

    async listMaterials({ includeInactive = false } = {}) {
      const result = await client.query(
        `select id, team_id, name, category, quantity, safety_stock, expiry_warning_days,
                unit, spec, tracking_mode, position_code_help, usage_context_help, active, updated_at
           from okklab_shared.materials
          where team_id = $1
            and ($2::boolean or active)
          order by lower(name), id`,
        [teamId, Boolean(includeInactive)],
      );
      return result.rows.map(mapRow);
    },

    async listInventoryStatuses(materialId, { includeInactive = false } = {}) {
      const id = uuid(materialId, 'materialId');
      const result = await client.query(
        `select id, team_id, material_id, code, name, usable, terminal, active, sort_order
           from okklab_shared.inventory_statuses
          where team_id = $1 and material_id = $2
            and ($3::boolean or active)
          order by sort_order, name, id`,
        [teamId, id, Boolean(includeInactive)],
      );
      return result.rows;
    },

    async createInventoryStatus(input = {}) {
      const values = statusInput(input);
      const materialResult = await client.query(
        `select id, active from okklab_shared.materials where team_id = $1 and id = $2`,
        [teamId, values.materialId],
      );
      if (!materialResult.rows[0]) throw new PostgresCommandError('NOT_FOUND', 'material was not found in this team');
      if (!materialResult.rows[0].active) throw new PostgresCommandError('CONFLICT', 'archived material cannot receive an inventory status');
      const result = await client.query(
        `insert into okklab_shared.inventory_statuses
           (team_id, material_id, code, name, usable, terminal, sort_order)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning id, team_id, material_id, code, name, usable, terminal, active, sort_order`,
        [teamId, values.materialId, values.code, values.name, values.usable, values.terminal, values.sortOrder],
      );
      return result.rows[0];
    },

    async updateInventoryStatus(statusIdValue, input = {}) {
      const statusId = uuid(statusIdValue, 'statusId');
      const name = text(input.name, 'name', { max: 120, required: true });
      const usable = Boolean(input.terminal) ? false : input.usable !== false;
      const terminal = Boolean(input.terminal);
      const active = input.active === undefined ? true : Boolean(input.active);
      const sortOrder = Number.isInteger(Number(input.sortOrder)) ? Number(input.sortOrder) : 0;
      const result = await client.query(
        `update okklab_shared.inventory_statuses
            set name = $3, usable = $4, terminal = $5, active = $6, sort_order = $7
          where team_id = $1 and id = $2
         returning id, team_id, material_id, code, name, usable, terminal, active, sort_order`,
        [teamId, statusId, name, usable, terminal, active, sortOrder],
      );
      if (!result.rows[0]) throw new PostgresCommandError('NOT_FOUND', 'inventory status was not found in this team');
      return result.rows[0];
    },

    async listInventoryUnits({ materialId = null, includeInactive = false } = {}) {
      const material = materialId == null ? null : uuid(materialId, 'materialId');
      const result = await client.query(
        `select id, team_id, material_id, unit_type, label, position_code, capacity,
                expiry_date, note, active, created_at, updated_at
           from okklab_shared.inventory_units
          where team_id = $1
            and ($2::uuid is null or material_id = $2)
            and ($3::boolean or active)
          order by label, position_code, id`,
        [teamId, material, Boolean(includeInactive)],
      );
      return result.rows;
    },

    async listInventoryExportDetails({ includeInactive = false } = {}) {
      const result = await client.query(
        `${inventoryDetailProjection}
           from okklab_shared.materials m
          where m.team_id = $1 and ($2::boolean or m.active) and m.tracking_mode <> 'quantity'`,
        [teamId, includeInactive],
      );
      return result.rows.map((detail) => ({ ...detail, material: mapRow(detail.material) }));
    },

    async readInventoryDetail({ materialId, unitId }) {
      const material = optionalUuid(materialId, 'materialId');
      const unit = optionalUuid(unitId, 'unitId');
      const result = await client.query(
        `with selected_unit as (
           select material_id from okklab_shared.inventory_units where team_id = $1 and id = $3::uuid
         )
         ${inventoryDetailProjection}
           from okklab_shared.materials m
          where m.team_id = $1
            and m.id = coalesce($2::uuid, (select material_id from selected_unit))
            and ($3::uuid is null or m.id = (select material_id from selected_unit))`,
        [teamId, material, unit],
      );
      const detail = result.rows[0];
      if (!detail) throw new PostgresCommandError('NOT_FOUND', unit ? '库存单元不存在，可能已被删除或不属于当前系统' : '耗材不存在');
      return { ...detail, material: mapRow(detail.material) };
    },

    async createInventoryUnit(input = {}) {
      const values = inventoryUnitInput(input);
      const materialResult = await client.query(
        `select id, active from okklab_shared.materials where team_id = $1 and id = $2`,
        [teamId, values.materialId],
      );
      if (!materialResult.rows[0]) throw new PostgresCommandError('NOT_FOUND', 'material was not found in this team');
      if (!materialResult.rows[0].active) throw new PostgresCommandError('CONFLICT', 'archived material cannot receive an inventory unit');
      const result = await client.query(
        `insert into okklab_shared.inventory_units
           (team_id, material_id, unit_type, label, position_code, capacity, expiry_date, note, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, now())
         returning id, team_id, material_id, unit_type, label, position_code, capacity,
                   expiry_date, note, active, created_at, updated_at`,
        [teamId, values.materialId, values.unitType, values.label, values.positionCode,
          values.capacity, values.expiryDate, values.note],
      );
      return result.rows[0];
    },

    async setInventoryUnitStatus(unitIdValue, active) {
      const unitId = uuid(unitIdValue, 'inventoryUnitId');
      const result = await client.query(
        `update okklab_shared.inventory_units
            set active = $3, updated_at = now()
          where team_id = $1 and id = $2
         returning id, team_id, material_id, unit_type, label, position_code, capacity,
                   expiry_date, note, active, created_at, updated_at`,
        [teamId, unitId, Boolean(active)],
      );
      if (!result.rows[0]) throw new PostgresCommandError('NOT_FOUND', 'inventory unit was not found in this team');
      return result.rows[0];
    },

    async transitionInventoryUnit(input = {}) {
      const stateChange = input.operation === 'state_change';
      if (input.operation !== undefined && !stateChange) {
        throw new PostgresCommandError('INVALID_INPUT', '此处仅支持更改库存状态');
      }
      const unitId = uuid(input.inventoryUnitId, 'inventoryUnitId');
      const quantityValue = stateChange ? stateChangeQuantity(input.quantity, '变更数量') : quantity(input.quantity, 'quantity');
      const expectedQuantity = stateChange ? stateChangeQuantity(input.expectedQuantity, '原库存数量') : null;
      const eventType = stateChange ? 'state_change' : String(input.eventType ?? 'state_change').trim().toLowerCase();
      if (!['use', 'use_correction', 'state_change', 'access_change', 'transfer', 'dispose', 'adjustment'].includes(eventType)) {
        throw new PostgresCommandError('INVALID_INPUT', 'eventType is invalid');
      }
      const fromStatusId = uuid(input.fromStatusId, 'fromStatusId').toLowerCase();
      const toStatusId = uuid(input.toStatusId, 'toStatusId').toLowerCase();
      const fromScope = accessScope(input.fromAccessScope, 'fromAccessScope');
      const toScope = stateChange ? fromScope : accessScope(input.toAccessScope, 'toAccessScope');
      const fromOwnerUserId = fromScope === 'user' ? uuid(input.fromOwnerUserId, 'fromOwnerUserId') : '';
      let toOwnerUserId = fromOwnerUserId;
      if (!stateChange) toOwnerUserId = toScope === 'user' ? uuid(input.toOwnerUserId, 'toOwnerUserId') : '';
      const fromPosition = text(input.fromPositionCode, 'fromPositionCode', { max: 120 });
      const toPosition = stateChange ? fromPosition : text(input.toPositionCode, 'toPositionCode', { max: 120 });
      if (fromStatusId === toStatusId && fromScope === toScope
        && fromOwnerUserId === toOwnerUserId && fromPosition === toPosition) {
        throw new PostgresCommandError('INVALID_INPUT', stateChange ? '请选择不同的库存状态' : 'source and destination balance must differ');
      }
      const actorId = uuid(resolved.actorUserId, 'actorUserId');
      const note = text(input.note, 'note', { max: 2_000 });
      const counterparty = stateChange ? '' : text(input.counterparty, 'counterparty', { max: 200 });
      let requestHash;
      if (stateChange) {
        const { rows: [permission] } = await client.query(
          `select okklab_shared.current_team_role($1, array['owner', 'admin', 'inventory']::text[]) as allowed`,
          [teamId],
        );
        if (!permission?.allowed) throw new PostgresCommandError('FORBIDDEN', '你没有更改库存状态的权限');

        requestHash = createHash('sha256').update(JSON.stringify([
          unitId.toLowerCase(), fromStatusId, toStatusId, fromScope, fromOwnerUserId,
          fromPosition, quantityValue, expectedQuantity, note,
        ])).digest('hex');
        // Audit rows are append-only. Serialize retries before reading their result.
        await client.query(
          `select pg_advisory_xact_lock(hashtextextended('okklab.unit-state:' || $1::uuid::text || ':' || $2::uuid::text, 0))`,
          [teamId, resolved.requestId],
        );
      }
      const priorRequest = await client.query(
        stateChange
          ? `select id, object_id, actor_user_id, action, detail
               from okklab_shared.audit_logs where team_id = $1 and request_id = $2`
          : `select id, object_id
               from okklab_shared.audit_logs where team_id = $1 and request_id = $2 for update`,
        [teamId, resolved.requestId],
      );
      const prior = existingRequest(priorRequest);
      if (prior) {
        if (!stateChange) return prior;
        const row = priorRequest.rows[0];
        if (row.actor_user_id !== actorId.toLowerCase() || row.action !== 'inventory.unit_transition'
            || row.detail?.stateChangeRequestHash !== requestHash) {
          throw new PostgresCommandError('CONFLICT', '该操作编号已用于其他请求，请刷新后重试');
        }
        return { applied: false, eventId: prior.transactionId, auditId: prior.auditId };
      }

      let material;
      if (stateChange) {
        // Stocktake completion locks the material before the unit.
        const { rows } = await client.query(
          `select m.id, m.active, m.tracking_mode
             from okklab_shared.materials m
             join okklab_shared.inventory_units u on u.team_id = m.team_id and u.material_id = m.id
            where m.team_id = $1 and u.id = $2 for share of m`,
          [teamId, unitId],
        );
        material = rows[0];
        if (!material) throw new PostgresCommandError('NOT_FOUND', '库存单元不存在');
        if (!material.active || material.tracking_mode === 'quantity') {
          throw new PostgresCommandError('CONFLICT', '当前耗材不可更改库存状态');
        }
      }
      const unitResult = await client.query(
        `select id, material_id, label, active, unit_type
           from okklab_shared.inventory_units
          where team_id = $1 and id = $2
          for update`,
        [teamId, unitId],
      );
      const unit = unitResult.rows[0];
      if (!unit) throw new PostgresCommandError('NOT_FOUND', stateChange ? '库存单元不存在' : 'inventory unit was not found in this team');
      if (!unit.active) throw new PostgresCommandError('CONFLICT', stateChange ? '库存单元已归档' : 'inactive inventory unit cannot be changed');

      let fromStatusName = '';
      let toStatusName = '';
      if (stateChange) {
        if (unit.material_id !== material.id) throw new PostgresCommandError('CONFLICT', '库存单元已变化，请刷新后重试');
        const { rows: statuses } = await client.query(
          `select id, name
             from okklab_shared.inventory_statuses
            where team_id = $1 and material_id = $2 and id = any($3::uuid[])
              and active and not terminal
            order by id for share`,
          [teamId, material.id, [fromStatusId, toStatusId]],
        );
        if (statuses.length !== 2) throw new PostgresCommandError('CONFLICT', '库存状态不可用，请刷新后重试');
        fromStatusName = statuses.find((status) => status.id === fromStatusId).name;
        toStatusName = statuses.find((status) => status.id === toStatusId).name;
      }
      const balanceResult = await client.query(
        `select quantity
           from okklab_shared.inventory_unit_balances
          where team_id = $1 and inventory_unit_id = $2 and status_id = $3
            and access_scope = $4 and owner_user_id = $5
            and position_code = $6
          for update`,
        [teamId, unitId, fromStatusId, fromScope, fromOwnerUserId, fromPosition],
      );
      const balance = balanceResult.rows[0];
      const sourceQuantity = Number(balance?.quantity);
      if (stateChange && sourceQuantity !== expectedQuantity) {
        throw new PostgresCommandError('CONFLICT', '原库存数量已变化，请刷新后重试');
      }
      if (!balance || sourceQuantity < quantityValue) {
        throw new PostgresCommandError('CONFLICT', stateChange ? '变更数量超过当前库存' : 'insufficient inventory unit balance');
      }
      if (stateChange && (fromPosition || unit.unit_type === 'position') && quantityValue !== sourceQuantity) {
        throw new PostgresCommandError('CONFLICT', '有格位的库存须整格更改状态');
      }
      const remaining = sourceQuantity - quantityValue;
      if (remaining > 0) {
        await client.query(
          `update okklab_shared.inventory_unit_balances
              set quantity = $7
            where team_id = $1 and inventory_unit_id = $2 and status_id = $3
              and access_scope = $4 and owner_user_id = $5
              and position_code = $6`,
          [teamId, unitId, fromStatusId, fromScope, fromOwnerUserId, fromPosition, remaining],
        );
      } else {
        await client.query(
          `delete from okklab_shared.inventory_unit_balances
            where team_id = $1 and inventory_unit_id = $2 and status_id = $3
              and access_scope = $4 and owner_user_id = $5
              and position_code = $6`,
          [teamId, unitId, fromStatusId, fromScope, fromOwnerUserId, fromPosition],
        );
      }
      await client.query(
        `insert into okklab_shared.inventory_unit_balances
           (team_id, inventory_unit_id, status_id, access_scope, owner_user_id, position_code, quantity)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (team_id, inventory_unit_id, status_id, access_scope, owner_user_id, position_code)
         do update set quantity = okklab_shared.inventory_unit_balances.quantity + excluded.quantity`,
        [teamId, unitId, toStatusId, toScope, toOwnerUserId, toPosition, quantityValue],
      );
      const eventId = randomUUID();
      await client.query(
        `insert into okklab_shared.inventory_events
           (id, team_id, material_id, material_name, inventory_unit_id, inventory_unit_label, quantity,
            event_type, from_status_id, to_status_id, from_access_scope, from_owner_user_id,
            from_position_code, to_access_scope, to_owner_user_id, to_position_code, actor_user_id,
            counterparty, note, occurred_at, from_status_name, to_status_name)
           select $1, $2, m.id, m.name, u.id, u.label, $3, $4, $5, $6, $7,
                  nullif($8, '')::uuid, $9, $10, nullif($11, '')::uuid, $12,
                  $13, $14, $15, now(), $17::text, $18::text
           from okklab_shared.inventory_units u
           join okklab_shared.materials m on m.team_id = u.team_id and m.id = u.material_id
          where u.team_id = $2 and u.id = $16`,
        [eventId, teamId, quantityValue, eventType, fromStatusId, toStatusId, fromScope, fromOwnerUserId,
          fromPosition, toScope, toOwnerUserId, toPosition, actorId,
          counterparty, note, unitId, fromStatusName, toStatusName],
      );
      const audit = await client.query(
        `insert into okklab_shared.audit_logs
           (team_id, actor_user_id, request_id, action, object_type, object_id, detail)
         values ($1, $2, $3, 'inventory.unit_transition', 'inventory_event', $4, $5::jsonb)
         returning id`,
        [teamId, actorId, resolved.requestId, eventId,
          JSON.stringify({ inventoryUnitId: unitId, quantity: quantityValue, eventType, stateChangeRequestHash: requestHash })],
      );
      return { applied: true, eventId, auditId: audit.rows[0]?.id ?? null };
    },

    async createStocktake(input = {}) {
      const title = text(input.title, 'title', { max: 200, required: true });
      let candidates = input.items;
      if (candidates === undefined) {
        const category = text(input.category, 'category', { max: 200 });
        const materialId = optionalUuid(input.materialId, 'materialId');
        if (category && materialId) {
          throw new PostgresCommandError('INVALID_INPUT', '盘点范围只能选择一个分类或一种耗材');
        }
        const snapshot = await client.query(
          `select m.id as material_id, m.name, m.unit, m.tracking_mode, m.quantity,
                  u.id as unit_id, u.unit_type, u.label, u.position_code,
                  case when u.id is not null then ${stocktakeUnitQuantity} end as unit_quantity
             from okklab_shared.materials m
             left join okklab_shared.inventory_units u
               on u.team_id = m.team_id and u.material_id = m.id and u.active and m.tracking_mode <> 'quantity'
            where m.team_id = $1 and m.active
              and ($2::uuid is null or m.id = $2)
              and ($3::text = '' or m.category = $3)
              and (m.tracking_mode = 'quantity' or u.id is not null)
            order by m.id, u.id
            limit 10001`,
          [teamId, materialId, category],
        );
        candidates = snapshot.rows.map((row) => ({
          scopeType: row.unit_id ? 'inventory_unit' : 'material',
          materialId: row.material_id,
          materialName: row.name,
          materialUnit: row.unit,
          trackingMode: row.tracking_mode,
          inventoryUnitId: row.unit_id,
          inventoryUnitLabel: row.unit_id ? inventoryUnitDisplayLabel({
            unitType: row.unit_type, label: row.label, positionCode: row.position_code,
          }) : '',
          expectedQuantity: row.unit_id ? row.unit_quantity : row.quantity,
        }));
        if (!candidates.length) throw new PostgresCommandError('CONFLICT', '该范围内没有可盘点的耗材或在用库存单元');
      }
      if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 10_000) {
        throw new PostgresCommandError('INVALID_INPUT', 'items must contain between 1 and 10000 rows');
      }
      const items = candidates.map(stocktakeItemInput);
      if (new Set(items.map((item) => `${item.scopeType}:${item.inventoryUnitId ?? item.materialId}`)).size !== items.length) {
        throw new PostgresCommandError('INVALID_INPUT', '同一批次不能重复盘点同一项库存');
      }
      const stocktakeId = optionalUuid(input.id, 'stocktakeId') ?? randomUUID();
      const actorId = uuid(resolved.actorUserId, 'actorUserId');
      const actorName = await stocktakeActorName(client, teamId, actorId);
      const header = await client.query(
        `insert into okklab_shared.stocktakes
           (id, team_id, title, status, created_by_user_id, created_by_name)
         values ($1, $2, $3, 'open', $4, $5)
         returning id, team_id, title, status, created_by_user_id, created_by_name, created_at`,
        [stocktakeId, teamId, title, actorId, actorName],
      );
      for (const item of items) {
        await client.query(
          `insert into okklab_shared.stocktake_items
             (id, team_id, stocktake_id, scope_type, material_id, material_name, material_unit,
              tracking_mode, inventory_unit_id, inventory_unit_label, expected_quantity)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [item.id, teamId, stocktakeId, item.scopeType, item.materialId, item.materialName,
            item.materialUnit, item.trackingMode, item.inventoryUnitId, item.inventoryUnitLabel, item.expectedQuantity],
        );
      }
      return { ...header.rows[0], items };
    },

    async listStocktakes({ limit = 100, status = null } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
      const statusValue = status == null || status === '' ? null : stocktakeStatus(status);
      const result = await client.query(
        `select s.*, ${stocktakeCounts}
           from okklab_shared.stocktakes s
           left join okklab_shared.stocktake_items i on i.team_id = s.team_id and i.stocktake_id = s.id
          where s.team_id = $1 and ($2::text is null or s.status = $2)
          group by s.id
          order by s.created_at desc, s.id desc
          limit $3`,
        [teamId, statusValue, safeLimit],
      );
      return result.rows;
    },

    async readStocktake(stocktakeIdValue) {
      const stocktakeId = uuid(stocktakeIdValue, 'stocktakeId');
      const header = await client.query(
        `select s.*, ${stocktakeCounts}
           from okklab_shared.stocktakes s
           left join okklab_shared.stocktake_items i on i.team_id = s.team_id and i.stocktake_id = s.id
          where s.team_id = $1 and s.id = $2
          group by s.id`,
        [teamId, stocktakeId],
      );
      if (!header.rows[0]) return null;
      const items = await client.query(
        `select i.*, case
                  when i.scope_type = 'material' then m.quantity
                  when u.id is not null then ${stocktakeUnitQuantity}
                end as current_quantity
           from okklab_shared.stocktake_items i
           join okklab_shared.materials m on m.team_id = i.team_id and m.id = i.material_id
           left join okklab_shared.inventory_units u
             on u.team_id = i.team_id and u.id = i.inventory_unit_id and u.material_id = m.id and u.active
          where i.team_id = $1 and i.stocktake_id = $2
          order by i.material_name, i.inventory_unit_label, i.id`,
        [teamId, stocktakeId],
      );
      return { ...header.rows[0], items: items.rows };
    },

    async updateStocktakeItem(input = {}) {
      const stocktakeId = uuid(input.stocktakeId, 'stocktakeId');
      const itemId = uuid(input.itemId, 'itemId');
      const countedQuantity = input.countedQuantity == null ? null : nonNegativeNumber(input.countedQuantity, 'countedQuantity');
      const reason = text(input.reason, 'reason', { max: 2_000 });
      const resolutionNote = text(input.resolutionNote, 'resolutionNote', { max: 2_000 });
      const header = await client.query(
        `select status from okklab_shared.stocktakes
          where team_id = $1 and id = $2
          for update`,
        [teamId, stocktakeId],
      );
      if (!header.rows[0]) throw new PostgresCommandError('NOT_FOUND', 'stocktake was not found in this team');
      if (header.rows[0].status !== 'open') throw new PostgresCommandError('CONFLICT', 'only an open stocktake can be edited');
      const actorId = uuid(resolved.actorUserId, 'actorUserId');
      const actorName = await stocktakeActorName(client, teamId, actorId);
      const result = await client.query(
        `update okklab_shared.stocktake_items
            set counted_quantity = $4,
                reason = $5,
                resolution_note = $6,
                counted_by_user_id = $7,
                counted_by_name = $8,
                counted_at = case when $4::numeric is null then null else now() end,
                resolved_at = null,
                adjustment_transaction_id = null
          where team_id = $1 and stocktake_id = $2 and id = $3
         returning *`,
        [teamId, stocktakeId, itemId, countedQuantity, reason, resolutionNote, actorId, actorName],
      );
      if (!result.rows[0]) throw new PostgresCommandError('NOT_FOUND', 'stocktake item was not found in this team');
      return result.rows[0];
    },

    /**
     * Mark a tracked stocktake item resolved after its inventory unit has been
     * corrected through the unit transition workflow.  The current usable
     * balance is checked here so a note cannot bypass the reconciliation gate.
     */
    async resolveStocktakeItem(input = {}) {
      const stocktakeId = uuid(input.stocktakeId, 'stocktakeId');
      const itemId = uuid(input.itemId, 'itemId');
      const resolutionNote = text(input.resolutionNote, 'resolutionNote', { max: 2_000, required: true });
      const itemResult = await client.query(
        `select i.id, i.scope_type, i.tracking_mode, i.inventory_unit_id,
                i.counted_quantity, s.status
           from okklab_shared.stocktake_items i
           join okklab_shared.stocktakes s
             on s.team_id = i.team_id and s.id = i.stocktake_id
          where i.team_id = $1 and i.stocktake_id = $2 and i.id = $3
          for update of i, s`,
        [teamId, stocktakeId, itemId],
      );
      const item = itemResult.rows[0];
      if (!item) throw new PostgresCommandError('NOT_FOUND', 'stocktake item was not found in this team');
      if (item.status !== 'open') throw new PostgresCommandError('CONFLICT', 'only an open stocktake item can be resolved');
      if (item.scope_type !== 'inventory_unit' && item.tracking_mode !== 'tracked') {
        throw new PostgresCommandError('INVALID_INPUT', 'only tracked inventory-unit items require individual resolution');
      }
      if (!item.inventory_unit_id || item.counted_quantity == null) {
        throw new PostgresCommandError('CONFLICT', 'count the inventory unit before resolving it');
      }
      const balance = await client.query(
        `select ${stocktakeUnitQuantity} as current_quantity
           from okklab_shared.inventory_units u
          where u.team_id = $1 and u.id = $2 and u.active`,
        [teamId, item.inventory_unit_id],
      );
      if (!balance.rows[0]) throw new PostgresCommandError('CONFLICT', 'inventory unit is no longer active');
      const currentQuantity = Number(balance.rows[0].current_quantity);
      if (Math.abs(currentQuantity - Number(item.counted_quantity)) > 1e-9) {
        throw new PostgresCommandError('CONFLICT', `inventory unit is ${currentQuantity} while the count is ${item.counted_quantity}`);
      }
      const result = await client.query(
        `update okklab_shared.stocktake_items
            set resolution_note = $4, resolved_at = now()
          where team_id = $1 and stocktake_id = $2 and id = $3
         returning *`,
        [teamId, stocktakeId, itemId, resolutionNote],
      );
      return result.rows[0];
    },

    async completeStocktake(stocktakeIdValue) {
      const stocktakeId = uuid(stocktakeIdValue, 'stocktakeId');
      const actorId = uuid(resolved.actorUserId, 'actorUserId');
      const header = await client.query(
        `select id, team_id, title, status
           from okklab_shared.stocktakes
          where team_id = $1 and id = $2
          for update`,
        [teamId, stocktakeId],
      );
      if (!header.rows[0]) throw new PostgresCommandError('NOT_FOUND', 'stocktake was not found in this team');
      const priorAudit = await client.query(
        `select id, object_id, actor_user_id, action, detail, occurred_at
           from okklab_shared.audit_logs
          where team_id = $1 and request_id = $2`,
        [teamId, resolved.requestId],
      );
      if (priorAudit.rows[0]) {
        const prior = priorAudit.rows[0];
        if (prior.action !== 'stocktake.complete' || prior.object_id !== stocktakeId || prior.actor_user_id !== actorId) {
          throw new PostgresCommandError('CONFLICT', 'requestId is already used');
        }
        return {
          applied: false,
          stocktakeId,
          adjustmentTransactionIds: prior.detail?.adjustmentTransactionIds ?? [],
          auditId: prior.id ?? null,
          occurredAt: prior.occurred_at ?? null,
        };
      }
      if (header.rows[0].status !== 'open') throw new PostgresCommandError('CONFLICT', 'only an open stocktake can be completed');

      // Lock every item and its material in a deterministic order.  This keeps
      // concurrent quantity transactions from changing the snapshot between
      // the count check and the adjustment.
      const itemResult = await client.query(
        `select i.id, i.scope_type, i.material_id, i.material_name, i.material_unit,
                i.tracking_mode, i.inventory_unit_id, i.inventory_unit_label,
                i.expected_quantity, i.counted_quantity, i.reason, i.resolution_note,
                i.adjustment_transaction_id, i.resolved_at,
                m.name as current_material_name, m.unit as current_material_unit,
                m.quantity as current_quantity, m.active as material_active,
                m.tracking_mode as material_tracking_mode
           from okklab_shared.stocktake_items i
           join okklab_shared.materials m
             on m.team_id = i.team_id and m.id = i.material_id
          where i.team_id = $1 and i.stocktake_id = $2
          order by i.material_id, i.id
          for update of i, m`,
        [teamId, stocktakeId],
      );
      if (!itemResult.rows.length) throw new PostgresCommandError('CONFLICT', 'stocktake has no items');
      const items = itemResult.rows;
      const uncounted = items.find((item) => item.counted_quantity == null);
      if (uncounted) throw new PostgresCommandError('CONFLICT', `all stocktake items must be counted before completion: ${uncounted.material_name}`);

      const adjustmentTransactionIds = [];
      const quantityMaterialIds = new Set();
      const epsilon = 1e-9;
      for (const item of items) {
        const counted = Number(item.counted_quantity);
        const expected = Number(item.expected_quantity);
        const current = Number(item.current_quantity);
        const hasDifference = Math.abs(counted - expected) > epsilon;
        if (hasDifference && !String(item.reason ?? '').trim()) {
          throw new PostgresCommandError('CONFLICT', `stocktake difference requires a reason: ${item.material_name}`);
        }
        if (!item.material_active) throw new PostgresCommandError('CONFLICT', `archived material cannot complete stocktake: ${item.material_name}`);

        // Inventory-unit and tracked records must be corrected through the
        // unit workflow first.  A stocktake must never silently rewrite their
        // aggregate quantity.
        if (item.scope_type === 'inventory_unit') {
          const unit = await client.query(
            `select id from okklab_shared.inventory_units
              where team_id = $1 and material_id = $2 and id = $3 and active for update`,
            [teamId, item.material_id, item.inventory_unit_id],
          );
          if (!unit.rows[0]) {
            throw new PostgresCommandError('CONFLICT', `inventory-unit item requires individual correction before completion: ${item.material_name}`);
          }
          const balance = await client.query(
            `select ${stocktakeUnitQuantity} as current_quantity
               from okklab_shared.inventory_units u where u.team_id = $1 and u.id = $2`,
            [teamId, item.inventory_unit_id],
          );
          if (Math.abs(Number(balance.rows[0].current_quantity) - counted) > epsilon
              || (hasDifference && !String(item.resolution_note ?? '').trim())) {
            throw new PostgresCommandError('CONFLICT', `inventory-unit item requires individual correction before completion: ${item.material_name}`);
          }
          if (hasDifference && !item.resolved_at) {
            await client.query('update okklab_shared.stocktake_items set resolved_at = now() where team_id = $1 and stocktake_id = $2 and id = $3',
              [teamId, stocktakeId, item.id]);
          }
          continue;
        }
        if (item.material_tracking_mode !== 'quantity' || item.scope_type !== 'material') {
          throw new PostgresCommandError('CONFLICT', `material cannot be automatically adjusted by stocktake: ${item.material_name}`);
        }
        if (quantityMaterialIds.has(item.material_id)) {
          throw new PostgresCommandError('CONFLICT', 'this stocktake contains a duplicate quantity item');
        }
        quantityMaterialIds.add(item.material_id);
        if (!Number.isFinite(current) || Math.abs(current - expected) > epsilon) {
          throw new PostgresCommandError('CONFLICT', `stocktake snapshot changed during counting: ${item.material_name}`);
        }
        const difference = counted - current;
        if (Math.abs(difference) <= epsilon) continue;
        const transactionId = randomUUID();
        const type = difference > 0 ? 'in' : 'out';
        const amount = Math.abs(difference);
        const note = `stocktake ${header.rows[0].title}: ${String(item.reason ?? '').trim()}${String(item.resolution_note ?? '').trim() ? `; ${String(item.resolution_note).trim()}` : ''}`;
        await client.query(
          `update okklab_shared.materials
              set quantity = $3, updated_at = now()
            where team_id = $1 and id = $2`,
          [teamId, item.material_id, counted],
        );
        await client.query(
          `insert into okklab_shared.transactions
             (id, team_id, type, material_id, material_name, quantity, unit,
              actor_user_id, counterparty, note, source_type, occurred_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 'stocktake', $9,
                   'inventory_adjustment', now())`,
          [transactionId, teamId, type, item.material_id,
            item.current_material_name ?? item.material_name,
            amount, item.current_material_unit ?? item.material_unit, actorId, note],
        );
        await client.query(
          `update okklab_shared.stocktake_items
              set adjustment_transaction_id = $4, resolved_at = now()
            where team_id = $1 and stocktake_id = $2 and id = $3`,
          [teamId, stocktakeId, item.id, transactionId],
        );
        adjustmentTransactionIds.push(transactionId);
      }

      const actorName = await stocktakeActorName(client, teamId, actorId);
      const completed = await client.query(
        `update okklab_shared.stocktakes
            set status = 'completed', completed_by_user_id = $3,
                completed_by_name = $4, completed_at = now()
          where team_id = $1 and id = $2 and status = 'open'
         returning *`,
        [teamId, stocktakeId, actorId, actorName],
      );
      if (!completed.rows[0]) throw new PostgresCommandError('CONFLICT', 'stocktake changed before completion');
      const audit = await client.query(
        `insert into okklab_shared.audit_logs
           (team_id, actor_user_id, request_id, action, object_type, object_id, detail)
         values ($1, $2, $3, 'stocktake.complete', 'stocktake', $4, $5::jsonb)
         returning id, occurred_at`,
        [teamId, actorId, resolved.requestId, stocktakeId,
          JSON.stringify({ adjustmentTransactionIds, itemCount: items.length })],
      );
      return {
        applied: true,
        stocktake: completed.rows[0],
        stocktakeId,
        adjustmentTransactionIds,
        auditId: audit.rows[0]?.id ?? null,
      };
    },

    async cancelStocktake(stocktakeIdValue, reason = '') {
      const stocktakeId = uuid(stocktakeIdValue, 'stocktakeId');
      const cancellationReason = text(reason, 'cancellationReason', { max: 2_000, required: true });
      const actorId = uuid(resolved.actorUserId, 'actorUserId');
      const actorName = await stocktakeActorName(client, teamId, actorId);
      const result = await client.query(
        `update okklab_shared.stocktakes
            set status = 'cancelled', cancelled_by_user_id = $3, cancelled_by_name = $4,
                cancelled_at = now(), cancellation_reason = $5
          where team_id = $1 and id = $2 and status = 'open'
         returning *`,
        [teamId, stocktakeId, actorId, actorName, cancellationReason],
      );
      if (!result.rows[0]) throw new PostgresCommandError('CONFLICT', 'stocktake was not found or is already closed');
      await client.query(
        `insert into okklab_shared.audit_logs
           (team_id, actor_user_id, request_id, action, object_type, object_id)
         values ($1, $2, $3, 'stocktake.cancel', 'stocktake', $4)`,
        [teamId, actorId, resolved.requestId, stocktakeId],
      );
      return result.rows[0];
    },

    async createMaterial(input = {}) {
      const values = materialInput(input);
      if (!Number.isFinite(values.safetyStock) || values.safetyStock < 0) {
        throw new PostgresCommandError('INVALID_INPUT', 'safetyStock must be non-negative');
      }
      const result = await client.query(
        `insert into okklab_shared.materials
           (team_id, name, category, safety_stock, expiry_warning_days, unit, spec,
            tracking_mode, position_code_help, usage_context_help, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
         returning id, team_id, name, category, quantity, safety_stock, expiry_warning_days,
                   unit, spec, tracking_mode, position_code_help, usage_context_help, active, updated_at`,
        [teamId, values.name, values.category, values.safetyStock, values.expiryWarningDays,
          values.unit, values.spec, values.trackingMode, values.positionCodeHelp, values.usageContextHelp],
      );
      return mapRow(result.rows[0]);
    },

    async updateMaterial(materialId, input = {}) {
      const id = uuid(materialId, 'materialId');
      const values = materialInput(input);
      if (!Number.isFinite(values.safetyStock) || values.safetyStock < 0) {
        throw new PostgresCommandError('INVALID_INPUT', 'safetyStock must be non-negative');
      }
      // Lock the material before checking stock so a concurrent registration snapshots the correct unit.
      const current = await client.query(
        `select unit, quantity from okklab_shared.materials
          where team_id = $1 and id = $2 for no key update`,
        [teamId, id],
      );
      const material = current.rows[0];
      if (!material) throw new PostgresCommandError('NOT_FOUND', 'material was not found in this team');
      if (material.unit !== values.unit) {
        let remaining = Number(material.quantity);
        if (remaining === 0) {
          const stock = await client.query(
            `select coalesce(sum(balance.quantity), 0) as quantity
               from okklab_shared.inventory_units item
               join okklab_shared.inventory_unit_balances balance
                 on balance.team_id = item.team_id and balance.inventory_unit_id = item.id
              where item.team_id = $1 and item.material_id = $2`,
            [teamId, id],
          );
          remaining = Number(stock.rows[0].quantity);
        }
        if (remaining !== 0) {
          throw new PostgresCommandError('CONFLICT', `当前仍有 ${remaining} ${material.unit} 库存，不能直接更改单位；请先将库存调整为 0`);
        }
      }
      const result = await client.query(
        `update okklab_shared.materials
            set name = $3, category = $4, safety_stock = $5, expiry_warning_days = $6,
                unit = $7, spec = $8, tracking_mode = $9, position_code_help = $10,
                usage_context_help = $11, updated_at = now()
          where team_id = $1 and id = $2
         returning id, team_id, name, category, quantity, safety_stock, expiry_warning_days,
                   unit, spec, tracking_mode, position_code_help, usage_context_help, active, updated_at`,
        [teamId, id, values.name, values.category, values.safetyStock, values.expiryWarningDays,
          values.unit, values.spec, values.trackingMode, values.positionCodeHelp, values.usageContextHelp],
      );
      if (!result.rows[0]) throw new PostgresCommandError('NOT_FOUND', 'material was not found in this team');
      return mapRow(result.rows[0]);
    },

    async setMaterialStatus(materialIdValue, active) {
      const materialId = uuid(materialIdValue, 'materialId');
      const result = await client.query(
        `update okklab_shared.materials
            set active = $3, updated_at = now()
          where team_id = $1 and id = $2
         returning id, team_id, name, category, quantity, safety_stock, expiry_warning_days,
                   unit, spec, tracking_mode, position_code_help, usage_context_help, active, updated_at`,
        [teamId, materialId, Boolean(active)],
      );
      if (!result.rows[0]) throw new PostgresCommandError('NOT_FOUND', 'material was not found in this team');
      if (!active && Number(result.rows[0].quantity) !== 0) {
        throw new PostgresCommandError('CONFLICT', 'material with remaining quantity cannot be archived');
      }
      return mapRow(result.rows[0]);
    },

    async registerStock(input = {}) {
      const materialId = String(input.materialId ?? '').trim();
      if (materialId || input.type !== 'in') {
        if (!materialId && input.type === 'out') {
          throw new PostgresCommandError('INVALID_INPUT', '出库必须选择已有耗材');
        }
        return { transaction: await commands.recordTransaction({ ...input, materialId }) };
      }

      const name = text(input.materialName, '耗材名称', { max: 200 });
      if (!name) throw new PostgresCommandError('INVALID_INPUT', '请填写耗材名称');
      const canCreate = ['owner', 'admin', 'inventory'].includes(resolved.actorRole.toLowerCase());
      if (canCreate) {
        // The stock function takes the same lock. Check the original receipt before
        // resolving a name that the team may have since renamed or reused.
        await client.query(
          `select pg_advisory_xact_lock(hashtextextended(
            'okklab.stock:' || $1::uuid::text || ':' || $2::uuid::text, 0
          ))`,
          [teamId, resolved.requestId],
        );
        const { rows: [prior] } = await client.query(
          `select material.*, lower(btrim(entry.material_name)) = lower(btrim($4)) as name_matches
             from okklab_shared.audit_logs receipt
             join okklab_shared.transactions entry on entry.team_id = receipt.team_id
               and entry.id = case when receipt.action = 'inventory.transaction' and receipt.object_type = 'transaction'
                 then receipt.object_id::uuid end
             join okklab_shared.materials material on material.team_id = entry.team_id and material.id = entry.material_id
            where receipt.team_id = $1 and receipt.request_id = $2 and receipt.actor_user_id = $3`,
          [teamId, resolved.requestId, resolved.actorUserId, name],
        );
        if (prior) {
          if (!prior.name_matches) throw new PostgresCommandError('CONFLICT', '该请求编号已用于其他库存操作');
          const transaction = await commands.recordTransaction({ ...input, materialId: prior.id });
          return { transaction, material: mapRow(prior), createdMaterial: false };
        }

        // Two distinct first intakes of the same name must share one catalog entry.
        await client.query(
          `select pg_advisory_xact_lock(hashtextextended(
            'okklab.first-intake:' || $1::uuid::text || ':' || lower(btrim($2::text)), 0
          ))`,
          [teamId, name],
        );
      }

      let material = await commands.findMaterialByName(name);
      const createdMaterial = !material;
      if (createdMaterial) {
        if (!canCreate) {
          throw new PostgresCommandError('FORBIDDEN', '该耗材尚未建档，请联系库存管理员添加耗材');
        }
        material = await commands.createMaterial({
          name,
          category: input.category ?? '未分类',
          unit: input.unit ?? '件',
          spec: input.spec ?? '',
          safetyStock: input.safetyStock ?? 0,
          expiryWarningDays: input.expiryWarningDays ?? 30,
          trackingMode: 'quantity',
        });
      }

      const transaction = await commands.recordTransaction({ ...input, materialId: material.id });
      return {
        transaction,
        material: { ...material, quantity: transaction.materialQuantity ?? material.quantity },
        createdMaterial,
      };
    },

    async recordTransaction(input = {}) {
      const type = input.type === 'in' || input.type === 'out' ? input.type : null;
      if (!type) throw new PostgresCommandError('INVALID_INPUT', 'type must be in or out');
      const materialId = uuid(input.materialId, 'materialId');
      const amount = quantity(input.quantity, 'quantity');
      const counterparty = text(input.counterparty, 'counterparty', { max: 200 });
      const note = text(input.note, 'note', { max: 2_000 });
      const occurredAt = stockOccurrenceTime(input.occurredAt);
      const expectedUnit = input.unit == null ? null : text(input.unit, '单位', { max: 40, required: true });
      const sourceType = String(input.sourceType ?? 'manual').trim().toLowerCase();
      if (!['manual', 'inventory_adjustment'].includes(sourceType)) {
        throw new PostgresCommandError('INVALID_INPUT', 'sourceType is invalid');
      }
      const operation = String(input.operation ?? 'stock').trim().toLowerCase();
      if (!['stock', 'dispose'].includes(operation)) {
        throw new PostgresCommandError('INVALID_INPUT', 'operation is invalid');
      }
      const inventoryUnitId = optionalUuid(input.inventoryUnitId, 'inventoryUnitId');
      const inventoryUnitLabel = text(input.inventoryUnitLabel, 'inventoryUnitLabel', { max: 200 });
      const statusId = optionalUuid(input.statusId, 'statusId');
      const statusName = text(input.statusName, 'statusName', { max: 120 });
      const transactionAccessScope = String(input.accessScope ?? '').trim().toLowerCase();
      if (!['', 'shared', 'user'].includes(transactionAccessScope)) {
        throw new PostgresCommandError('INVALID_INPUT', 'accessScope is invalid');
      }
      const ownerUserId = optionalUuid(input.ownerUserId, 'ownerUserId');
      const ownerName = text(input.ownerName, 'ownerName', { max: 200 });
      const positionCode = text(input.positionCode, 'positionCode', { max: 120 });
      const details = {
        source_type: sourceType,
        operation,
        expected_unit: expectedUnit,
        inventory_unit_id: inventoryUnitId,
        inventory_unit_label: inventoryUnitLabel,
        status_id: statusId,
        status_name: statusName,
        access_scope: transactionAccessScope,
        owner_user_id: ownerUserId,
        owner_name: ownerName,
        position_code: positionCode,
      };
      let result;
      try {
        result = await client.query(
          `select applied, transaction_id, audit_id, material_quantity
             from okklab_shared.record_stock_transaction($1::uuid, $2::text, $3::numeric, $4::text, $5::text, $6::jsonb, $7::timestamptz)`,
          [materialId, type, amount, counterparty, note, JSON.stringify(details), occurredAt],
        );
      } catch (error) {
        const commandCode = { '22023': 'INVALID_INPUT', P0002: 'NOT_FOUND', OL001: 'CONFLICT' }[error.code];
        if (commandCode) throw new PostgresCommandError(commandCode, error.message);
        throw error;
      }
      const row = result.rows[0];
      const outcome = { applied: row.applied, transactionId: row.transaction_id, auditId: row.audit_id };
      return row.applied ? { ...outcome, materialQuantity: Number(row.material_quantity) } : outcome;
    },

    async listTransactions({ limit = 60, beforeOccurredAt = null, beforeId = null } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 60, 1), 500);
      const result = await client.query(
        `select id, team_id, type, material_id, material_name, quantity, unit, actor_user_id,
                actor_name, group_id, group_name, counterparty, note, source_type, operation,
                inventory_unit_id, inventory_unit_label, status_id, status_name, access_scope,
                owner_user_id, owner_name, position_code, occurred_at, correction_of_id
           from okklab_shared.transactions
          where team_id = $1
            and ($2::timestamptz is null or (occurred_at, id) < ($2::timestamptz, $3::uuid))
          order by occurred_at desc, id desc
          limit $4`,
        [teamId, beforeOccurredAt, beforeId, safeLimit],
      );
      return result.rows;
    },

    async listInventoryEvents({ materialId = null, inventoryUnitId = null, limit = 200 } = {}) {
      const material = materialId ? uuid(materialId, 'materialId') : null;
      const unit = inventoryUnitId ? uuid(inventoryUnitId, 'inventoryUnitId') : null;
      const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
      const result = await client.query(
        `select e.*, coalesce(a.name, '') as actor_name, m.unit as material_unit,
                count(*) over () as matched_count
           from okklab_shared.inventory_events e
           left join okklab_shared.accounts a on a.team_id = e.team_id and a.id = e.actor_user_id
           left join okklab_shared.materials m on m.team_id = e.team_id and m.id = e.material_id
          where e.team_id = $1 and ($2::uuid is null or e.material_id = $2)
            and ($3::uuid is null or e.inventory_unit_id = $3)
          order by e.occurred_at desc, e.id desc limit $4`,
        [teamId, material, unit, safeLimit],
      );
      return {
        rows: result.rows.map(({ matched_count: _matchedCount, ...row }) => row),
        total: Number(result.rows[0]?.matched_count ?? 0),
      };
    },

    async appendAudit({ action, objectType, objectId = null, detail = {} } = {}) {
      const actionValue = text(action, 'action', { max: 120, required: true });
      const objectTypeValue = text(objectType, 'objectType', { max: 120, required: true });
      const result = await client.query(
        `insert into okklab_shared.audit_logs
           (team_id, actor_user_id, request_id, action, object_type, object_id, detail)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb)
         returning id, team_id, actor_user_id, request_id, action, object_type, object_id, detail, occurred_at`,
        [teamId, uuid(resolved.actorUserId, 'actorUserId'), resolved.requestId, actionValue, objectTypeValue,
          objectId == null ? null : text(objectId, 'objectId', { max: 200 }), JSON.stringify(detail ?? {})],
      );
      return result.rows[0];
    },
  };
  return Object.freeze(commands);
}

export const POSTGRES_COMMAND_CAPABILITIES = Object.freeze({
  settings: true,
  materials: true,
  transactions: true,
  audit: true,
  inventoryStatuses: true,
  inventoryUnits: true,
  inventoryUnitTransitions: true,
  inventoryEvents: true,
  stocktakes: true,
  stocktakeWorkflow: true,
  stocktakeReconciliation: 'quantity-and-resolved-units',
  tenantExport: false,
  tenantRestore: false,
});

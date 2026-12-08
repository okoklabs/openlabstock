import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { assertStorageAdapter, validateStorageContext } from './port.mjs';
import { createPostgresCommands, POSTGRES_COMMAND_CAPABILITIES } from './postgres-commands.mjs';
import { exportTenantSnapshot, planTenantRestore } from './postgres-transfer.mjs';

const DEFAULT_POOL_MAX = 10;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_CONNECTION_TIMEOUT_MS = 5_000;
const SHARED_TABLES = [
  'settings', 'materials', 'inventory_statuses', 'inventory_units', 'inventory_unit_balances',
  'inventory_events', 'transactions', 'stocktakes', 'stocktake_items', 'audit_logs',
  'groups', 'tags', 'accounts', 'account_tags', 'account_sessions',
];
const SHARED_SCHEMAS = ['private', 'okklab_shared'];
const SHARED_FUNCTION_GROUPS = [
  {
    requirement: '团队访问、自动开通和组内账号函数的执行权限',
    signatures: [
      'private.okklab_runtime_team_access(uuid,uuid)',
      'private.okklab_runtime_team_access_by_slug(text,uuid)',
      'private.okklab_runtime_provision_shared(integer)',
      'private.okklab_runtime_requeue_failed_shared(integer)',
      'okklab_shared.current_team_role(uuid,text[])',
      'okklab_shared.internal_team_by_slug(text)',
      'okklab_shared.internal_account_by_username(uuid,text)',
      'okklab_shared.internal_account_provision_owner(uuid,text,text,text,text,text)',
      'okklab_shared.internal_session_account(uuid,bytea)',
      'okklab_shared.internal_session_touch(uuid,bytea)',
      'okklab_shared.internal_session_revoke(uuid,bytea)',
      'okklab_shared.internal_account_revoke_sessions(uuid,uuid)',
      'okklab_shared.internal_account_set_password(uuid,uuid,text,text)',
    ],
  },
  {
    requirement: '个人资料迁移 0135 和个人资料函数的执行权限',
    signatures: ['okklab_shared.internal_account_update_profile(uuid,text,text)'],
  },
  {
    requirement: '组内账号登录迁移 0138 和会话签发函数的执行权限',
    signatures: ['okklab_shared.internal_login_finish(uuid,uuid,text,text,text,bytea,text,text,timestamptz)'],
  },
  {
    requirement: '库存发生时间迁移 0137 和库存登记函数的执行权限',
    signatures: ['okklab_shared.record_stock_transaction(uuid,text,numeric,text,text,jsonb,timestamptz)'],
  },
];
const SHARED_FUNCTION_SIGNATURES = SHARED_FUNCTION_GROUPS.flatMap(({ signatures }) => signatures);
const CONTEXT_SETTINGS = [
  ['app.tenant_id', 'tenantId'],
  ['app.actor_user_id', 'actorUserId'],
  ['app.request_id', 'requestId'],
  ['app.auth_mode', 'authMode'],
];

export class PostgresStorageError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'PostgresStorageError';
    this.code = code;
  }
}

function positiveInteger(value, name, fallback, { minimum = 1, maximum = 1000 } = {}) {
  if (value == null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new PostgresStorageError('INVALID_POSTGRES_CONFIG', `${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function labUuid(value, field) {
  const result = String(value ?? '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(result)) {
    throw new PostgresStorageError('INVALID_LAB_AUTH_INPUT', `${field} must be a UUID`);
  }
  return result;
}

function labToken(value) {
  const result = String(value ?? '').trim();
  if (!result || result.length > 256 || !/^[a-zA-Z0-9_-]+$/u.test(result)) {
    throw new PostgresStorageError('INVALID_LAB_AUTH_INPUT', 'Lab session token is invalid');
  }
  return result;
}

function labTokenHash(value) {
  return createHash('sha256').update(labToken(value)).digest();
}

function resolvePoolConfig(options) {
  const environment = options.env ?? process.env;
  const connectionString = options.connectionString
    ?? environment.DATABASE_URL
    ?? environment.SUPABASE_DB_URL
    ?? null;
  const hasPgEnvironment = ['PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE'].every((key) => String(environment[key] ?? '').trim());
  if (!connectionString && !hasPgEnvironment && !options.pool) {
    throw new PostgresStorageError(
      'POSTGRES_CONFIG_MISSING',
      'PostgreSQL storage requires DATABASE_URL or PGHOST/PGPORT/PGUSER/PGDATABASE',
    );
  }
  const config = {
    max: positiveInteger(options.max ?? environment.PGPOOL_MAX, 'PGPOOL_MAX', DEFAULT_POOL_MAX, { maximum: 200 }),
    idleTimeoutMillis: positiveInteger(options.idleTimeoutMillis ?? environment.PGIDLE_TIMEOUT_MS, 'PGIDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, { maximum: 3_600_000 }),
    connectionTimeoutMillis: positiveInteger(options.connectionTimeoutMillis ?? environment.PGCONNECT_TIMEOUT_MS, 'PGCONNECT_TIMEOUT_MS', DEFAULT_CONNECTION_TIMEOUT_MS, { maximum: 120_000 }),
  };
  if (connectionString) config.connectionString = connectionString;
  if (options.ssl !== undefined) config.ssl = options.ssl;
  return config;
}

async function configureTenantContext(client, context) {
  for (const [setting, field] of CONTEXT_SETTINGS) {
    await client.query('select set_config($1, $2, true)', [setting, context[field]]);
  }
  if (context.supportGrantId) {
    await client.query('select set_config($1, $2, true)', ['app.support_grant_id', context.supportGrantId]);
  }
}

async function runTransaction(pool, context, callback, { readOnly = false, consistentSnapshot = false } = {}) {
  const resolved = validateStorageContext(context);
  if (typeof callback !== 'function') throw new TypeError('storage transaction callback is required');
  const client = await pool.connect();
  try {
    const begin = consistentSnapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : readOnly ? 'BEGIN READ ONLY' : 'BEGIN';
    await client.query(begin);
    await configureTenantContext(client, resolved);
    const result = await callback(client, resolved);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      error.rollbackError = rollbackError;
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Open the shared PostgreSQL boundary without changing the SQLite default.
 * The adapter intentionally exposes a transaction client instead of pretending
 * that the synchronous SQLite read/write views are already portable.
 */
export async function openPostgresStorage(options = {}) {
  const poolConfig = resolvePoolConfig(options);
  const pool = options.pool ?? new Pool(poolConfig);
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new PostgresStorageError('POSTGRES_STORAGE_CLOSED', 'PostgreSQL storage is already closed');
  };
  const adapter = {
    capabilities: {
      backend: 'postgres',
      tenantMode: 'shared',
      supportsTenantExport: true,
      supportsTenantRestore: false,
      tenantExportScope: 'prototype-business-tables',
      tenantRestoreMode: 'validate-only',
      businessMethodsReady: false,
      prototypeCommands: POSTGRES_COMMAND_CAPABILITIES,
    },
    validateContext: validateStorageContext,
    createCommands(client, context) {
      ensureOpen();
      return createPostgresCommands(client, context);
    },
    async withRead(context, callback, { consistentSnapshot = false } = {}) {
      ensureOpen();
      return runTransaction(pool, context, callback, { readOnly: true, consistentSnapshot });
    },
    async withWrite(context, callback) {
      ensureOpen();
      return runTransaction(pool, context, callback);
    },
    async exportTenant(context) {
      ensureOpen();
      return runTransaction(pool, context, (client, resolved) => exportTenantSnapshot(client, resolved), { readOnly: true });
    },
    async restoreTenant(context, snapshot) {
      ensureOpen();
      const plan = planTenantRestore(snapshot, context);
      const error = new PostgresStorageError(
        'TENANT_RESTORE_NOT_READY',
        'PostgreSQL tenant restore is validation-only until merge and attachment semantics are finalized',
      );
      error.plan = plan;
      throw error;
    },
    async healthCheck() {
      ensureOpen();
      const result = await pool.query('select 1 as ok');
      return {
        backend: 'postgres',
        integrity: result.rows?.[0]?.ok === 1 ? 'ok' : 'unknown',
        foreignKeys: true,
      };
    },
    async provisionSharedTeams(limit = 10) {
      ensureOpen();
      const parsedLimit = Number(limit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new PostgresStorageError('INVALID_PROVISION_LIMIT', 'shared provision limit must be between 1 and 100');
      }
      await pool.query(
        'select private.okklab_runtime_requeue_failed_shared($1::integer) as requeued',
        [parsedLimit],
      );
      const result = await pool.query(
        'select private.okklab_runtime_provision_shared($1::integer) as result',
        [parsedLimit],
      );
      return result.rows?.[0]?.result ?? { status: 'empty', processed: 0, failed: 0, items: [] };
    },
    async resolveLocalTeamId(teamSlug) {
      ensureOpen();
      const result = await pool.query(
        'select team_id from okklab_shared.internal_team_by_slug($1::text)',
        [String(teamSlug ?? '').trim().toLowerCase()],
      );
      return result.rows?.[0]?.team_id ?? null;
    },
    async resolveLocalAccountForLogin(teamId, username) {
      ensureOpen();
      const result = await pool.query(
        `select id, username, active, salt, password_hash
           from okklab_shared.internal_account_by_username($1::uuid, $2::text)`,
        [teamId, String(username ?? '').trim()],
      );
      return result.rows?.[0] ?? null;
    },
    async provisionLocalOwner(teamId, username, name, note, salt, passwordHash) {
      const result = await pool.query(
        `select * from okklab_shared.internal_account_provision_owner(
          $1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text
        )`,
        [teamId, username, name, note, salt, passwordHash],
      );
      return result.rows?.[0] ?? null;
    },
    async resolveLocalSession(teamId, tokenHash, { touch = true } = {}) {
      const result = await pool.query(
        `select id, team_id, username, name, note, role, group_id, active, is_owner,
                last_login_at, expires_at
           from okklab_shared.internal_session_account($1::uuid, $2::bytea)`,
        [teamId, tokenHash],
      );
      const account = result.rows?.[0] ?? null;
      if (account && touch) {
        await pool.query('select okklab_shared.internal_session_touch($1::uuid, $2::bytea)', [teamId, tokenHash]);
      }
      return account;
    },
    async completeLocalLogin(teamId, account, tokenHash, { requestId, sourceIp, userAgent, expiresAt }) {
      ensureOpen();
      return runTransaction(pool, {
        tenantId: teamId, actorUserId: account.id, requestId, authMode: 'internal',
      }, async (client) => {
        const result = await client.query(
          `select * from okklab_shared.internal_login_finish(
            $1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::bytea, $7::text, $8::text, $9::timestamptz
          )`,
          [teamId, account.id, account.username, account.salt, account.password_hash, tokenHash, sourceIp, userAgent, expiresAt],
        );
        return result.rows?.[0] ?? null;
      });
    },
    async revokeLocalSession(teamId, tokenHash) {
      await pool.query('select okklab_shared.internal_session_revoke($1::uuid, $2::bytea)', [teamId, tokenHash]);
    },
    async revokeLocalAccountSessions(teamId, accountId) {
      await pool.query('select okklab_shared.internal_account_revoke_sessions($1::uuid, $2::uuid)', [teamId, accountId]);
    },
    async setLocalOwnerPassword(teamId, accountId, username, salt, passwordHash) {
      const result = await pool.query(
        `select okklab_shared.internal_account_set_password(
          $1::uuid, $2::uuid, $3::text, $4::text
        ) as ok`,
        [teamId, accountId, salt, passwordHash],
      );
      return result.rows?.[0]?.ok === true;
    },
    async resolveLabTeamId({ teamSlug } = {}) {
      ensureOpen();
      const slug = String(teamSlug ?? '').trim().toLowerCase();
      if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/u.test(slug)) {
        throw new PostgresStorageError('INVALID_LAB_AUTH_INPUT', 'Lab team slug is invalid');
      }
      const result = await pool.query(
        `select team_id, team_status, plan_key, entitlement_status, expires_at,
                deployment_mode, provision_state
           from okklab_shared.internal_team_by_slug($1::text)`,
        [slug],
      );
      const row = result.rows?.[0];
      const expiresAt = row?.expires_at == null ? null : new Date(row.expires_at);
      const available = row
        && row.team_status === 'active'
        && row.plan_key === 'pro'
        && row.entitlement_status === 'active'
        && (expiresAt == null || expiresAt.getTime() > Date.now())
        && row.deployment_mode === 'shared'
        && row.provision_state === 'ready';
      return available ? labUuid(row.team_id, 'teamId') : null;
    },
    async resolveLabSession({ teamId, token, teamSlug } = {}) {
      ensureOpen();
      const result = await pool.query(
        `select account.id as actor_user_id,
                account.team_id,
                case when account.is_owner then 'owner' else account.role end as role,
                team.team_status,
                'active'::text as membership_status,
                team.plan_key,
                team.entitlement_status,
                team.expires_at
           from okklab_shared.internal_session_account($1::uuid, $2::bytea) account
           join okklab_shared.internal_team_by_slug($3::text) team
             on team.team_id = account.team_id
            and team.team_id = $1::uuid
            and team.team_status = 'active'
            and team.plan_key = 'pro'
            and team.entitlement_status = 'active'
            and (team.expires_at is null or team.expires_at > statement_timestamp())
            and team.deployment_mode = 'shared'
            and team.provision_state = 'ready'`,
        [labUuid(teamId, 'teamId'), labTokenHash(token), String(teamSlug ?? '').trim().toLowerCase()],
      );
      return result.rows?.[0] ?? null;
    },
    async revokeLabSession({ teamId, token } = {}) {
      ensureOpen();
      await pool.query(
        'select okklab_shared.internal_session_revoke($1::uuid, $2::bytea)',
        [labUuid(teamId, 'teamId'), labTokenHash(token)],
      );
      return { ok: true };
    },
    async revokeLabUserSessions({ teamId, userId, exceptToken = '' } = {}) {
      ensureOpen();
      if (exceptToken) {
        throw new PostgresStorageError(
          'LAB_AUTH_OPERATION_UNSUPPORTED',
          'Revoking internal sessions while keeping one session requires a dedicated database function',
        );
      }
      await pool.query(
        'select okklab_shared.internal_account_revoke_sessions($1::uuid, $2::uuid)',
        [labUuid(teamId, 'teamId'), labUuid(userId, 'userId')],
      );
      return { ok: true };
    },
    async verifySharedContract() {
      ensureOpen();
      // Qualified function lookup requires schema USAGE, so check schema access first.
      const contract = await pool.query(
        `with schema_access as (
           select array(
             select required.name from unnest($1::text[]) as required(name)
             left join pg_catalog.pg_namespace n on n.nspname = required.name
             where not coalesce(has_schema_privilege(n.oid, 'USAGE'), false)
           ) as unavailable_schemas
         ), tenant_tables as (
           select required.name, c.oid, c.relrowsecurity, c.relforcerowsecurity
             from unnest($2::text[]) as required(name)
             left join pg_catalog.pg_class c on c.relname = required.name and c.relkind in ('r', 'p')
              and c.relnamespace = (select oid from pg_catalog.pg_namespace where nspname = 'okklab_shared')
         )
         select
           coalesce((select not rolsuper and not rolbypassrls
             from pg_catalog.pg_roles where rolname = current_user), false) as runtime_role_safe,
           unavailable_schemas,
           array(select name from tenant_tables
             where oid is null or not (relrowsecurity and relforcerowsecurity)) as unsafe_tables,
           (select count(*) = 2 from pg_catalog.pg_attribute a
             join tenant_tables t on t.oid = a.attrelid and t.name = 'settings'
             where a.attname in ('brand_icon_data', 'brand_icon_version') and not a.attisdropped) as team_branding_ready,
           case when cardinality(unavailable_schemas) = 0 then array(
             select signature from unnest($3::text[]) as required(signature)
             where not coalesce(has_function_privilege(to_regprocedure(signature)::oid, 'EXECUTE'), false)
           ) end as unavailable_functions
         from schema_access`,
        [SHARED_SCHEMAS, SHARED_TABLES, SHARED_FUNCTION_SIGNATURES],
      );
      const row = contract.rows[0];
      const notReady = (message) => new PostgresStorageError('POSTGRES_SHARED_CONTRACT_NOT_READY', `共享库存运行时需要${message}`);
      if (!row?.runtime_role_safe) {
        throw notReady(' NOSUPERUSER 和 NOBYPASSRLS 数据库角色');
      }
      if (row.unavailable_schemas.length > 0) {
        throw notReady(`以下 schema 存在且具有 USAGE 权限：${row.unavailable_schemas.join('、')}`);
      }
      if (row.unsafe_tables.length > 0) {
        throw notReady(`以下共享表存在且已启用并强制 RLS：${row.unsafe_tables.join('、')}`);
      }
      const unavailable = new Set(row.unavailable_functions);
      for (const { requirement, signatures } of SHARED_FUNCTION_GROUPS) {
        const missing = signatures.filter((signature) => unavailable.has(signature));
        if (missing.length > 0) throw notReady(`${requirement}：${missing.join('、')}`);
      }
      if (!row.team_branding_ready) {
        throw notReady('团队图标迁移 0133');
      }
      return { runtimeRoleSafe: true, tablesReady: true, teamResolverReady: true, provisionerReady: true, retryReady: true };
    },
    async close() {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
  return Object.freeze(assertStorageAdapter(adapter));
}


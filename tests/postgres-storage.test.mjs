import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openPostgresStorage, PostgresStorageError } from '../src/storage/postgres.mjs';

function context(overrides = {}) {
  return {
    tenantId: 'team-a',
    actorUserId: 'user-a',
    requestId: randomUUID(),
    sourceIp: '127.0.0.1',
    ...overrides,
  };
}

function fakePool() {
  const events = [];
  const client = {
    async query(text, values) {
      events.push({ scope: 'client', text, values });
      return { rows: [] };
    },
    release() {
      events.push({ scope: 'client', text: 'release' });
    },
  };
  return {
    events,
    async connect() {
      events.push({ scope: 'pool', text: 'connect' });
      return client;
    },
    async query(text, values) {
      events.push({ scope: 'pool', text, values });
      return { rows: [{ ok: 1 }] };
    },
    async end() {
      events.push({ scope: 'pool', text: 'end' });
    },
  };
}

test('PostgreSQL storage requires an explicit connection configuration', async () => {
  await assert.rejects(
    openPostgresStorage({ env: {} }),
    (error) => error instanceof PostgresStorageError && error.code === 'POSTGRES_CONFIG_MISSING',
  );
});

test('read transactions set tenant context and release a clean connection', async () => {
  const pool = fakePool();
  const adapter = await openPostgresStorage({ pool });
  const requestContext = context({ supportGrantId: 'grant-a' });
  const result = await adapter.withRead(requestContext, async (client, resolved) => {
    assert.equal(resolved.tenantId, 'team-a');
    await client.query('select current_setting($1, true)', ['app.tenant_id']);
    return 'read-result';
  });
  assert.equal(result, 'read-result');
  const queries = pool.events.filter((event) => event.scope === 'client').map((event) => event.text);
  assert.deepEqual(queries, [
    'BEGIN READ ONLY',
    'select set_config($1, $2, true)',
    'select set_config($1, $2, true)',
    'select set_config($1, $2, true)',
    'select set_config($1, $2, true)',
    'select set_config($1, $2, true)',
    'select current_setting($1, true)',
    'COMMIT',
    'release',
  ]);
  const settings = pool.events.filter((event) => event.text === 'select set_config($1, $2, true)');
  assert.deepEqual(settings.map((event) => event.values), [
    ['app.tenant_id', 'team-a'],
    ['app.actor_user_id', 'user-a'],
    ['app.request_id', requestContext.requestId],
    ['app.auth_mode', 'fine'],
    ['app.support_grant_id', 'grant-a'],
  ]);
});

test('write transactions roll back on callback failure', async () => {
  const pool = fakePool();
  const adapter = await openPostgresStorage({ pool });
  const failure = new Error('write failed');
  await assert.rejects(adapter.withWrite(context(), async () => { throw failure; }), failure);
  const queries = pool.events.filter((event) => event.scope === 'client').map((event) => event.text);
  assert.equal(queries[0], 'BEGIN');
  assert.equal(queries.at(-2), 'ROLLBACK');
  assert.equal(queries.at(-1), 'release');
  assert.equal(queries.includes('COMMIT'), false);
});

test('health check, export, and validation-only restore are explicit', async () => {
  const pool = fakePool();
  const adapter = await openPostgresStorage({ pool });
  assert.deepEqual(await adapter.healthCheck(), { backend: 'postgres', integrity: 'ok', foreignKeys: true });
  const transferContext = context({
    tenantId: '11111111-1111-4111-8111-111111111111',
    actorUserId: '22222222-2222-4222-8222-222222222222',
  });
  const snapshot = await adapter.exportTenant(transferContext);
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.tenantId, transferContext.tenantId);
  await assert.rejects(
    adapter.restoreTenant(transferContext, snapshot),
    (error) => error.code === 'TENANT_RESTORE_NOT_READY' && error.plan?.tenantId === transferContext.tenantId,
  );
  await adapter.close();
  await assert.rejects(adapter.healthCheck(), (error) => error.code === 'POSTGRES_STORAGE_CLOSED');
  assert.equal(pool.events.at(-1).text, 'end');
});

test('shared startup checks runtime role, schema access, forced RLS, and executable RPC signatures', async (t) => {
  const functionRequirements = new Map([
    ['private.okklab_runtime_team_access(uuid,uuid)', /团队访问/],
    ['private.okklab_runtime_team_access_by_slug(text,uuid)', /团队访问/],
    ['private.okklab_runtime_provision_shared(integer)', /自动开通/],
    ['private.okklab_runtime_requeue_failed_shared(integer)', /自动开通/],
    ['okklab_shared.current_team_role(uuid,text[])', /团队访问/],
    ['okklab_shared.internal_team_by_slug(text)', /组内账号/],
    ['okklab_shared.internal_account_by_username(uuid,text)', /组内账号/],
    ['okklab_shared.internal_account_provision_owner(uuid,text,text,text,text,text)', /组内账号/],
    ['okklab_shared.internal_session_account(uuid,bytea)', /组内账号/],
    ['okklab_shared.internal_session_touch(uuid,bytea)', /组内账号/],
    ['okklab_shared.internal_session_revoke(uuid,bytea)', /组内账号/],
    ['okklab_shared.internal_account_revoke_sessions(uuid,uuid)', /组内账号/],
    ['okklab_shared.internal_account_set_password(uuid,uuid,text,text)', /组内账号/],
    ['okklab_shared.internal_account_update_profile(uuid,text,text)', /0135/],
    ['okklab_shared.internal_login_finish(uuid,uuid,text,text,text,bytea,text,text,timestamptz)', /0138/],
    ['okklab_shared.record_stock_transaction(uuid,text,numeric,text,text,jsonb,timestamptz)', /0137/],
  ]);
  const ready = {
    runtime_role_safe: true,
    unavailable_schemas: [],
    unsafe_tables: [],
    team_branding_ready: true,
  };
  const executableFunctions = new Set([
    ...functionRequirements.keys(),
    'okklab_shared.record_stock_transaction(uuid,text,numeric,text,text,jsonb)',
  ]);
  let state = ready;
  const adapter = await openPostgresStorage({ pool: {
    async query(sql, [schemas, tables, signatures]) {
      assert.match(sql, /not rolsuper and not rolbypassrls\s+from pg_catalog\.pg_roles where rolname = current_user/);
      assert.match(sql, /left join pg_catalog\.pg_namespace n on n\.nspname = required\.name\s+where not coalesce\(has_schema_privilege\(n\.oid, 'USAGE'\), false\)/);
      assert.match(sql, /oid is null or not \(relrowsecurity and relforcerowsecurity\)/);
      assert.match(sql, /case when cardinality\(unavailable_schemas\) = 0 then array/);
      assert.match(sql, /coalesce\(has_function_privilege\(to_regprocedure\(signature\)::oid, 'EXECUTE'\), false\)/);
      assert.deepEqual(schemas, ['private', 'okklab_shared']);
      assert.deepEqual(new Set(tables), new Set([
        'settings', 'materials', 'inventory_statuses', 'inventory_units', 'inventory_unit_balances',
        'inventory_events', 'transactions', 'stocktakes', 'stocktake_items', 'audit_logs',
        'groups', 'tags', 'accounts', 'account_tags', 'account_sessions',
      ]));
      assert.deepEqual(new Set(signatures), new Set(functionRequirements.keys()));
      return { rows: [{
        ...state,
        unavailable_functions: state.unavailable_schemas.length > 0
          ? null
          : signatures.filter((signature) => !executableFunctions.has(signature)),
      }] };
    },
    async end() {},
  } });
  t.after(() => adapter.close());

  const expectNotReady = async (message, detail) => {
    await assert.rejects(adapter.verifySharedContract(), (error) => {
      assert.equal(error.code, 'POSTGRES_SHARED_CONTRACT_NOT_READY');
      assert.match(error.message, message);
      if (detail) assert.ok(error.message.includes(detail));
      return true;
    });
  };

  state = { ...ready, runtime_role_safe: false };
  await expectNotReady(/NOSUPERUSER.*NOBYPASSRLS/);
  for (const schema of ['private', 'okklab_shared']) {
    state = { ...ready, unavailable_schemas: [schema] };
    await expectNotReady(/USAGE/, schema);
  }
  for (const table of ['transactions', 'account_sessions']) {
    state = { ...ready, unsafe_tables: [table] };
    await expectNotReady(/RLS/, table);
  }
  state = { ...ready, team_branding_ready: false };
  await expectNotReady(/0133/);

  state = ready;
  for (const [signature, requirement] of functionRequirements) {
    executableFunctions.delete(signature);
    await expectNotReady(requirement, signature);
    executableFunctions.add(signature);
  }
  assert.deepEqual(await adapter.verifySharedContract(), {
    runtimeRoleSafe: true, tablesReady: true, teamResolverReady: true, provisionerReady: true, retryReady: true,
  });
});

test('local Lab auth delegates only hashed tokens to the shared account functions', async () => {
  const teamId = '11111111-1111-4111-8111-111111111111';
  const accountId = '22222222-2222-4222-8222-222222222222';
  const events = [];
  const pool = {
    async query(text, values) {
      events.push({ text, values });
      if (text.includes('internal_session_account')) {
        return { rows: [{ actor_user_id: accountId, team_id: teamId, role: 'member', is_owner: false }] };
      }
      if (text.includes('internal_team_by_slug')) {
        return {
          rows: [{
            team_id: teamId,
            team_status: 'active',
            plan_key: 'pro',
            entitlement_status: 'active',
            expires_at: null,
            deployment_mode: 'shared',
            provision_state: 'ready',
          }],
        };
      }
      return { rows: [{ ok: true }] };
    },
    async end() {},
  };
  const adapter = await openPostgresStorage({ pool });
  assert.equal(await adapter.resolveLabTeamId({ teamSlug: 'physics-lab' }), teamId);
  const session = await adapter.resolveLabSession({ teamId, teamSlug: 'physics-lab', token: 'session-token_123' });
  assert.equal(session.actor_user_id, accountId);
  await adapter.revokeLabSession({ teamId, token: 'session-token_123' });
  const tokenQueries = events.filter(({ text }) => text.includes('internal_session_'));
  assert.equal(tokenQueries.length, 2);
  for (const query of tokenQueries) {
    const tokenHash = query.values.find((value) => Buffer.isBuffer(value));
    assert.ok(tokenHash && tokenHash.length === 32);
    assert.equal(query.values.some((value) => value === 'session-token_123'), false);
  }
});

test('team availability and team identity for logout are independent', async (t) => {
  const teamId = '11111111-1111-4111-8111-111111111111';
  const active = {
    team_id: teamId, team_status: 'active', plan_key: 'pro', entitlement_status: 'active',
    expires_at: null, deployment_mode: 'shared', provision_state: 'ready',
  };
  let row;
  const adapter = await openPostgresStorage({
    pool: {
      async query(sql, values) {
        assert.match(sql, /internal_team_by_slug/);
        assert.deepEqual(values, ['physics-lab']);
        return { rows: row ? [row] : [] };
      },
      async end() {},
    },
  });
  t.after(() => adapter.close());

  for (const state of [
    { entitlement_status: 'suspended' },
    { entitlement_status: 'expired' },
    { expires_at: '2020-01-01T00:00:00Z' },
    { provision_state: 'provisioning' },
  ]) {
    row = { ...active, ...state };
    assert.equal(await adapter.resolveLabTeamId({ teamSlug: 'physics-lab' }), null);
    assert.equal(await adapter.resolveLocalTeamId('physics-lab'), teamId);
  }

  row = undefined;
  assert.equal(await adapter.resolveLabTeamId({ teamSlug: 'physics-lab' }), null);
  assert.equal(await adapter.resolveLocalTeamId('physics-lab'), null);
});

test('local login finalization uses a tenant-scoped transaction and the verified credential snapshot', async (t) => {
  const pool = fakePool();
  const adapter = await openPostgresStorage({ pool });
  t.after(() => adapter.close());
  const teamId = '11111111-1111-4111-8111-111111111111';
  const account = { id: '22222222-2222-4222-8222-222222222222', username: 'member', salt: 'verified-salt', password_hash: 'verified-hash' };
  const requestId = randomUUID();
  const tokenHash = Buffer.alloc(32, 42);
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

  assert.equal(await adapter.completeLocalLogin(teamId, account, tokenHash, {
    requestId, sourceIp: '127.0.0.1', userAgent: 'stock-check', expiresAt,
  }), null);
  const statements = pool.events.filter(({ scope }) => scope === 'client');
  assert.equal(statements[0].text, 'BEGIN');
  assert.deepEqual(statements.slice(1, 5).map(({ values }) => values), [
    ['app.tenant_id', teamId], ['app.actor_user_id', account.id],
    ['app.request_id', requestId], ['app.auth_mode', 'internal'],
  ]);
  assert.match(statements[5].text, /okklab_shared\.internal_login_finish/);
  assert.deepEqual(statements[5].values, [
    teamId, account.id, account.username, account.salt, account.password_hash,
    tokenHash, '127.0.0.1', 'stock-check', expiresAt,
  ]);
  assert.equal(statements[6].text, 'COMMIT');
  assert.equal(statements[7].text, 'release');
});


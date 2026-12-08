import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolveSupabaseTeamAccess, SupabaseTeamAccessError } from '../src/server/supabase-team-access.mjs';

const teamId = '11111111-1111-4111-8111-111111111111';
const actorUserId = '22222222-2222-4222-8222-222222222222';

function clientReturning(value) {
  const calls = [];
  return {
    calls,
    async query(text, parameters) {
      calls.push({ text, parameters });
      return { rows: [{ access: value }] };
    },
  };
}

test('resolves active access through the parameterized runtime function', async () => {
  const client = clientReturning({
    team_id: teamId,
    role: 'inventory',
    team_status: 'active',
    membership_status: 'active',
    plan_key: 'pro',
    entitlement_status: 'active',
  });
  const access = await resolveSupabaseTeamAccess({ client, teamId, actorUserId });
  assert.equal(access.role, 'inventory');
  assert.equal(client.calls.length, 1);
  assert.match(client.calls[0].text, /private\.okklab_runtime_team_access\(\$1::uuid, \$2::uuid\)/);
  assert.deepEqual(client.calls[0].parameters, [teamId, actorUserId]);
});

test('treats an empty runtime response as no team access', async () => {
  assert.equal(await resolveSupabaseTeamAccess({ client: clientReturning('{}'), teamId, actorUserId }), null);
  assert.equal(await resolveSupabaseTeamAccess({ client: clientReturning({}), teamId, actorUserId }), null);
});

test('rejects a response that crosses teams or has an invalid role/status', async () => {
  const cases = [
    { team_id: randomUUID(), role: 'inventory', team_status: 'active', membership_status: 'active' },
    { team_id: teamId, role: 'owner', team_status: 'active', membership_status: 'removed' },
    { team_id: teamId, role: 'unknown', team_status: 'active', membership_status: 'active' },
  ];
  for (const access of cases) {
    await assert.rejects(
      resolveSupabaseTeamAccess({ client: clientReturning(access), teamId, actorUserId }),
      (error) => error instanceof SupabaseTeamAccessError && error.code === 'TEAM_ACCESS_RESPONSE_INVALID',
    );
  }
});

test('hides database errors and rejects invalid input before querying', async () => {
  const client = { query: async () => { throw new Error('password=secret'); } };
  await assert.rejects(
    resolveSupabaseTeamAccess({ client, teamId, actorUserId }),
    (error) => error.code === 'TEAM_ACCESS_LOOKUP_FAILED'
      && error.statusCode === 503
      && !error.message.includes('secret'),
  );
  let queried = false;
  await assert.rejects(
    resolveSupabaseTeamAccess({ client: { query: async () => { queried = true; } }, teamId: 'bad', actorUserId }),
    (error) => error.code === 'TEAM_ACCESS_ARGUMENT_INVALID',
  );
  assert.equal(queried, false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { handlePostgresInventoryRequest } from '../src/server/postgres-inventory-api.mjs';
import { encodeRecordCursor } from '../src/server/record-query.mjs';
import { postgresAuditPageOptions } from '../src/storage/postgres-audit.mjs';

const teamId = '11111111-1111-4111-8111-111111111111';
const actorId = '22222222-2222-4222-8222-222222222222';
const requestId = '44444444-4444-4444-8444-444444444444';
const context = { tenantId: teamId, actorUserId: actorId, requestId, sourceIp: '127.0.0.1', authMode: 'internal', actorRole: 'owner' };
const occurredAt = '2026-01-02T03:04:05.123456Z';
const current = {
  audit_id: '9007199254740997', actor_user_id: actorId, actor_name: '合成管理员', actor_role: 'owner', cursor_time: occurredAt,
  action: 'account.password_reset', target_type: 'user', target_name: '合成成员', object_id: actorId, request_id: requestId,
  detail: { passwordHash: 'synthetic secret', sessionId: 'private value' },
};
const older = { ...current, audit_id: '9007199254740996', actor_name: null, actor_role: null, target_name: '' };

function auditRequest(query, runQuery, { role = 'owner', path = '/api/audit-logs' } = {}) {
  const storage = {
    async withRead(transactionContext, read) { return read({ query: runQuery }, transactionContext); },
    async withWrite() { assert.fail('Audit should not start a write transaction'); },
    createCommands() { assert.fail('Audit should use its filtered PostgreSQL read query'); },
  };
  return handlePostgresInventoryRequest({ path, query: new URLSearchParams(query), context: { ...context, actorRole: role }, storage });
}

const filters = new URLSearchParams({ pageSize: '1', q: '重置成员密码', type: 'user', actor: actorId, from: '2026-01-01T00:00:00.000Z' });

test('shared audit returns safe client fields, exact cursor, and the total filtered count', async () => {
  const calls = [];
  const read = async (sql, values) => {
    calls.push(values);
    assert.match(sql, /logs\.team_id = \$1/u);
    assert.match(sql, /current_team_role\(\$1, array\['owner', 'admin'\]/u);
    assert.match(sql, /\(occurred_at, id\) < \(\$7, \$8::bigint\)/u);
    assert.match(sql, /logs\.id::text as audit_id/u);
    assert.doesNotMatch(sql, /logs\.detail|actor\.username|actor\.password_hash/u);
    return { rows: [{ total: '2', records: values[6] ? [older] : [current, older] }] };
  };
  const first = await auditRequest(filters, read);
  assert.equal(first.status, 200);
  assert.equal(first.body.total, 2);
  assert.equal(first.body.hasMore, true);
  assert.deepEqual(first.body.items[0], {
    id: current.audit_id, actorUserId: actorId, actorName: '合成管理员', actorRole: 'owner', action: 'user.password_reset', actionLabel: '重置成员密码',
    targetType: 'user', targetId: actorId, targetName: '合成成员', summary: '', before: null, after: null,
    sourceIp: '', requestId, occurredAt,
  });
  const nextParams = new URLSearchParams(filters);
  nextParams.set('cursor', first.body.nextCursor);
  const next = await auditRequest(nextParams, read);
  assert.equal(next.status, 200);
  assert.equal(next.body.total, 2);
  assert.equal(next.body.hasMore, false);
  assert.equal(next.body.nextCursor, '');
  assert.equal(next.body.items[0].actorName, '历史成员');
  assert.equal(next.body.items[0].id, older.audit_id);
  assert.deepEqual(calls[0].slice(0, 5), [teamId, 'user', actorId, '2026-01-01T00:00:00.000Z', '重置成员密码']);
  assert.deepEqual(calls[1].slice(6), [occurredAt, current.audit_id, 2]);
});

test('audit CSV data query preserves filters and exports beyond page size from the first record', async () => {
  const params = new URLSearchParams(filters);
  params.set('mode', 'export');
  params.set('cursor', 'unused-cursor');
  const result = await auditRequest(params, async (sql, values) => {
    assert.doesNotMatch(sql, /\blimit\b/iu);
    assert.deepEqual(values.slice(0, 5), [teamId, 'user', actorId, '2026-01-01T00:00:00.000Z', '重置成员密码']);
    assert.equal(values.length, 6);
    return { rows: Array.from({ length: 76 }, (_, index) => ({ ...current, audit_id: String(100 - index) })) };
  }, { role: 'admin' });
  assert.equal(result.status, 200);
  assert.equal(result.body.items.length, 76);
  assert.equal(result.body.total, 76);
  assert.equal(result.body.hasMore, false);
  assert.equal(result.body.nextCursor, '');
  assert.ok(result.body.exportedAt);
  assert.doesNotMatch(JSON.stringify(result.body), /synthetic secret|private value|passwordHash|sessionId|"detail"/u);
});

test('shared audit list and export provide display labels alongside action codes', async () => {
  const records = [{ ...current, action: 'inventory.import' }, { ...older, action: 'legacy.inventory_recount' }];
  const list = await auditRequest('', async () => ({ rows: [{ total: '2', records }] }));
  const exported = await auditRequest('mode=export', async () => ({ rows: records }));
  for (const result of [list, exported]) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map(({ action, actionLabel, summary }) => ({ action, actionLabel, summary })), [
      { action: 'inventory.import', actionLabel: '批量导入库存', summary: '批量导入库存' },
      { action: 'legacy.inventory_recount', actionLabel: undefined, summary: '' },
    ]);
  }
});

test('shared audit list and export reject other roles before reading the database', async () => {
  for (const role of ['inventory', 'member', 'viewer']) {
    for (const [query, path] of [['', '/api/audit-logs'], ['mode=export', '/api/shared/audit-logs']]) {
      const result = await auditRequest(query, () => assert.fail('Unauthorized read'), { role, path });
      assert.equal(result.status, 403);
    }
  }
});

test('shared audit validates dates, filter input, and bigint cursor before querying', () => {
  const invalidDate = new URLSearchParams({ from: '2026-02-31T00:00:00.000Z' });
  const oversizedCursor = encodeRecordCursor({ occurredAt, id: '9223372036854775808' });
  const invalidDateCursor = encodeRecordCursor({ occurredAt: '2026-02-30T00:00:00.123456Z', id: '2' });
  for (const params of [invalidDate, ...['actor=bad', 'pageSize=0', 'type=unknown', 'q=%00', `cursor=${oversizedCursor}`, `cursor=${invalidDateCursor}`].map(input => new URLSearchParams(input))]) {
    assert.throws(() => postgresAuditPageOptions(params), { statusCode: 400 });
  }
  const valid = postgresAuditPageOptions(new URLSearchParams({ from: '2024-02-29T12:30:15.123456+08:00' }));
  assert.equal(valid.from, '2024-02-29T12:30:15.123456+08:00');
});

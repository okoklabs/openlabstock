import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { decodeMigration, migrationEncoding, serializeMigration } from '../src/server/warehouse-migration.mjs';
import { createPairingReview, getWarehouseBaseline } from '../src/server/warehouse-sync.mjs';
import { compareHistory, historyEvidence, historyReviewLimit } from '../packages/contracts/src/warehouse/history.mjs';

test('日常下发、普通配对及其他设备不能触发逐笔历史核对', () => {
  const config = { warehouseId: 'w', deviceId: 'd' };
  let calls = 0;
  const view = { warehouseSync: {
    readBaseline: () => ({}), historyProof: () => 'proof',
    historyEvidence() { calls++; return { historyProof: 'proof', historyIndex: [], internal: 'hidden' }; },
  } };
  const read = options => getWarehouseBaseline(view, config, new URLSearchParams({ ...config, ...options }));
  const full = { initialize: '1', history: '1', historyIndex: '1' };
  assert.equal(read({ historyIndex: '1', history: '1' }).historyIndex, undefined);
  assert.equal(read({ initialize: '1', history: '1' }).historyIndex, undefined);
  assert.throws(() => read({ ...full, deviceId: 'other' }), { statusCode: 403 });
  assert.equal(calls, 0);
  const result = read(full);
  assert.equal(calls, 1);
  assert.deepEqual(result.historyIndex, []);
  assert.equal(result.internal, undefined);
});

test('逐笔核对区分两端独有、同号不同内容和不同类型，不暴露服务器流水', () => {
  const row = (id, quantity = 1) => ({ id, quantity, material_name: '试管', type: 'in', unit: '盒',
    occurred_at: '2026-01-01T00:00:00.000Z', user_name: 'private', note: 'hidden' });
  const remote = table => table === 'transactions' ? [row('a'), row('b'), row('c')] : [];
  const local = table => table === 'transactions'
    ? [Object.fromEntries(Object.entries(row('a')).reverse()), row('b', 2), row('d')]
    : [{ ...row('c'), event_type: 'use' }];
  const evidence = historyEvidence(remote, true);
  assert.deepEqual(historyEvidence(remote), { historyProof: evidence.historyProof });
  assert.doesNotMatch(JSON.stringify(evidence), /private|hidden|试管/);
  const review = compareHistory(local, evidence.historyIndex);
  assert.deepEqual([review.same, review.onlyLocal, review.onlyRemote, review.changed], [1, 2, 1, 1]);
  assert.deepEqual(review.examples.map(row => row.kind), ['changed', 'onlyLocal', 'onlyLocal']);
  assert.doesNotMatch(JSON.stringify(review), /private|hidden|user_name|note/);
  for (const invalid of [undefined, {}, ['invalid'], [evidence.historyIndex[0], evidence.historyIndex[0]]]) {
    assert.equal(compareHistory(local, invalid).state, 'unavailable');
  }
  assert.equal(compareHistory(local, null).state, 'limit');
  assert.equal(compareHistory(() => Array(historyReviewLimit + 1).fill(row('a')), []).state, 'limit');
});

test('差异清单只允许原会话翻页，换清单和超时后不能继续读', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const review = createPairingReview();
  const examples = Array.from({ length: 1001 }, (_, i) => ({ name: 'item-' + i }));
  examples[1000].remoteName = 'New Name';
  const first = review.preview({ examples, ledger: { state: 'ready', examples: examples.slice(0, 6) } }, 'owner-a');
  assert.notEqual(first.ledger.reviewId, first.reviewId);
  assert.equal(first.ledger.examples.length, 5);
  const second = { reviewId: first.ledger.reviewId, page: 2, query: '' };
  assert.equal(review.page(second, 'owner-a').examples.length, 1);
  assert.throws(() => review.page(second, 'owner-b'), { statusCode: 409 });
  assert.equal(first.examples.length, 5);
  const request = { reviewId: first.reviewId, page: 201, query: '' };
  assert.deepEqual(review.page(request, 'owner-a').examples, [examples[1000]]);
  assert.throws(() => review.page(request, 'owner-b'), { statusCode: 409 });
  assert.throws(() => review.page({ ...request, page: 202 }, 'owner-a'), { statusCode: 400 });
  assert.equal(review.page({ ...request, page: 1, query: 'new name' }, 'owner-a').total, 1);
  const replacement = review.preview({ examples }, 'owner-a');
  assert.throws(() => review.page(request, 'owner-a'), { statusCode: 409 });
  t.mock.timers.tick(600001);
  assert.throws(() => review.page({ ...request, reviewId: replacement.reviewId }, 'owner-a'), { statusCode: 409 });
});

test('迁入按 UTF-8 字节数预检，旧服务器只允许小请求', () => {
  const snapshot = { note: '试管' };
  const data = JSON.stringify(snapshot);
  const bytes = Buffer.byteLength(data);
  assert.equal(serializeMigration(snapshot, undefined, bytes), data);
  assert.throws(() => serializeMigration(snapshot, undefined, bytes - 1), { statusCode: 413 });
  assert.equal(serializeMigration(snapshot, migrationEncoding, bytes - 1), data);
});

test('迁入拒绝破损压缩包、无效 JSON 和超过解压限制的内容', async () => {
  const snapshot = { note: '批次'.repeat(4096) };
  const data = JSON.stringify(snapshot);
  const compressed = gzipSync(data);
  const bytes = Buffer.byteLength(data);
  assert.deepEqual(await decodeMigration(compressed, bytes), snapshot);
  await assert.rejects(decodeMigration(compressed, bytes - 1), { statusCode: 413 });
  await assert.rejects(decodeMigration(compressed.subarray(0, -2)), { statusCode: 400 });
  await assert.rejects(decodeMigration(gzipSync('bad JSON')), { statusCode: 400 });
});

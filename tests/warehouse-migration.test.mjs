import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { decodeMigration, migrationEncoding, serializeMigration } from '../src/server/warehouse-migration.mjs';
import { createPairingReview } from '../src/server/warehouse-sync.mjs';

test('差异清单只允许原会话翻页，换清单和超时后不能继续读', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const review = createPairingReview();
  const examples = Array.from({ length: 1001 }, (_, i) => ({ name: 'item-' + i }));
  examples[1000].remoteName = 'New Name';
  const first = review.preview({ examples }, 'owner-a');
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

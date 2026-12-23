import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { listenForTest } from '../scripts/test-http-port.mjs';
import test from 'node:test';
import fc from 'fast-check';
import { createWarehouseScheduler } from '../src/server/warehouse-scheduler.mjs';
import { pullWarehouseBaseline, queueWarehouseOperation, queueWarehouseRegistration, receiveWarehouseOperation, retryWarehouseConflict, uploadWarehouseHead } from '../src/server/warehouse-sync.mjs';

const terminal = () => ({ mode: 'terminal', warehouseId: 'a', deviceId: 'desk', destination: 'http://127.0.0.1/' });

test('explicit quantity-only scope rejects new unit movements but leaves ordinary and standalone registrations available', () => {
  const queued = [];
  const user = { id: randomUUID(), groupId: randomUUID() };
  const view = { warehouseSync: {
    head: () => null, isLocalSetupOwner: () => false, inventoryUnitSync: () => false,
    enqueue: operation => queued.push(operation),
  } };
  const now = new Date().toISOString();
  const material = { id: randomUUID(), kind: 'material', quantity: 1 };
  const unit = { id: randomUUID(), kind: 'unit', quantity: 1 };
  const queue = (lines, config = terminal()) => queueWarehouseOperation(view, config, user, { lines }, now, []);
  queue([material]);
  queueWarehouseRegistration(view, terminal(), user, { kind: 'quantity', id: material.id, input: { quantity: 1 } }, now, randomUUID());
  assert.equal(queued.length, 2);
  assert.throws(() => queue([material, unit]), { statusCode: 409 });
  for (const operation of ['in', 'out', 'use']) {
    assert.throws(() => queueWarehouseRegistration(view, terminal(), user,
      { kind: 'unit', id: unit.id, input: { operation, quantity: 1 } }, now, randomUUID()), { statusCode: 409 });
  }
  assert.equal(queue([unit], null), undefined);
  assert.equal(queued.length, 2);
});

test('older receiver receipts reject extra decimals before changing the pending review', () => {
  const operationId = randomUUID();
  const head = { state: 'conflict', operationId, result: '{}',
    payload: JSON.stringify({ registration: { kind: 'quantity', id: randomUUID(), input: { quantity: 1 } } }) };
  const writes = [];
  const view = { readGroup: () => null, warehouseSync: {
    head: () => head, canReviewAdjustments: () => true, canReviewDecimals: () => false,
    saveReview: (_, attempt, review) => writes.push([attempt, review.quantity]),
    retryConflict: () => writes.push('retry'),
  } };
  const retry = (quantity) => retryWarehouseConflict(view, terminal(),
    { operationId, attempt: 0, note: '复核', action: 'reduce', quantity },
    { id: randomUUID(), name: '复核人' }, () => {});
  assert.throws(() => retry(0.0002), { statusCode: 400 });
  assert.deepEqual(writes, []);
  retry(0.125);
  assert.deepEqual(writes, [[1, 0.125], 'retry']);
});

test('busy receiver delays both directions, respects its clock and never acknowledges an unsent row', async t => {
  const calls = [];
  const receiver = createServer((request, response) => {
    calls.push(request.method);
    request.resume();
    response.writeHead(request.method === 'POST' ? 429 : 503, {
      Date: 'Thu, 01 Jan 1970 00:00:00 GMT',
      'Retry-After': request.method === 'POST' ? '120' : 'Thu, 01 Jan 1970 00:01:30 GMT',
    });
    response.end('busy');
  });
  const port = await listenForTest(receiver);
  t.after(() => receiver.close());
  const config = { ...terminal(), destination: 'http://127.0.0.1:' + port + '/' };
  let time = 0;
  let pending = false;
  const view = { warehouseSync: {
    lastOperation: () => '', baselineRevision: () => '', needsMemberDirectoryRefresh: () => false,
    head: () => pending ? { operationId: 'a', state: 'pending', payload: '{}' } : null,
  } };
  const worker = createWarehouseScheduler({
    now: () => time, random: () => 0,
    upload: (v, c) => uploadWarehouseHead(v, c, assert.fail),
    pull: (v, c) => pullWarehouseBaseline(v, c, assert.fail),
  });
  const tick = () => worker.tick(view, config);
  await tick();
  assert.deepEqual(worker.snapshot(), { connection: 'serverBusy', retryInSeconds: 90 });
  pending = true;
  time = 89999;
  await tick();
  assert.deepEqual(calls, ['GET']);
  time++;
  await tick();
  assert.equal(worker.snapshot().retryInSeconds, 120);
  time += 119999;
  await tick();
  assert.deepEqual(calls, ['GET', 'POST']);
  worker.resume();
  await tick();
  assert.deepEqual(calls, ['GET', 'POST', 'POST']);
});

test('retry hints are bounded, staggered and cannot bypass local delays or authentication pauses', async t => {
  const view = { warehouseSync: { head: () => ({ state: 'pending', payload: '{}' }) } };
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  for (const [status, hint, expected] of [
    [429, '12', 15], [503, '9999999999999', 900], [503, '0', 2],
    [429, '-1', 2], [503, '0.5', 2], [503, 'not a date', 2],
    [503, 'Thu, 01 Jan 1970 00:00:00 GMT', 2], [403, '300', null], [409, '300', 60],
  ]) {
    response = new Response('busy', { status, headers: { 'Retry-After': hint } });
    const worker = createWarehouseScheduler({ now: () => 0, random: () => 0.5, upload: uploadWarehouseHead });
    await worker.tick(view, terminal());
    assert.equal(worker.snapshot().retryInSeconds, expected, hint);
    assert.equal(response.bodyUsed, true);
  }
});

test('manual resume during a slow rejection does not stall or overlap the next upload', async () => {
  const config = terminal();
  const view = { warehouseSync: { head: () => ({ state: 'pending' }) } };
  const delayed = Promise.withResolvers();
  let calls = 0;
  const worker = createWarehouseScheduler({ upload: () => ++calls === 1 ? delayed.promise : 'online' });
  const first = worker.tick(view, config);
  worker.resume();
  assert.equal(worker.tick(view, config), first);
  delayed.resolve('unauthorized');
  await first;
  await worker.tick(view, config);
  assert.equal(calls, 2);
  assert.deepEqual(worker.snapshot(), { connection: 'online', retryInSeconds: null });
});

test('one worker, capped exponential cooldown, immediate pull after upload and reset on recovery', async () => {
  let time = 0;
  let state = 'pending';
  let result = 'unreachable';
  const calls = [];
  const config = terminal();
  const view = { warehouseSync: { head: () => ({ state }) } };
  const worker = createWarehouseScheduler({ now: () => time, random: () => 0.5,
    upload: () => { calls.push('upload'); return result; }, pull: () => { calls.push('pull'); return result; } });
  const tick = () => worker.tick(view, config);
  for (const delay of [1500, 3000, 6000, 12000, 24000, 45000, 45000]) {
    const count = calls.length;
    const first = tick();
    assert.equal(first, tick());
    assert.equal(first, worker.drain());
    await first;
    assert.deepEqual(worker.snapshot(), { connection: 'unreachable', retryInSeconds: Math.ceil(delay / 1000) });
    time += delay - 1;
    assert.equal(worker.snapshot().retryInSeconds, 1);
    await tick();
    assert.equal(calls.length, count + 1);
    time++;
  }
  result = 'online';
  await tick();
  state = 'conflict';
  await tick();
  await tick();
  assert.deepEqual(calls.slice(-2), ['upload', 'pull']);
  state = 'pending';
  result = 'unreachable';
  await tick();
  time += 1500;
  await tick();
  assert.deepEqual(calls.slice(-2), ['upload', 'upload']);
});

test('HTTP failures do not acknowledge rows; pairing rejection pauses both directions until resume', async (t) => {
  const config = terminal();
  const view = { warehouseSync: {
    head: () => ({ state: 'pending', payload: '{}' }), lastOperation: () => '', baselineRevision: () => '',
    needsMemberDirectoryRefresh: () => false,
  } };
  let status;
  const http = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }));
  for (const [code, expected] of [[200, 'attention'], [408, 'unreachable'], [429, 'serverBusy'], [503, 'serverBusy'], [409, 'attention'],
    [401, 'unauthorized'], [403, 'unauthorized']]) {
    status = code;
    for (const send of [uploadWarehouseHead, pullWarehouseBaseline]) assert.equal(await send(view, config, assert.fail), expected);
  }
  let time = 0;
  const worker = createWarehouseScheduler({ now: () => time, upload: uploadWarehouseHead, pull: pullWarehouseBaseline });
  await worker.tick(view, config);
  assert.deepEqual(worker.snapshot(), { connection: 'unauthorized', retryInSeconds: null });
  const calls = http.mock.callCount();
  time += 86400000;
  view.warehouseSync.head = () => null;
  await worker.tick(view, config);
  assert.equal(http.mock.callCount(), calls);
  worker.resume();
  assert.deepEqual(worker.snapshot(), { connection: 'checking', retryInSeconds: null });
  await worker.tick(view, config);
  assert.equal(http.mock.callCount(), calls + 1);
});

test('a durable backlog drains in bounded bursts and stops at maintenance', async () => {
  const config = terminal();
  const heads = Array.from({ length: 12 }, (_, index) => ({ state: 'pending', operationId: `op-${index}` }));
  let calls = 0;
  let allowed = true;
  const view = { warehouseSync: { head: () => heads[0] } };
  const worker = createWarehouseScheduler({
    canRun: () => allowed,
    upload: async () => {
      calls += 1;
      heads.shift();
      if (calls === 3) allowed = false;
      return 'online';
    },
    pull: async () => 'online',
  });
  await worker.tick(view, config);
  assert.equal(calls, 3);
  assert.equal(heads.length, 9);
  assert.equal(worker.snapshot().connection, 'online');
  await worker.tick(view, config);
  assert.equal(calls, 3);
  allowed = true;
  await worker.tick(view, config);
  assert.equal(calls, 11);
  assert.equal(heads.length, 1);
  await worker.tick(view, config);
  assert.equal(calls, 12);
  assert.equal(heads.length, 0);
});

test('a committed upload resets backoff within a burst, and a conflict stops the queue', async () => {
  let time = 0;
  const queue = ['a', 'b', 'c'].map((operationId) => ({ operationId, state: 'pending' }));
  const view = { warehouseSync: { head: () => queue[0] } };
  const calls = [];
  const worker = createWarehouseScheduler({
    now: () => time, random: () => 0,
    upload: () => {
      calls.push(queue[0].operationId);
      if (calls.length === 1 || calls.length === 3) return 'serverBusy';
      if (calls.length === 2) queue.shift();
      else queue[0].state = 'conflict';
      return 'online';
    },
  });
  const tick = () => worker.tick(view, terminal());
  await tick();
  time += 1000;
  await tick();
  assert.deepEqual(calls, ['a', 'a', 'b']);
  assert.equal(worker.snapshot().retryInSeconds, 1);
  time += 1000;
  await tick();
  assert.deepEqual(calls, ['a', 'a', 'b', 'b']);
  assert.equal(queue[0].state, 'conflict');
});

test('invalid conflict balances keep the upload pending until a matching receipt arrives', async (t) => {
  const config = terminal();
  const id = randomUUID();
  const operationId = randomUUID();
  const payload = { operationId, registration: { kind: 'quantity', id, input: { type: 'out', quantity: 2 } } };
  const head = { state: 'pending', operationId, payload: JSON.stringify(payload) };
  const view = { warehouseSync: { head: () => head } };
  const receipt = { operationId, warehouseId: config.warehouseId, deviceId: config.deviceId,
    state: 'conflict', reason: '库存不足', processedAt: new Date().toISOString(), balances: [null] };
  t.mock.method(globalThis, 'fetch', async () => Response.json(receipt));
  const acknowledge = t.mock.fn();
  assert.equal(await uploadWarehouseHead(view, config, acknowledge), 'attention');
  assert.equal(acknowledge.mock.callCount(), 0);
  receipt.balances = [{ id, quantity: 0 }];
  assert.equal(await uploadWarehouseHead(view, config, acknowledge), 'online');
  assert.equal(acknowledge.mock.callCount(), 1);
});

test('random network failures and lost or malformed receipts leave each operation applied exactly once', async (t) => {
  let exchange;
  t.mock.method(globalThis, 'fetch', (_, options) => exchange(JSON.parse(options.body)));
  const faults = fc.array(fc.constantFrom('offline', 'limited', 'lost', 'invalid', 'wrongDevice'), { maxLength: 10 });
  const operations = fc.array(fc.record({ quantity: fc.integer({ min: 1, max: 100 }), faults }), { minLength: 1, maxLength: 8 });
  await fc.assert(fc.asyncProperty(operations, async (steps) => {
    const config = terminal();
    const receipts = new Map();
    const groupId = randomUUID();
    let stock = 1000;
    let head;
    const view = { readActiveUser: () => ({ groupId }), warehouseSync: {
      head: () => head,
      findReceipt: (_, id) => receipts.get(id),
      saveReceipt: (_, id, inputHash, result) => receipts.set(id, { inputHash, result }),
      applyBatch: (run) => run(),
    } };
    let expected = stock;
    for (const { quantity, faults } of steps) {
      const operationId = randomUUID();
      const payload = { operationId, groupId, memberId: randomUUID(), occurredAt: new Date().toISOString(),
        warehouseId: config.warehouseId, deviceId: config.deviceId,
        registration: { kind: 'quantity', id: randomUUID(), input: { type: 'out', quantity } } };
      head = { state: 'pending', operationId, payload: JSON.stringify(payload) };
      for (const fault of [...faults, 'ok']) {
        exchange = async (body) => {
          if (fault === 'offline') throw new Error('offline');
          if (fault === 'limited') return new Response(null, { status: 429 });
          const result = await receiveWarehouseOperation(view, config, body, assert.fail, (_, actor, registration) => {
            stock -= registration.input.quantity;
            return { recordId: randomUUID() };
          });
          if (fault === 'lost') throw new Error('lost response');
          if (fault === 'invalid') return Response.json({ ...result, recordIds: [null] });
          if (fault === 'wrongDevice') return Response.json({ ...result, deviceId: 'other' });
          return Response.json(result);
        };
        const status = await uploadWarehouseHead(view, config, () => { head = null; });
        assert.equal(status === 'online', fault === 'ok');
        assert.equal(head === null, fault === 'ok');
        assert.equal(stock, expected - (receipts.has(operationId) ? quantity : 0));
      }
      expected -= quantity;
      assert.equal(stock, expected);
    }
    assert.equal(receipts.size, steps.length);
  }), { numRuns: 100 });
});

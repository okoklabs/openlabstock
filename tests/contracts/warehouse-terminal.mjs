import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startPackagedServer, stopChild, waitForHealth } from '../../scripts/packaged-server.mjs';
import { freePort, listenForTest } from '../../scripts/test-http-port.mjs';
import { warehousePairingCode, warehouseSyncBaselinePath, warehouseSyncReceivePath,
  warehouseSyncResolvePath, warehouseSyncSettingsPath } from '../../src/server/warehouse-sync.mjs';

// A real SQLite terminal talks only to the fixture's device interface. No
// production URLs, host credentials or assumptions about the receiver's DB.
export async function withTerminal(warehouse, run) {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'ols-contract-terminal-'));
  const password = randomUUID();
  let processHandle, origin, owner, failure;
  const link = { offline: false, dropNextApplied: false, receipts: [] };
  const relay = createServer(async (req, res) => {
    if (link.offline) return res.destroy();
    try {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      const upload = [warehouseSyncReceivePath, warehouseSyncResolvePath].includes(path);
      const login = path === '/api/warehouse-sync/member-login';
      assert.ok(upload || login ? req.method === 'POST' : req.method === 'GET' && path === warehouseSyncBaselinePath);
      const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      assert.ok(token && token === warehouse.pairing.token, 'Terminal did not supply the paired device credential');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = upload || login ? JSON.parse(Buffer.concat(chunks)) : undefined;
      const reply = await warehouse.deviceRequest(req.url, { method: req.method, token, body });
      if (upload && reply.status === 200) {
        link.receipts.push(reply.body);
        if (link.dropNextApplied && reply.body.state === 'applied') {
          link.dropNextApplied = false;
          link.offline = true;
          return res.destroy();
        }
      }
      res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply.body));
    } catch (error) {
      failure ??= error;
      res.destroy();
    }
  });

  async function request(path, body, cookie = owner, expected = 200) {
    if (failure) throw failure;
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(8000), redirect: 'error',
      headers: { 'Content-Type': 'application/json', Cookie: cookie ?? '', 'X-Request-Id': randomUUID() },
      body: body && JSON.stringify(body),
    });
    const data = await response.json();
    if (failure) throw failure;
    assert.equal(response.status, expected, path + ' returned ' + response.status);
    if (path !== '/api/login') return data;
    const session = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(session);
    return session;
  }

  async function restart() {
    if (processHandle) await stopChild(processHandle);
    const port = await freePort();
    origin = 'http://127.0.0.1:' + port;
    const started = startPackagedServer({ temporaryRoot, port, password, warehouse: true,
      applicationRoot: fileURLToPath(new URL('../../', import.meta.url)), dataDir: join(temporaryRoot, 'data') });
    processHandle = started.child;
    await waitForHealth(origin, processHandle, started.output);
    owner = await request('/api/login', { username: 'admin', password }, '');
  }

  async function until(label, check) {
    const deadline = Date.now() + 15000;
    do {
      if (failure) throw failure;
      const result = await check();
      if (result) return result;
      await delay(100);
    } while (Date.now() < deadline);
    assert.fail('Terminal did not reach: ' + label);
  }

  try {
    const port = await listenForTest(relay);
    await restart();
    const code = warehousePairingCode(warehouse.pairing, 'http://127.0.0.1:' + port);
    const { confirmation } = await request(warehouseSyncSettingsPath, { action: 'test', code });
    await request(warehouseSyncSettingsPath, { action: 'pair', code, confirmation });
    await run({ request, restart, link, until, status: () => request('/api/warehouse/sync-status') });
    if (failure) throw failure;
  } finally {
    if (processHandle) await stopChild(processHandle);
    relay.closeAllConnections();
    await new Promise(resolve => relay.close(resolve));
    await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 3 });
  }
}

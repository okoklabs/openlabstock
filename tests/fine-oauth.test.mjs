import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let dataDir;
let app;
let auth;
let appOrigin;
let authOrigin;

async function freePort() {
  const server = createNetServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startApp() {
  const appPort = await freePort();
  appOrigin = `http://127.0.0.1:${appPort}`;
  app = spawn(process.execPath, ['server.mjs'], {
    cwd: rootDir,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATA_DIR: dataDir,
      PORT: String(appPort),
      HOST: '127.0.0.1',
      COOKIE_SECURE: '1',
      TRUST_PROXY: '1',
      FINE_LAB_OAUTH_CLIENT_ID: 'lab-client-test',
      FINE_OAUTH_ORIGIN: authOrigin,
      FINE_LAB_OAUTH_REDIRECT_URI: 'https://auth.okklab.com/auth/fine/callback',
      FINE_OAUTH_COOKIE_DOMAIN: '.okklab.com',
      SUPABASE_INTERNAL_URL: authOrigin,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`${appOrigin}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('OAuth test server did not start');
}

async function stopApp() {
  if (!app || app.exitCode !== null) return;
  const exited = new Promise((resolve) => app.once('exit', resolve));
  app.kill();
  await exited;
}

function setCookies(response) {
  const values = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : String(response.headers.get('set-cookie') ?? '').split(/,(?=[^;=]+=[^;]+)/u);
  return values.map((value) => value.split(';', 1)[0]).join('; ');
}

function cookieValue(cookieHeader, name) {
  const value = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return value?.slice(name.length + 1) ?? '';
}

before(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-fine-oauth-'));
  const authPort = await freePort();
  authOrigin = `http://127.0.0.1:${authPort}`;
  auth = createHttpServer((request, response) => {
    if (request.url?.startsWith('/auth/v1/oauth/token') && request.method === 'POST') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ access_token: 'access-test', refresh_token: 'refresh-test', token_type: 'bearer' }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve, reject) => auth.once('error', reject).listen(authPort, '127.0.0.1', resolve));
  await startApp();
});

after(async () => {
  await stopApp();
  if (auth) await new Promise((resolve) => auth.close(resolve));
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

test('OAuth callback preserves the originating team host and exchanges PKCE code', async () => {
  const start = await fetch(`${appOrigin}/auth/fine/start?next=${encodeURIComponent('https://physics.okklab.com/workbench')}`, {
    redirect: 'manual',
    headers: { Host: 'physics.okklab.com', 'X-Forwarded-Proto': 'https' },
  });
  assert.equal(start.status, 303);
  const stateCookie = setCookies(start);
  const authorize = new URL(start.headers.get('location'));
  assert.equal(authorize.searchParams.get('client_id'), 'lab-client-test');
  assert.equal(authorize.searchParams.get('redirect_uri'), 'https://auth.okklab.com/auth/fine/callback');
  assert.match(authorize.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/u);
  const nextCookie = decodeURIComponent(cookieValue(stateCookie, 'labstock_fine_next'));
  assert.equal(nextCookie, 'https://physics.okklab.com/workbench');
  const state = authorize.searchParams.get('state');
  assert.match(state ?? '', /^[A-Za-z0-9_-]{43}$/u);
  const callback = await fetch(`${appOrigin}/auth/fine/callback?state=${state}&code=oauth-code`, {
    redirect: 'manual',
    headers: { Host: 'auth.okklab.com', Cookie: stateCookie, 'X-Forwarded-Proto': 'https' },
  });
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get('location'), 'https://physics.okklab.com/workbench');
  assert.match(callback.headers.get('set-cookie') ?? '', /labstock_fine_access=access-test/);
});

test('OAuth start rejects an external next target', async () => {
  const start = await fetch(`${appOrigin}/auth/fine/start?next=${encodeURIComponent('https://evil.example/phish')}`, {
    redirect: 'manual',
    headers: { Host: 'physics.okklab.com', 'X-Forwarded-Proto': 'https' },
  });
  assert.equal(start.status, 303);
  const cookies = setCookies(start);
  assert.equal(decodeURIComponent(cookieValue(cookies, 'labstock_fine_next')), '/');
});

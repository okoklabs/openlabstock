import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const requestTimeoutMs = 10_000;

export async function fetchForTest(url, options = {}, timeoutMs = requestTimeoutMs) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new Error(`${options.method ?? 'GET'} ${url} failed: ${error.message}`, { cause: error });
  }
}

export async function request(pathname, { method = 'GET', body, session, origin, requestHeaders = {} } = {}) {
  const response = await fetchForTest(`${origin}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(session?.cookie ? { Cookie: session.cookie } : {}),
      ...requestHeaders,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = response.headers.get('set-cookie');
  if (session && setCookie) session.cookie = setCookie.split(';')[0];
  const payload = await response.json();
  return { response, payload };
}

export async function login(username, password, origin) {
  const session = { cookie: '' };
  const result = await request('/api/login', { method: 'POST', body: { username, password }, session, origin });
  assert.equal(result.response.status, 200, JSON.stringify(result.payload));
  return session;
}

export async function startServer(origin, serverDataDir, extraEnv = {}, nodeArgs = []) {
  const port = new URL(origin).port;
  const processHandle = spawn(process.execPath, [...nodeArgs, 'server.mjs'], {
    cwd: rootDir,
    env: {
      ...process.env,
      DATA_DIR: serverDataDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      SQLITE_BUSY_TIMEOUT_MS: '2000',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let listening = false;
  processHandle.stdout.on('data', (chunk) => {
    output = (output + chunk).slice(-4000);
    listening ||= output.includes(`OpenLabStock is running at ${origin}`);
  });
  processHandle.stderr.on('data', (chunk) => { output = (output + chunk).slice(-4000); });
  processHandle.on('error', (error) => { output = (output + error.message).slice(-4000); });
  let lastError;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (!processHandle.pid || processHandle.exitCode !== null || processHandle.signalCode !== null) break;
    if (listening) {
      try {
        const response = await fetchForTest(`${origin}/api/health`, {}, 1_000);
        await response.arrayBuffer();
        if (response.ok) return processHandle;
      } catch (error) {
        lastError = error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stopServer(processHandle);
  throw new Error(`测试服务器未启动 ${origin}${output ? `\n${output}` : ''}`, {
    cause: lastError?.cause?.cause ?? lastError,
  });
}

export async function stopServer(processHandle) {
  if (!processHandle?.pid || processHandle.exitCode !== null || processHandle.signalCode !== null) return;
  const exited = new Promise((resolve) => processHandle.once('exit', resolve));
  processHandle.kill();
  await exited;
}

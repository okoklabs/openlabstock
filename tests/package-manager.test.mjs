import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePackageManager } from '../scripts/package-manager.mjs';

test('package manager prefers the repository-pinned Corepack version', () => {
  const corepack = process.platform === 'win32'
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'corepack', 'pnpm', '--version'], { stdio: 'ignore' })
    : spawnSync('corepack', ['pnpm', '--version'], { stdio: 'ignore' });
  if (corepack.error || corepack.status !== 0) {
    test.skip('Corepack is unavailable in this environment');
    return;
  }
  const resolved = resolvePackageManager();
  if (process.env.npm_execpath) {
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.prefix, [process.env.npm_execpath]);
    return;
  }
  if (process.platform === 'win32') {
    assert.equal(resolved.command.toLowerCase(), (process.env.ComSpec || 'cmd.exe').toLowerCase());
    assert.deepEqual(resolved.prefix.slice(-2), ['corepack', 'pnpm']);
  } else {
    assert.equal(resolved.command, 'corepack');
    assert.deepEqual(resolved.prefix, ['pnpm']);
  }
});

test('nested package scripts do not require a globally exposed pnpm command', () => {
  const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const metadata = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  for (const name of ['dev', 'preview', 'test:e2e:standalone', 'verify:quick']) {
    assert.doesNotMatch(String(metadata.scripts?.[name] ?? ''), /\bpnpm\b/);
  }
});

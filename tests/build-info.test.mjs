import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBuildInfo, withBuildCapabilities } from '../src/server/build-info.mjs';

test('build info exposes safe provenance and self-hosted capabilities', () => {
  const info = createBuildInfo({
    appVersion: '2026.12.11-r8',
    sourceCommit: 'ABCDEF1234567',
    coreVersion: '0.1.0',
    contractsVersion: '0.1.0',
    capabilities: { warehouseTerminal: true },
  });

  assert.deepEqual(info, {
    format: 1,
    product: 'openlabstock',
    appVersion: '2026.12.11-r8',
    sourceCommit: 'abcdef1234567',
    packages: { core: '0.1.0', contracts: '0.1.0' },
    deployment: { mode: 'self-hosted', auth: 'local', storage: 'sqlite' },
    capabilities: {
      manualInventory: true,
      qrIdentification: true,
      warehouseTerminal: true,
      warehouseSync: false,
      backupRestore: true,
    },
  });
});

test('invalid source commit is omitted instead of leaking arbitrary environment text', () => {
  const info = createBuildInfo({ sourceCommit: 'private-hostname or token' });
  assert.equal(info.sourceCommit, '');
});

test('runtime capabilities can be updated without changing build provenance', () => {
  const base = createBuildInfo({ appVersion: '2026.12.11-r8', sourceCommit: '1234567' });
  const updated = withBuildCapabilities(base, { warehouseSync: true });
  assert.equal(updated.appVersion, base.appVersion);
  assert.equal(updated.sourceCommit, base.sourceCommit);
  assert.equal(updated.capabilities.warehouseSync, true);
  assert.equal(base.capabilities.warehouseSync, false);
});

test('packaged build info reads the bundled source commit when no environment override exists', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-build-info-'));
  try {
    const modulePath = path.join(root, 'build-info.mjs');
    const sourceModule = fileURLToPath(new URL('../src/server/build-info.mjs', import.meta.url));
    copyFileSync(sourceModule, modulePath);
    writeFileSync(path.join(root, 'release-provenance.json'), JSON.stringify({ sourceCommit: 'A'.repeat(40) }));
    const isolatedModule = await import(`${pathToFileURL(modulePath).href}?test=${crypto.randomUUID()}`);
    assert.equal(isolatedModule.createBuildInfo().sourceCommit, 'a'.repeat(40));
    assert.equal(isolatedModule.createBuildInfo({ sourceCommit: 'b'.repeat(40) }).sourceCommit, 'b'.repeat(40));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

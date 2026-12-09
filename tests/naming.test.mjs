import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkRepositoryNaming, validateApplicationVersion, validateOutputNamespaces, validatePwaNaming } from '../scripts/check-naming.mjs';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('application version uses the canonical calendar release identity', () => {
  const releaseDay = new Date(2026, 8, 19, 12, 0, 0);
  assert.deepEqual(validateApplicationVersion('2026.9.19-r1', releaseDay), {
    releaseTag: '20260919-r1',
    archiveName: 'OpenLabStock-production-20260919-r1.tar.gz',
    manifestName: 'OpenLabStock-production-20260919-r1.manifest.txt',
  });
  assert.doesNotThrow(() => validateApplicationVersion('2026.9.20-r1', releaseDay), 'one day accommodates CI and maintainer timezone boundaries');
  assert.throws(() => validateApplicationVersion('2026.9.21-r1', releaseDay), /more than one calendar day later/);
  assert.throws(() => validateApplicationVersion('r56', releaseDay), /YYYY\.M\.D-rN/);
  assert.throws(() => validateApplicationVersion('2026.9.19-r01', releaseDay), /YYYY\.M\.D-rN/);
});

test('PWA naming rejects release-number caches and legacy public icon names', () => {
  const result = validatePwaNaming({
    manifest: { icons: [] },
    workerSource: "const CACHE_NAME = 'openlabstock-pwa-assets-2026.9.19-r1';\n'/icons/labstock-192-v1.png'",
    pageSource: '/icons/labstock-512-v1.png',
    readmeSources: ['labstock-192-v1.png'],
    generatorSource: 'labstock-512-v1.png',
    iconFiles: ['labstock-192-v1.png'],
  });
  assert.ok(result.failures.some((failure) => failure.includes('CACHE_NAME')));
  assert.ok(result.failures.some((failure) => failure.includes('legacy')));
});

test('generated artifacts use separate purpose-specific directories', () => {
  const valid = validateOutputNamespaces({
    releaseSource: "const directory = path.resolve(rootDir, '..', 'openlabstock-releases');",
    handoffSource: "const DEFAULT_OUTPUT_DIR = 'openlabstock-handoffs';",
    publicPublishSource: "const output = path.resolve(rootDir, '..', 'openlabstock-public-snapshots');",
    websitePackageSource: "const output = path.resolve(rootDir, '..', 'openlabstock-website-releases');",
    namingDocSource: 'openlabstock-releases/ openlabstock-handoffs/ openlabstock-public-snapshots/ openlabstock-website-releases/',
  });
  assert.deepEqual(valid, { failures: [], directories: 4 });

  const invalid = validateOutputNamespaces({
    releaseSource: '',
    handoffSource: "const DEFAULT_OUTPUT_DIR = 'openlabstock-backups';",
    publicPublishSource: "const output = 'openlabstock-backups';",
    websitePackageSource: '',
    namingDocSource: '',
  });
  assert.ok(invalid.failures.some((failure) => failure.includes('ambiguous openlabstock-backups')));
  assert.ok(invalid.failures.some((failure) => failure.includes('openlabstock-releases')));
  assert.ok(invalid.failures.some((failure) => failure.includes('website package')));
});

test('current repository satisfies the naming contract', () => {
  const result = checkRepositoryNaming(rootDir);
  const metadata = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  assert.equal(result.version, metadata.version);
  assert.match(result.releaseTag, /^\d{8}-r[1-9]\d*$/);
  assert.equal(result.cacheName, 'openlabstock-pwa-assets-v2');
  assert.equal(result.iconFiles, 4);
  assert.equal(result.outputNamespaces, 4);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { downloadPages, updateDownloads, verifyDownloads } from '../scripts/download-links.mjs';
import { checkRepositoryNaming, validateApplicationVersion, validateOutputNamespaces, validatePwaNaming } from '../scripts/check-naming.mjs';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('preview downloads advance together across the landing page and both languages', () => {
  const version = '2030.1.2-r11';
  const pages = new Map(downloadPages.map((file) => [
    file, updateDownloads(readFileSync(path.join(rootDir, file), 'utf8'), version),
  ]));
  verifyDownloads(rootDir, version, (file) => pages.get(file));
  for (const [file, source] of pages) {
    assert.equal(updateDownloads(source, version), source);
    for (const changed of [
      source.replace('20300102-r11.exe', '20300102-r10.exe'),
      source.replaceAll('20300102-r11.exe', '20300102-r11.zip'),
      source.replace('/tag/20300102-r11', '/tag/20300102-r1'),
    ]) {
      assert.throws(() => verifyDownloads(rootDir, version, (name) => name === file ? changed : pages.get(name)), /download links/);
    }
  }
  assert.equal(updateDownloads('Previous 20261009-r1', version), 'Previous 20261009-r1');
});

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
  assert.equal(result.cacheName, 'openlabstock-pwa-assets-v3');
  assert.equal(result.iconFiles, 5);
  assert.equal(result.outputNamespaces, 4);
});

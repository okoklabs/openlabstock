import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertDockerContextComplete, missingDockerContextInputs } from '../scripts/release-archive.mjs';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('Docker archive validation detects excluded build inputs and ignores other stages', () => {
  const dockerfile = [
    'FROM node:24 AS build',
    'COPY package.json pnpm-lock.yaml ./',
    'COPY packages/contracts/package.json ./packages/contracts/package.json',
    'COPY --from=build /build/dist ./dist',
  ].join('\n');
  const entries = ['package.json', 'packages/contracts/package.json', 'dist/index.html'];
  assert.deepEqual(missingDockerContextInputs(entries, dockerfile), [{ source: 'pnpm-lock.yaml', line: 2 }]);
  assert.throws(() => assertDockerContextComplete(entries, dockerfile), /missing Docker build inputs: Dockerfile:2 pnpm-lock.yaml/u);
});

test('self-hosted Dockerfile inputs are present in the public release path set', () => {
  const dockerfile = readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');
  const sourceEntries = [
    '.dockerignore', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
    'packages/contracts/package.json', 'packages/contracts/src/storage/port.mjs',
    'packages/core/package.json', 'packages/core/src/domain/materials/name.mjs',
    'astro.config.mjs', 'password.mjs', 'server.mjs', 'storage.mjs', 'scripts/backup.mjs',
    'public/manifest.webmanifest', 'src/pages/index.astro',
    'src/server/transaction-read.mjs', 'src/storage/warehouse-sync.mjs', 'dist/index.html',
  ];
  assert.doesNotThrow(() => assertDockerContextComplete(sourceEntries, dockerfile));
  assert.match(dockerfile, /^COPY src\/storage \.\/src\/storage$/mu);
});

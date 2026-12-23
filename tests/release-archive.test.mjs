import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertDockerContextComplete, dockerContextInputs, missingDockerContextInputs } from '../scripts/release-archive.mjs';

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

test('both Docker smoke triggers cover every local COPY source and deployment input', () => {
  const dockerfile = readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');
  const workflow = readFileSync(path.join(rootDir, '.github/workflows/docker-smoke.yml'), 'utf8');
  const triggers = [...workflow.matchAll(/^    paths:\r?\n((?:      - "[^"]+"\r?\n)+)/gm)];
  assert.equal(triggers.length, 2, 'expected push and pull_request path lists');
  const inputs = new Set(['Dockerfile', 'compose.yaml', '.env.docker.example', '.dockerignore',
    '.github/workflows/docker-smoke.yml', 'deploy/docker/**']);
  for (const { source } of dockerContextInputs(dockerfile)) {
    const directory = statSync(path.join(rootDir, source)).isDirectory();
    inputs.add(directory ? source + '/**' : source);
  }
  for (const [, block] of triggers) {
    const patterns = [...block.matchAll(/- "([^"]+)"/g)].map(match => match[1]);
    const missing = [...inputs].filter(input => !patterns.some(pattern =>
      pattern === input || (pattern.endsWith('/**') && input.startsWith(pattern.slice(0, -2)))));
    assert.deepEqual(missing, []);
  }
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

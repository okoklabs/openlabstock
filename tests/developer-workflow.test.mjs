import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scriptPath = path.join(rootDir, 'scripts', 'developer.mjs');

test('developer doctor reports a ready local environment without mutation', () => {
  const result = spawnSync(process.execPath, [scriptPath, 'doctor'], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OpenLabStock 本机开发环境检查/);
  assert.match(result.stdout, /Node\.js:/);
  assert.match(result.stdout, /Package manager:/);
});

test('double-click handoff entry does not require a globally installed pnpm', () => {
  const script = readFileSync(path.join(rootDir, 'handoff-backup.cmd'), 'utf8');
  assert.match(script, /node scripts\\developer\.mjs handoff/);
  assert.doesNotMatch(script, /(?:^|\s)call\s+(?:corepack\s+)?pnpm\s+run\s+handoff/i);
});

test('pull request template points contributors to the risk-based Corepack workflow', () => {
  const template = readFileSync(path.join(rootDir, '.github', 'PULL_REQUEST_TEMPLATE.md'), 'utf8');
  assert.match(template, /corepack pnpm run verify:auto/);
  assert.match(template, /corepack pnpm run verify/);
  assert.doesNotMatch(template, /`pnpm run verify(?::quick)?`/);
});

test('verification status recommends the single formal release entry point', () => {
  const script = readFileSync(path.join(rootDir, 'scripts', 'verification-status.mjs'), 'utf8');
  assert.match(script, /release:prepare -- --next/);
  assert.match(script, /release:tag/);
  assert.match(script, /public:publish/);
  assert.match(script, /run release 完成该锁定版本/);
  assert.doesNotMatch(script, /可以直接运行 release/);
});

test('developer workflow exposes a guarded public-main release tag step', () => {
  const script = readFileSync(path.join(rootDir, 'scripts', 'developer.mjs'), 'utf8');
  assert.match(script, /release-tag/);
  assert.match(script, /publish-release-tag\.mjs/);
  assert.match(script, /输入 TAG/);
  assert.doesNotMatch(script, /git\s+tag/);
});

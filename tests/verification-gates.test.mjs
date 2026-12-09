import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyPaths, isFullRiskPath, selectVerificationGate } from '../scripts/verification-gates.mjs';

test('verification gate prioritizes deployment risk over Markdown shortcuts', () => {
  assert.equal(isFullRiskPath('deploy/PRODUCTION.md'), true);
  assert.equal(selectVerificationGate({ paths: ['deploy/PRODUCTION.md'], existingGitHead: 'abc' }), 'verify');
  assert.equal(selectVerificationGate({ paths: ['README.md'], existingGitHead: 'abc' }), 'check:docs');
  assert.equal(selectVerificationGate({ paths: ['src/pages/index.astro'], existingGitHead: 'abc' }), 'verify:ui');
  assert.equal(selectVerificationGate({ paths: ['src/scripts/app.ts'], existingGitHead: 'abc' }), 'verify:quick');
});

test('verification path classification is normalized and explicit', () => {
  assert.deepEqual(classifyPaths(['deploy\\systemd\\README.md']), {
    docsOnly: true,
    uiOnly: true,
    fullRisk: true,
  });
  assert.equal(selectVerificationGate({ paths: ['src/server/instance-health.mjs'], existingGitHead: 'abc' }), 'verify');
  assert.equal(selectVerificationGate({ paths: ['scripts/public-publish.mjs'], existingGitHead: 'abc' }), 'verify');
  assert.equal(selectVerificationGate({ paths: ['scripts/publish-release-tag.mjs'], existingGitHead: 'abc' }), 'verify');
  assert.equal(selectVerificationGate({ paths: ['scripts/verification-status.mjs'], existingGitHead: 'abc' }), 'verify');
  assert.equal(selectVerificationGate({ paths: ['scripts/verification-gates.mjs'], existingGitHead: 'abc' }), 'verify');
  assert.equal(selectVerificationGate({ paths: ['README.md'], existingGitHead: 'abc', requireFull: true }), 'verify');
});

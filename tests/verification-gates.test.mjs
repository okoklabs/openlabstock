import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classifyPaths, initialBaseline, isFullRiskPath, selectVerificationGate } from '../scripts/verification-gates.mjs';

test('first run requires a known ancestor and checks both sides of moves and untracked changes', t => {
  const root=mkdtempSync(join(tmpdir(),'stock-gates-'));
  t.after(()=>rmSync(root,{recursive:true,maxRetries:3}));
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],
    {cwd:root,stdio:'pipe',encoding:'utf8',windowsHide:true}).trim();
  git('init','-q','-b','main');
  writeFileSync(join(root,'server.mjs'),'app');
  git('add','server.mjs');
  git('commit','--no-gpg-sign','-qm','base');
  writeFileSync(join(root,'README.md'),'docs');
  assert.equal(initialBaseline(root),null);
  git('remote','add','origin','https://github.com/okoklabs/openlabstock.git');
  git('update-ref','refs/remotes/origin/main','HEAD');
  assert.deepEqual(initialBaseline(root).paths,['README.md']);
  git('add','README.md');
  git('commit','--no-gpg-sign','-qm','notes');
  assert.deepEqual(initialBaseline(root).paths,['README.md']);
  git('mv','server.mjs','AGENTS.md');
  assert.equal(initialBaseline(root),null);
});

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

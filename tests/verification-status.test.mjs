import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readDevelopmentBaseline, releaseStatusConclusion } from '../scripts/verification-status.mjs';

const ready = {
  evidenceReady: true,
  releaseIssues: [],
  currentVersion: '2026.9.19-r1',
};

test('a clean, already tagged baseline needs no initial full run to start development', () => {
  const synced = { ...ready, evidenceReady: false, publicVersion: ready.currentVersion,
    publicTagHealthy: true, baselineRelation: 'equal', clean: true };
  assert.match(releaseStatusConclusion(synced), /可直接开始开发/);
  for (const change of [{clean:false}, {baselineRelation:'ahead'}, {publicTagAtMain:false}]) {
    assert.match(releaseStatusConclusion({...synced, ...change}), /verify:auto/);
  }
  assert.match(releaseStatusConclusion({...synced, releaseIssues:['blocked']}), /不可用/);
});

test('verification status gives the next action for every release stage', () => {
  assert.match(releaseStatusConclusion({
    ...ready, publicVersion: '2026.9.18-r5', localReleaseReady: false,
  }), /run release 完成该锁定版本/);
  assert.match(releaseStatusConclusion({
    ...ready,
    publicVersion: '2026.9.18-r5',
    localReleaseReady: false,
    localReleaseError: '本机公开候选在生产包生成后发生了变化；请重新运行 release:prepare',
  }), /release:prepare -- --next/);
  assert.match(releaseStatusConclusion({
    ...ready, publicVersion: '2026.9.18-r5', localReleaseReady: true,
  }), /public:publish/);
  assert.match(releaseStatusConclusion({
    ...ready, publicVersion: '2026.9.19-r1', localReleaseReady: true,
  }), /release:tag/);
  assert.match(releaseStatusConclusion({
    ...ready, publicVersion: '2026.9.19-r1', localReleaseReady: true, publicTagHealthy: true,
  }), /已在公开 main 且有匹配标签/);
});

test('missing local tags never imply an unpublished release, even with a local package', () => {
  for (const localReleaseReady of [false, true]) {
    for (const evidenceReady of [false, true]) {
      const summary = releaseStatusConclusion({ ...ready, publicVersion: ready.currentVersion, evidenceReady, localReleaseReady });
      assert.match(summary, /本地缺少对应标签，不代表该版本未发布/);
      assert.match(summary, /git fetch --tags.*GitHub Release.*确认远程也未打标签/);
      assert.doesNotMatch(summary, /先运行 corepack pnpm run release/);
    }
    const conflict = releaseStatusConclusion({ ...ready, publicVersion: ready.currentVersion, publicTagExists: true, localReleaseReady });
    assert.match(conflict, /不要重新打包或移动标签/);
    assert.doesNotMatch(conflict, /release:tag/);
  }
});

test('verification status never recommends release actions with stale evidence or baseline issues', () => {
  assert.match(releaseStatusConclusion({
    ...ready, evidenceReady: false, publicVersion: '2026.9.18-r5', localReleaseReady: true,
  }), /verify:auto/);
  assert.match(releaseStatusConclusion({
    ...ready, releaseIssues: ['older'], publicVersion: '2026.9.20-r1', localReleaseReady: false,
  }), /发布基线不可用/);
});

test('status distinguishes the tagged source from later main at the same package version', () => {
  assert.match(releaseStatusConclusion({
    ...ready, publicVersion: ready.currentVersion, publicTagHealthy: true, publicTagAtMain: false,
  }), /这些提交不属于该标签/);
  assert.match(releaseStatusConclusion({
    ...ready, publicVersion: ready.currentVersion, publicTagHealthy: true,
  }), /本地标签不能证明发行附件或线上状态/);
  assert.match(releaseStatusConclusion({
    ...ready, publicVersion: ready.currentVersion, evidenceReady: false, baselineRelation: 'behind',
  }), /即使版本号相同也不是同一基线/);
  assert.match(releaseStatusConclusion({
    ...ready, baselineRelation: 'unknown',
  }), /未能比较当前提交和公开主线/);
});

test('baseline checks fetched canonical commits even when the package version is unchanged', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-baseline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (content) => {
    writeFileSync(path.join(root, 'workbench.txt'), content);
    git('add', '.');
    git('commit', '-m', content);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--initial-branch=main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: ready.currentVersion }));
  const base = commit('shared base');
  const newest = commit('new upstream change');
  git('remote', 'add', 'origin', 'https://github.com/okoklabs/openlabstock.git');
  assert.equal(readDevelopmentBaseline(root).relation, 'unknown');
  git('update-ref', 'refs/remotes/origin/main', newest);
  assert.equal(readDevelopmentBaseline(root).relation, 'equal');
  git('switch', '-c', 'codex/old', base);
  assert.deepEqual(readDevelopmentBaseline(root), {
    branch: 'codex/old', head: base, publicRef: 'origin/main', publicCommit: newest,
    behind: 1, ahead: 0, relation: 'behind',
  });
  commit('work in the old checkout');
  // A local branch named like the remote must not shadow its tracking ref.
  git('branch', 'origin/main', 'HEAD');
  assert.equal(readDevelopmentBaseline(root).relation, 'diverged');
  git('switch', '-c', 'codex/new', newest);
  commit('new work from main');
  const fork = readDevelopmentBaseline(root);
  assert.equal(fork.relation, 'ahead');
  assert.equal(fork.ahead, 1);
  git('switch', '--detach', newest);
  assert.equal(readDevelopmentBaseline(root).branch, '');
  assert.equal(readDevelopmentBaseline(root).relation, 'equal');
});

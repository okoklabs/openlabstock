import assert from 'node:assert/strict';
import test from 'node:test';
import { releaseStatusConclusion } from '../scripts/verification-status.mjs';

const ready = {
  evidenceReady: true,
  releaseIssues: [],
  currentVersion: '2026.9.19-r1',
};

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

test('verification status never recommends release actions with stale evidence or baseline issues', () => {
  assert.match(releaseStatusConclusion({
    ...ready, evidenceReady: false, publicVersion: '2026.9.18-r5', localReleaseReady: true,
  }), /verify:auto/);
  assert.match(releaseStatusConclusion({
    ...ready, releaseIssues: ['older'], publicVersion: '2026.9.20-r1', localReleaseReady: false,
  }), /发布基线不可用/);
});

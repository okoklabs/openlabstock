import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryStatus } from '../scripts/delivery-status.mjs';

const repo = { full_name: 'okoklabs/openlabstock' };
const sha = 'a'.repeat(40);
const main = 'b'.repeat(40);
const base = { repo, ref: 'main', sha: main };
const pr = { number: 7, base, head: { repo, sha }, state: 'open', draft: true };
const quality = { event: 'pull_request', path: '.github/workflows/quality.yml', head_sha: sha,
  status: 'completed', conclusion: 'success', pull_requests: [{ number: 7, base }] };
const push = { ...quality, event: 'push', head_sha: main, head_branch: 'main', repository: repo, head_repository: repo };

function fixture(fields = {}, runs = [quality], pushes = [push]) {
  const data = new Map([
    ['pulls/7', { ...pr, ...fields }],
    ['git/commits/' + sha, { sha, tree: { sha: 'c'.repeat(40) } }],
    ['commits/main', { sha: main, commit: { tree: { sha: 'd'.repeat(40) } } }],
    ['actions/runs?event=pull_request&head_sha=' + sha, { workflow_runs: runs }],
    ['commits/' + sha + '/status', { sha, statuses: [{ context: 'license/cla', state: 'success' }] }],
    ['actions/workflows/quality.yml/runs?branch=main&event=push&head_sha=' + main, { workflow_runs: pushes }],
  ]);
  return path => {
    assert.ok(data.has(path), path);
    return data.get(path);
  };
}

test('green PR and main checks do not turn a draft into a merge', async () => {
  const docker = { ...quality, path: '.github/workflows/docker-smoke.yml' };
  const report = await deliveryStatus('7', fixture({}, [quality, docker]));
  assert.equal(report.state, '草稿');
  assert.notEqual(report.tree, report.mainTree);
  assert.equal(report.mainQuality, 'success');
  assert.deepEqual(report.checks, { Quality: 'success', Docker: 'success', CLA: 'success' });
});

test('unrelated runs do not qualify and failed main remains distinct from merged status', async () => {
  const report = await deliveryStatus('7', fixture({ merged: true, state: 'closed' }, [
    { ...quality, head_sha: main }, { ...quality, pull_requests: [{ number: 9, base }] },
    { ...quality, pull_requests: [{ number: 7, base: { sha } }] },
  ], [quality, { ...push, conclusion: 'failure' }]));
  assert.equal(report.state, '已合并');
  assert.equal(report.mainQuality, 'failure');
  assert.equal(report.checks.Quality, '未确认');
  assert.equal(report.checks.Docker, '未确认');
  const pending = await deliveryStatus('7', fixture({}, [{ ...quality, status: 'queued' }], []));
  assert.equal(pending.checks.Quality, 'queued');
  assert.equal(pending.mainQuality, '未确认');
});

test('reject malformed input, external PRs and network errors without inferring success', async () => {
  await assert.rejects(deliveryStatus('../7', assert.fail), /编号/);
  await assert.rejects(deliveryStatus('7', fixture({ head: { sha, repo: null } })), /本仓库/);
  await assert.rejects(deliveryStatus('7', async () => { throw new Error('offline'); }), /offline/);
});

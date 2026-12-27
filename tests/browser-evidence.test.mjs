import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { browserKey, priorBrowserRun } from '../scripts/browser-evidence.mjs';

const inputs = { tree: 'a'.repeat(40), runtime: 'B'.repeat(64), node: 'v24', pnpm: '11', image: '42', arch: 'x64' };
const commit = 'c'.repeat(40);
const key = browserKey(inputs);
const repo = { full_name: 'okoklabs/openlabstock' };
const head = { sha: 'd'.repeat(40), repo, ref: 'topic' };
const now = Date.parse('2026-05-01T00:01:00Z');

function fixture() {
  const pr = { head, base: { ref: 'main', repo }, merged_at: new Date(now - 20_000), merge_commit_sha: commit };
  const run = { id: 17, event: 'pull_request', head_sha: head.sha, head_branch: head.ref, repository: repo,
    head_repository: repo, status: 'completed', conclusion: 'success', path: '.github/workflows/quality.yml',
    updated_at: new Date(now - 60_000), run_attempt: 2 };
  const mark = { name: 'browser-' + key + '-2', expired: false, workflow_run: { id: 17, head_sha: head.sha } };
  const get = path => ({
    ['commits/' + commit + '/pulls']: [pr],
    ['actions/workflows/quality.yml/runs?event=pull_request&head_sha=' + head.sha]: { workflow_runs: [run] },
    'actions/runs/17/artifacts': { artifacts: [mark] },
  })[path];
  return { pr, run, mark, get };
}

test('only a recent, successful, same-repo PR tested on identical inputs can supply browser coverage', () => {
  assert.equal(priorBrowserRun(commit,key,fixture().get,now),17);
  for (const field of Object.keys(inputs)) {
    assert.equal(priorBrowserRun(commit,browserKey({...inputs,[field]:'changed'}),fixture().get,now),null);
    assert.equal(browserKey({...inputs,[field]:''}),null);
  }
  for (const [target, fields] of [
    ['pr',{ head: {...head,repo:{full_name:'fork'}} }], ['pr',{merged_at:null}], ['pr',{merge_commit_sha:head.sha}],
    ['pr',{base:{repo,ref:'other'}}], ['run',{head_repository:null}], ['run',{run_attempt:3}], ['run',{head_sha:commit}],
    ['run',{event:'workflow_dispatch'}], ['run',{conclusion:'failure'}], ['run',{status:'in_progress'}],
    ['run',{path:'other'}], ['run',{updated_at:new Date(now)}], ['run',{updated_at:new Date(now - 86400_000)}],
    ['mark',{expired:true}], ['mark',{workflow_run:null}], ['mark',{name:'verified-main-'+commit}],
  ]) {
    const data = fixture();
    Object.assign(data[target],fields);
    assert.equal(priorBrowserRun(commit,key,data.get,now),null,JSON.stringify(fields));
  }
});

test('Quality runs full verification before browser reuse and always packages main locally', () => {
  const yaml=readFileSync(new URL('../.github/workflows/quality.yml',import.meta.url),'utf8');
  assert.match(yaml,/pnpm run verify[\s\S]+node scripts\/browser-evidence\.mjs[\s\S]+if: steps.browser.outputs.reuse != 'true'[\s\S]+OPENLABSTOCK_FLOW_MATRIX: '1'[\s\S]+--workers=3[\s\S]+browser-\$\{\{ steps.browser.outputs.key[\s\S]+Package verified main once/);
  assert.doesNotMatch(yaml,/download-artifact|pull_request_target/);
});

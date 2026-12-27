import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verificationState } from './verification-state.mjs';

const repo = 'okoklabs/openlabstock';
const sha = /^[a-f0-9]{40}$/;
const root = fileURLToPath(new URL('../', import.meta.url));
const command = (tool, ...args) => execFileSync(tool, args, {
  cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 10_000,
}).trim();

export function browserKey({ tree, runtime, node, pnpm, image, arch }) {
  if (!sha.test(tree) || !/^[0-9A-F]{64}$/.test(runtime) || !node || !pnpm || !image || !arch) return null;
  return createHash('sha256').update(JSON.stringify([tree, runtime, node, pnpm, image, arch])).digest('hex');
}

// Read only GitHub metadata. No PR file, archive, cache or executable enters main.
export function priorBrowserRun(commit, key, get, now = Date.now()) {
  if (!sha.test(commit) || !/^[a-f0-9]{64}$/.test(key)) return null;
  const prs = get('commits/' + commit + '/pulls').filter(p =>
    p.merged_at && p.merge_commit_sha === commit && p.base?.ref === 'main' &&
    p.base.repo?.full_name === repo && p.head?.repo?.full_name === repo && sha.test(p.head.sha));
  if (prs.length !== 1) return null;
  const { head, merged_at } = prs[0];
  const runs = get('actions/workflows/quality.yml/runs?event=pull_request&head_sha=' + head.sha).workflow_runs;
  const run = runs.find(r => r.event === 'pull_request' && r.head_sha === head.sha && r.head_branch === head.ref &&
    r.path === '.github/workflows/quality.yml' && r.repository?.full_name === repo && r.head_repository?.full_name === repo);
  if (!run || run.status !== 'completed' || run.conclusion !== 'success' ||
      !Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt)) return null;
  const age = now - Date.parse(run.updated_at);
  if (!(age >= 0 && age < 86400_000 && Date.parse(run.updated_at) <= Date.parse(merged_at))) return null;
  const name = 'browser-' + key + '-' + run.run_attempt;
  const { artifacts } = get('actions/runs/' + run.id + '/artifacts');
  return artifacts.some(a => a.name === name && a.expired === false && a.workflow_run?.id === run.id &&
    a.workflow_run.head_sha === head.sha) ? run.id : null;
}

function main(env) {
  if (env.GITHUB_REPOSITORY !== repo || command('git','rev-parse','HEAD') !== env.GITHUB_SHA) return;
  // A workflow/rule change always exercises the new path on both refs.
  if (command('git','diff','--name-only','HEAD^1','HEAD','--','.github/workflows','scripts/browser-evidence.mjs')) return;
  const key = browserKey({ tree: command('git','rev-parse','HEAD^{tree}'), runtime: verificationState(root).fingerprint,
    node: process.version, pnpm: command('pnpm','--version'), image: env.ImageVersion, arch: process.arch });
  if (!key) return;
  if (env.GITHUB_EVENT_NAME === 'pull_request') {
    writeFileSync(join(env.RUNNER_TEMP,'browser-key.txt'), key + '\n');
    appendFileSync(env.GITHUB_OUTPUT, 'key=' + key + '\n');
  } else if (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/main') {
    const id = priorBrowserRun(env.GITHUB_SHA, key, path =>
      JSON.parse(command('gh', 'api', 'repos/' + repo + '/' + path)));
    if (id) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, 'Browser matrix verified on identical inputs in [Quality #' + id +
        '](https://github.com/' + repo + '/actions/runs/' + id + ').\n');
      appendFileSync(env.GITHUB_OUTPUT, 'reuse=true\n');
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.env); }
  catch { console.warn('No verifiable browser evidence. Running the full browser matrix.'); }
}

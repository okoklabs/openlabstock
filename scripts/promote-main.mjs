import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { archiveDigest } from './release-manifest.mjs';
import { defaultReleasePaths } from './release-version.mjs';
import { gitHead, repositoryState } from './verification-state.mjs';

const repo = 'okoklabs/openlabstock';
const root = fileURLToPath(new URL('../', import.meta.url));
const api = path => JSON.parse(execFileSync('gh', ['api', 'repos/' + repo + '/actions/' + path], { encoding: 'utf8' }));

export function mainQualityRun(sha, runs) {
  return runs.find(r => r.event === 'push' && r.head_branch === 'main' && r.head_sha === sha &&
    r.repository?.full_name === repo && r.head_repository?.full_name === repo &&
    r.path === '.github/workflows/quality.yml');
}

export async function locate(sha, get = api, pause = delay) {
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Missing source SHA');
  for (let attempt = 0; attempt <= 48; attempt++) {
    const runs = get('workflows/quality.yml/runs?branch=main&event=push&head_sha=' + sha).workflow_runs;
    const run = mainQualityRun(sha, runs);
    if (!run) return null;
    if (run.status !== 'completed') {
      if (attempt === 48) throw new Error('Quality still running; retry release after it finishes');
      await pause(10000);
      continue;
    }
    if (run.conclusion !== 'success') throw new Error('Main Quality did not pass');
    const name = 'verified-main-' + sha + '-' + run.run_attempt;
    const match = get('runs/' + run.id + '/artifacts').artifacts.find(a => a.name === name && !a.expired);
    return match ? { id: run.id, name } : null;
  }
}

export function verifyBytes(manifest, bytes, identity) {
  const expected = archiveDigest(manifest, identity);
  if (createHash('sha256').update(bytes).digest('hex') !== expected.toLowerCase()) {
    throw new Error('Promoted archive differs from the tested manifest');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const commit = gitHead(root);
  if (commit !== process.env.GITHUB_SHA) throw new Error('Checkout differs from workflow SHA');
  if (process.argv[2] === 'locate') {
    const build = await locate(commit);
    if (build) appendFileSync(process.env.GITHUB_OUTPUT, 'run=' + build.id + '\nartifact=' + build.name + '\n');
    else console.log('No retained main package; full release verification required.');
  } else if (process.argv[2] === 'verify') {
    const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    const paths = defaultReleasePaths(root, version);
    verifyBytes(readFileSync(paths.manifestPath, 'utf8'), readFileSync(paths.archivePath),
      { version, commit, source: repositoryState(root).fingerprint });
    console.log('Verified main package for ' + commit);
  } else throw new Error('Expected locate or verify');
}

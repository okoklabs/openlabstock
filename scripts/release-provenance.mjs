import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const sourceCommitPattern = /^[0-9a-f]{40}$/i;
const provenancePath = 'src/server/release-provenance.json';

export function createReleaseProvenance({ appVersion, githubActions = false, githubSha = '', sourceCommit = '' } = {}) {
  const commit = String(githubSha || sourceCommit || '').trim().toLowerCase();
  if (commit && !sourceCommitPattern.test(commit)) throw new Error('Release source commit must be a full 40-character Git SHA.');
  if (githubActions && !sourceCommitPattern.test(String(githubSha).trim())) {
    throw new Error('GitHub release builds require GITHUB_SHA to be a full 40-character Git SHA.');
  }
  const version = String(appVersion ?? '').trim();
  if (!version) throw new Error('Release app version is required.');
  return Object.freeze({ format: 1, product: 'openlabstock', appVersion: version, sourceCommit: commit });
}

export function writeReleaseProvenance(artifactRoot, paths, provenance) {
  const outputPath = join(artifactRoot, provenancePath);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(provenance, null, 2)}\n`, 'utf8');
  return [...new Set([...paths, provenancePath])].sort();
}

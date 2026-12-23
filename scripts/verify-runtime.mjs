import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolveWorkspaceProfile } from '../packages/contracts/src/workspace-profile.mjs';
import { readReleasePin } from './release-manifest.mjs';
import { releaseArtifactNames, isPackageReleaseVersion } from './release-version.mjs';

// Use the same check for a packaged server and a deployment's anonymous login page.
export async function verifyPublicSettings(health, response) {
  if (response.status !== 200 || response.redirected) throw new Error('Public settings request failed');
  const directives = response.headers.get('cache-control')?.toLowerCase().split(',').map(value => value.trim());
  if (!directives?.includes('no-store')) throw new Error('Public settings must use no-store');
  let settings;
  try { settings = await response.json(); }
  catch { throw new Error('Expected public settings JSON'); }
  if (!health?.build || !health.version || settings?.version !== health.version
      || !isDeepStrictEqual(settings.build, health.build)) {
    throw new Error('Public settings build differs from health');
  }
}

export function verifyRuntime(health, { tag, commit, mode, packages }) {
  if (typeof tag !== 'string' || releaseArtifactNames(tag)?.releaseTag !== tag
      || typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)
      || !['hosted', 'self-hosted'].includes(mode)) {
    throw new Error('Expected a release tag, full commit and hosted or self-hosted mode');
  }
  const build = health?.build;
  resolveWorkspaceProfile(build);
  if (health.ok !== true || health.entitlement === 'expired') throw new Error('Runtime is not ready');
  if (!isPackageReleaseVersion(health.version) || health.version !== build.appVersion
      || releaseArtifactNames(health.version).releaseTag !== tag) throw new Error('Release version mismatch');
  if (build.sourceCommit !== commit) throw new Error('Release commit mismatch');
  if (build.deployment.mode !== mode) throw new Error('Deployment mode mismatch');
  if (mode === 'hosted' && (build.capabilities.warehouseTerminal || build.capabilities.backupRestore)) {
    throw new Error('Hosted runtime advertises local-only tools');
  }
  for (const name of ['core', 'contracts']) {
    const version = build.packages?.[name];
    if (typeof version !== 'string' || !version.trim() || version === 'unknown'
        || (packages && version !== packages[name])) throw new Error(name + ' version mismatch');
  }
  return { tag, commit, mode };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [first, second, mode] = process.argv.slice(2);
    if (process.argv.length !== 5 || process.stdin.isTTY) {
      throw new Error('Usage: node scripts/verify-runtime.mjs (TAG COMMIT | --manifest FILE) MODE < health.json');
    }
    const { tag, commit } = first === '--manifest' ? readReleasePin(second) : { tag: first, commit: second };
    let health;
    try { health = JSON.parse(readFileSync(0, 'utf8')); }
    catch { throw new Error('Expected health JSON on stdin'); }
    console.log(JSON.stringify(verifyRuntime(health, { tag, commit, mode })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

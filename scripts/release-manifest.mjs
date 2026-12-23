import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPackageReleaseVersion, packageVersionAt, releaseArtifactNames } from './release-version.mjs';

export function archiveDigest(manifest, { version, commit, source }) {
  const { releaseTag, archiveName } = releaseArtifactNames(version);
  const [header, ...entries] = manifest.trimEnd().split(/\r?\n\r?\n/);
  const fields = header.split(/\r?\n/);
  source ??= fields.find(line => /^source-sha256: [A-F0-9]{64}$/.test(line))?.slice(15);
  if (!source) throw new Error('Manifest lacks a valid source fingerprint');
  const count = entries[0]?.split(/\r?\n/).length;
  const expected = ['package: openlabstock', 'version: ' + version, 'release: ' + releaseTag,
    'archive: ' + archiveName, 'source-sha256: ' + source, 'source-commit: ' + commit, 'entries: ' + count];
  const hash = fields.find(line => /^sha256: [a-fA-F0-9]{64}$/.test(line));
  if (entries.length !== 1 || !count || fields.length !== expected.length + 1 || !hash ||
      !expected.every(line => fields.includes(line))) throw new Error('Manifest does not match the tagged checkout');
  return hash.slice(8);
}

// The caller supplies a trusted published manifest; local tags independently
// bind its version and commit. Tags alone do not authenticate archive bytes.
export function readReleasePin(file, root = fileURLToPath(new URL('../', import.meta.url))) {
  const manifest = readFileSync(file, 'utf8');
  const version = /^version: (.+)$/m.exec(manifest)?.[1];
  const names = releaseArtifactNames(version);
  if (!isPackageReleaseVersion(version) || path.basename(file) !== names?.manifestName) {
    throw new Error('Expected a matching versioned production manifest');
  }
  const tag = names.releaseTag;
  let commit;
  try {
    commit = execFileSync('git', ['rev-parse', '--verify', 'refs/tags/' + tag + '^{commit}'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    throw new Error('Cannot resolve local release tag: ' + tag);
  }
  if (!/^[0-9a-f]{40}$/.test(commit) || packageVersionAt(root, commit) !== version) {
    throw new Error('Release tag does not match package version');
  }
  const digest = archiveDigest(manifest, { version, commit });
  return { tag, commit, digest: digest.toLowerCase(), name: names.archiveName };
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  comparePublicTree,
  parseReleaseTagArgs,
  releaseTagRefspec,
  validateLocalReleaseEvidence,
} from '../scripts/publish-release-tag.mjs';
import { allRepositoryPaths } from '../scripts/public-publish.mjs';
import { defaultReleasePaths, releaseArtifactNames } from '../scripts/release-version.mjs';
import { repositoryState } from '../scripts/verification-state.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('release tag publisher is preview-only unless both push confirmations are present', () => {
  assert.deepEqual(parseReleaseTagArgs([]), {
    remote: 'auto', branch: 'main', push: false, yes: false,
  });
  assert.deepEqual(parseReleaseTagArgs(['--push', '--yes']), {
    remote: 'auto', branch: 'main', push: true, yes: true,
  });
  assert.throws(() => parseReleaseTagArgs(['--branch', 'preview']), /只能从公开 main/);
  assert.throws(() => parseReleaseTagArgs(['--force']), /未知参数/);
});

test('release tag refspec targets exactly one canonical tag', () => {
  const commit = 'a'.repeat(40);
  assert.equal(releaseTagRefspec(commit, '20260919-r1'), `${commit}:refs/tags/20260919-r1`);
  assert.throws(() => releaseTagRefspec(commit, 'latest'), /YYYYMMDD-rN/);
  assert.throws(() => releaseTagRefspec('HEAD', '20260919-r1'), /SHA/);
});

test('release tag publisher detects any public tree drift before tagging', () => {
  const repository = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-release-tag-'));
  try {
    git(repository, ['init', '-q', '-b', 'main']);
    git(repository, ['config', 'user.email', 'test@example.invalid']);
    git(repository, ['config', 'user.name', 'OpenLabStock Test']);
    writeFileSync(path.join(repository, 'package.json'), '{"name":"openlabstock","version":"2026.9.19-r1"}\n');
    writeFileSync(path.join(repository, 'README.md'), 'public baseline\n');
    writeFileSync(path.join(repository, '.gitattributes'), '*.md text eol=lf\n');
    const special = '-库存 说明.md';
    writeFileSync(path.join(repository, special), 'first\nsecond\n');
    git(repository, ['add', '.']);
    git(repository, ['commit', '-qm', 'baseline']);
    const baseline = git(repository, ['rev-parse', 'HEAD']);
    writeFileSync(path.join(repository, special), 'first\r\nsecond\r\n');
    const initialPaths = allRepositoryPaths(repository);
    assert.equal(comparePublicTree(repository, baseline, initialPaths).matches, true);

    writeFileSync(path.join(repository, 'README.md'), 'changed locally\n');
    let comparison = comparePublicTree(repository, baseline, allRepositoryPaths(repository));
    assert.equal(comparison.matches, false);
    assert.deepEqual(comparison.changed, ['README.md']);

    writeFileSync(path.join(repository, 'NEW.md'), 'not merged\n');
    comparison = comparePublicTree(repository, baseline, allRepositoryPaths(repository));
    assert.deepEqual(comparison.missingFromPublic, ['NEW.md']);
    writeFileSync(path.join(repository, special), 'different\n');
    comparison = comparePublicTree(repository, baseline, [special, 'README.md']);
    assert.deepEqual(comparison.changed, [special, 'README.md']);
    assert.deepEqual(comparison.extraInPublic, ['.gitattributes', 'package.json']);
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
});

test('release tag publisher binds the tag plan to a verified local production package', () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-release-evidence-'));
  const repository = path.join(workspace, 'repo');
  const version = '2026.9.19-r1';
  try {
    mkdirSync(repository);
    git(repository, ['init', '-q', '-b', 'main']);
    git(repository, ['config', 'user.email', 'test@example.invalid']);
    git(repository, ['config', 'user.name', 'OpenLabStock Test']);
    writeFileSync(path.join(repository, 'package.json'), `{"name":"openlabstock","version":"${version}"}\n`);
    writeFileSync(path.join(repository, 'README.md'), 'release source\n');
    git(repository, ['add', '.']);
    git(repository, ['commit', '-qm', 'release source']);

    const paths = defaultReleasePaths(repository, version);
    const names = releaseArtifactNames(version);
    mkdirSync(paths.directory, { recursive: true });
    writeFileSync(paths.archivePath, 'production archive fixture\n');
    const archiveHash = createHash('sha256').update(readFileSync(paths.archivePath)).digest('hex').toUpperCase();
    const sourceHash = repositoryState(repository).fingerprint;
    writeFileSync(paths.manifestPath, [
      'package: openlabstock',
      `version: ${version}`,
      `release: ${names.releaseTag}`,
      `archive: ${names.archiveName}`,
      `sha256: ${archiveHash}`,
      `source-sha256: ${sourceHash}`,
      'entries: 1',
      '',
    ].join('\n'));

    const evidence = validateLocalReleaseEvidence(repository, version);
    assert.equal(evidence.archiveSha256, archiveHash);
    assert.equal(evidence.sourceSha256, sourceHash);

    writeFileSync(path.join(repository, 'README.md'), 'changed after packaging\n');
    assert.throws(
      () => validateLocalReleaseEvidence(repository, version),
      /生产包生成后发生了变化/,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

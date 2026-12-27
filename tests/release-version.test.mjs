import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareReleaseVersions,
  windowsExecutableNames,
  defaultReleasePaths,
  isPackageReleaseVersion,
  nextPackageReleaseVersion,
  publicBaseRef,
  releaseArtifactNames,
  releaseTagState,
  releaseTuple,
} from '../scripts/release-version.mjs';
import { createReleaseProvenance, writeReleaseProvenance } from '../scripts/release-provenance.mjs';

test('release versions compare dotted and compact tags consistently', () => {
  assert.deepEqual(releaseTuple('2026.9.3-r2'), [2026, 9, 3, 2]);
  assert.deepEqual(releaseTuple('20260903-r2'), [2026, 9, 3, 2]);
  assert.equal(compareReleaseVersions('2026.9.3-r2', '20260903-r1'), 1);
  assert.equal(compareReleaseVersions('2026.9.1-r43', '2026.9.3-r2'), -1);
  assert.equal(compareReleaseVersions('2026.9.3-r2', '2026.9.3-r2'), 0);
  assert.deepEqual(releaseTuple('2026.2.28-r1'), [2026, 2, 28, 1]);
  assert.deepEqual(releaseTuple('2024.2.29-r1'), [2024, 2, 29, 1]);
  assert.equal(releaseTuple('2026.2.29-r1'), null);
  assert.equal(releaseTuple('2026.13.1-r1'), null);
  assert.equal(releaseTuple('2026.4.31-r1'), null);
  assert.equal(releaseTuple('2026.9.0-r1'), null);
  assert.equal(releaseTuple('2026-9.18-r1'), null);
  assert.equal(releaseTuple('202609-r1'), null);
  assert.equal(releaseTuple('20261301-r1'), null);
  assert.equal(releaseTuple('2026.9.18-r01'), null);
  assert.equal(isPackageReleaseVersion('2026.9.18-r01'), false);
  assert.equal(isPackageReleaseVersion('2026.9.18-r5'), true);
  assert.equal(isPackageReleaseVersion('2026.2.29-r1'), false);
  assert.equal(isPackageReleaseVersion('20260918-r5'), false);
});

test('release artifact names derive from the package version', () => {
  assert.deepEqual(releaseArtifactNames('2026.9.18-r5'), {
    releaseTag: '20260918-r5',
    archiveName: 'OpenLabStock-production-20260918-r5.tar.gz',
    manifestName: 'OpenLabStock-production-20260918-r5.manifest.txt',
  });
  assert.deepEqual(windowsExecutableNames('20260918-r5'), [
    'OpenLabStock-Portable-windows-x64-20260918-r5.exe',
    'OpenLabStock-Setup-windows-x64-20260918-r5.exe',
  ]);
  assert.equal(releaseArtifactNames('invalid'), null);
  const paths = defaultReleasePaths(path.join('C:', 'work', 'openlabstock'), '2026.9.18-r5');
  assert.equal(path.basename(paths.directory), 'openlabstock-releases');
  assert.equal(path.basename(paths.archivePath), 'OpenLabStock-production-20260918-r5.tar.gz');
  assert.equal(path.basename(paths.manifestPath), 'OpenLabStock-production-20260918-r5.manifest.txt');
});

test('formal release provenance requires and embeds the tagged source commit', () => {
  const sha = 'ABCDEF1234567890ABCDEF1234567890ABCDEF12';
  assert.deepEqual(createReleaseProvenance({ appVersion: '2026.12.12-r1', githubActions: true, githubSha: sha }), {
    format: 1, product: 'openlabstock', appVersion: '2026.12.12-r1', sourceCommit: sha.toLowerCase(),
  });
  assert.throws(() => createReleaseProvenance({ appVersion: '2026.12.12-r1', githubActions: true }), /GITHUB_SHA/);
  assert.throws(() => createReleaseProvenance({ appVersion: '2026.12.12-r1', sourceCommit: 'token' }), /full 40-character/);
});

test('release provenance is added to the staged artifact without mutating source paths', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-provenance-'));
  try {
    const paths = writeReleaseProvenance(root, ['server.mjs'], {
      format: 1, product: 'openlabstock', appVersion: '2026.12.12-r1', sourceCommit: 'a'.repeat(40),
    });
    assert.deepEqual(paths, ['server.mjs', 'src/server/release-provenance.json']);
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'src/server/release-provenance.json'), 'utf8')), {
      format: 1, product: 'openlabstock', appVersion: '2026.12.12-r1', sourceCommit: 'a'.repeat(40),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('native deployment smoke reports skipped separately from successful path detection', () => {
  const quality = readFileSync(new URL('../.github/workflows/quality.yml', import.meta.url), 'utf8');
  const steps = quality.split('\n      - name: ');
  const detect = steps.find(step => step.startsWith('Detect native deployment changes')) ?? '';
  const exercise = steps.find(step => step.startsWith('Exercise native deployment changes')) ?? '';
  assert.match(detect, /id: native\s+if: github.event_name != 'push'/);
  assert.match(detect, /pull_request[\s\S]*git diff --quiet HEAD\^1 HEAD[\s\S]*exercise=false[\s\S]*else\s+echo 'exercise=true'/);
  assert.match(exercise, /if: steps.native.outputs.exercise == 'true'[\s\S]*pnpm run release\s+node tests\/systemd-smoke.mjs/);
  assert.doesNotMatch(exercise, /exit 0/);
});

test('main stages the verified archive and manifest inside the workspace before upload', () => {
  const quality = readFileSync(new URL('../.github/workflows/quality.yml', import.meta.url), 'utf8');
  assert.match(quality, /git diff --quiet HEAD\^ HEAD -- \.github\/workflows\/quality\.yml/);
  assert.match(quality, /pnpm run release\s+tag=.*releaseArtifactNames\(pkg.version\).releaseTag/);
  assert.match(quality, /cp "\.\.\/openlabstock-releases\/\$base\.tar\.gz" "\.\.\/openlabstock-releases\/\$base\.manifest\.txt" release-output\//);
  const upload = quality.split('uses: actions/upload-artifact@').at(-1);
  assert.match(upload, /path: \|\s+release-output\/OpenLabStock-production-\*\.tar\.gz\s+release-output\/OpenLabStock-production-\*\.manifest\.txt/);
  assert.doesNotMatch(upload, /^\s*\.\.?\//m);
});

test('GitHub publishes the tested production, Windows portable and installer assets', () => {
  const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const releaseScript = readFileSync(path.join(rootDir, 'scripts', 'release.mjs'), 'utf8');
  const workflow = readFileSync(path.join(rootDir, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(releaseScript, /defaultReleasePaths\(rootDir, version\)/);
  assert.match(releaseScript, /defaultPaths\.archivePath/);
  assert.match(releaseScript, /defaultPaths\.manifestPath/);
  assert.match(releaseScript, /writeFileSync\(manifestPath, manifest/);
  assert.match(releaseScript, /`source-sha256: \$\{sourceFingerprint\}`/);
  assert.match(workflow, /cp "\.\.\/openlabstock-releases\/\$base\.tar\.gz" "\.\.\/openlabstock-releases\/\$base\.manifest\.txt" release-output\//);
  assert.match(workflow, /name: production-archive\s+path: \|\s+release-output\/OpenLabStock-production-.*\.tar\.gz\s+release-output\/OpenLabStock-production-.*\.manifest\.txt/);
  assert.match(workflow, /name: Test extracted Windows ZIP\s+shell: pwsh\s+run: .*portable\/smoke\.ps1/);
  assert.match(workflow, /portable\/build-exe\.ps1 -Payload "release-output\//);
  assert.match(workflow, /portable\/smoke-exe\.ps1 -Executable "portable-output\/OpenLabStock-Portable-windows-x64-/);
  assert.equal(workflow.match(/name: setup-payload/g)?.length, 2);
  assert.match(workflow, /"release-assets\/windows-portable\/\$standalone" "release-assets\/windows-portable\/\$standalone\.sha256"/);
  const installerSmoke = workflow.split('\n      - name: ')
    .find((step) => step.startsWith('Test clean install, upgrade and data-safe uninstall\n')) ?? '';
  assert.match(installerSmoke, /shell: pwsh[\s\S]*run: \|[\s\S]*installer\/smoke\.ps1 @smoke\b/);
  assert.match(workflow, /publish:\s*if: github\.event_name == 'push'\s*needs: \[build, windows-portable, windows-installer\]/);
  assert.match(workflow, /"release-assets\/production-archive\/\$archive" "release-assets\/production-archive\/\$manifest"/);
  assert.doesNotMatch(workflow, /portable-output\/.*\.zip/);
  const publish = workflow.slice(workflow.indexOf('  publish:'), workflow.indexOf('  verify-downloads:'));
  assert.doesNotMatch(publish, /\.zip|setup-payload/i);
  assert.equal(publish.match(/"release-assets\//g)?.length, 6);
  assert.match(workflow, /"release-assets\/windows-installer\/\$installer" "release-assets\/windows-installer\/\$installer\.sha256"/);
});

test('production release includes every workspace package used at runtime', () => {
  const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const releaseScript = readFileSync(path.join(rootDir, 'scripts', 'release.mjs'), 'utf8');
  assert.match(releaseScript, /'packages\/contracts', 'packages\/core'/);
  assert.match(releaseScript, /'packages\/contracts\/package\.json', 'packages\/core\/package\.json'/);
});

test('next release version resets daily and increments within the same day', () => {
  const releaseDay = new Date(2026, 8, 19, 12, 0, 0);
  assert.equal(nextPackageReleaseVersion('2026.9.18-r5', releaseDay), '2026.9.19-r1');
  assert.equal(nextPackageReleaseVersion('2026.9.19-r1', releaseDay), '2026.9.19-r2');
  assert.throws(() => nextPackageReleaseVersion('2026.9.20-r1', releaseDay), /later than local date/);
  assert.throws(() => nextPackageReleaseVersion('final2', releaseDay), /version is invalid/);
});

test('public release baseline works with a normal GitHub origin clone', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-release-remote-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'OpenLabStock Test'], { cwd: root });
    writeFileSync(path.join(root, 'package.json'), '{"version":"2026.9.19-r1"}\n');
    execFileSync('git', ['add', 'package.json'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/okoklabs/openlabstock.git'], { cwd: root });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: root });
    assert.equal(publicBaseRef(root), 'origin/main');
    assert.deepEqual(releaseTagState(root, '2026.9.19-r1', 'origin/main'), {
      releaseTag: '20260919-r1', exists: false, version: '', matchesVersion: false, reachable: null,
    });
    execFileSync('git', ['tag', '20260919-r1'], { cwd: root });
    assert.deepEqual(releaseTagState(root, '2026.9.19-r1', 'origin/main'), {
      releaseTag: '20260919-r1', exists: true, version: '2026.9.19-r1', matchesVersion: true, reachable: true,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('GitHub release workflow only watches compact release-shaped tags', () => {
  const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const workflow = readFileSync(path.join(rootDir, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflow, /tags:\s*\r?\n\s*- '(?:\[0-9\]){8}-r\[1-9\]\*'/);
  assert.doesNotMatch(workflow, /20\*-r\*/);
  assert.doesNotMatch(workflow, /\?\?\?\?\?\?\?\?-r\*/);
});

test('GitHub release workflow only publishes tags whose commit is on main', () => {
  const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const workflow = readFileSync(path.join(rootDir, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflow, /fetch-depth:\s*0/);
  assert.match(workflow, /show-ref --verify --quiet refs\/remotes\/origin\/main/);
  assert.match(workflow, /merge-base --is-ancestor HEAD refs\/remotes\/origin\/main/);
});

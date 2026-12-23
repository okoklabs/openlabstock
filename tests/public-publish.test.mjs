import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { allRepositoryPaths, cleanupPublicWorktree, createPublicSourceArchive, historyFindingFingerprint, parseArgs, partitionHistoryFindings, preparePublicArtifactTree, publicSourceRecovery, refreshPublicBase, resolvePublicRemoteName, scanPublicPaths, summarizeHistoryMatches, synchronizePublicWorktree, validatePublicRemote } from '../scripts/public-publish.mjs';
import { assertPublicArtifact, createSelfHostedPackageJson, inspectPublicArtifact, PUBLIC_SELF_HOSTED_RUNTIME } from '../scripts/public-artifact-contract.mjs';
import { assertSyncUpdate, publicReviewHint, pushSyncUpdate } from '../scripts/public-publish.mjs';

test('sync updates distinguish an uploaded branch from an existing PR', () => {
  const branch = 'codex/public-sync-20261223-111111111';
  const hint = publicReviewHint({ branch, updateSync: 'a'.repeat(40) }, branch);
  const [search, compare] = hint.split('\n');
  assert.match(search, /尚未核对 PR 状态/);
  assert.ok(search.endsWith(encodeURIComponent(`is:pr head:${branch}`)));
  assert.ok(compare.endsWith(`/compare/main...${encodeURIComponent(branch)}?expand=1`));
  assert.match(publicReviewHint({ branch: 'base' }, branch), /compare\/base\.\.\.codex%2F/);
});

test('public publishing accepts only the canonical public GitHub repository', () => {
  assert.equal(validatePublicRemote('https://okoklab@github.com/okoklabs/openlabstock.git').valid, true);
  assert.equal(validatePublicRemote('git@github.com:okoklabs/openlabstock.git').valid, true);
  assert.throws(() => validatePublicRemote('https://okoklab@github.com/okoklab/openlabstock-private.git'), /公开发布已拒绝/);
  assert.throws(() => validatePublicRemote('https://github.com/example/openlabstock.git'), /公开发布已拒绝/);
});

test('public publishing accepts the package-manager argument separator', () => {
  const options = parseArgs(['publish', '--', '--message', 'sync', '--push', '--yes', '--ack-history-review']);
  assert.equal(options.command, 'publish');
  assert.equal(options.message, 'sync');
  assert.equal(options.push, true);
  assert.equal(options.yes, true);
  assert.equal(options.ackHistoryReview, true);
});

test('existing PR updates require an exact generated branch and a full public commit', () => {
  const sha = 'a'.repeat(40);
  const branch = 'codex/public-sync-20261223-142233555';
  for (const args of [
    ['publish', '--update-sync', sha],
    ['publish', '--branch', 'main', '--update-sync', sha],
    ['publish', '--branch', 'codex/public-sync-other', '--update-sync', sha],
    ['publish', '--branch', branch, '--update-sync', 'abc1234'],
    ['prepare', '--branch', branch, '--update-sync', sha],
  ]) assert.throws(() => parseArgs(args), /--update-sync/);
  const options = parseArgs(['publish', '--branch', branch, '--update-sync', sha]);
  assert.equal(options.push, false);
  assert.equal(options.yes, false);
  assert.equal(options.ackHistoryReview, false);
  assert.throws(() => assertSyncUpdate(options, 'b'.repeat(40)), /候选已变化/);
});

test('public publishing auto-detects a canonical origin after a normal GitHub clone', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-remote-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/okoklabs/openlabstock.git'], { cwd: root });
    assert.equal(resolvePublicRemoteName('auto', root), 'origin');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public publishing prefers canonical upstream over origin', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-remote-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/okoklabs/openlabstock.git'], { cwd: root });
    execFileSync('git', ['remote', 'add', 'upstream', 'git@github.com:okoklabs/openlabstock.git'], { cwd: root });
    assert.equal(resolvePublicRemoteName('auto', root), 'upstream');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public source keeps standalone storage contracts and shared core, but excludes hosted adapters', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-boundary-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    const files = [
      'Dockerfile',
      'packages/contracts/package.json',
      'packages/contracts/src/storage/port.mjs',
      'packages/contracts/tests/storage-port.test.mjs',
      'packages/core/src/domain/inventory/expiry.mjs',
      'server.mjs',
      'src/server/composition/runtime.mjs',
      'src/server/shared-postgres-runtime.mjs',
      'src/server/supabase-context.mjs',
      'src/storage/open.mjs',
      'src/storage/sqlite.mjs',
      'src/storage/postgres.mjs',
      'src/storage/postgres-commands.mjs',
      'tests/storage-open.test.mjs',
      'tests/postgres-storage.test.mjs',
      'tests/runtime-composition.test.mjs',
      'tests/fine-oauth.test.mjs',
      'deploy/postgres/schema.sql',
      'scripts/migrate-sqlite-to-postgres.mjs',
    ];
    for (const file of files) {
      const target = path.join(root, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, 'fixture\n');
    }

    const publicPaths = allRepositoryPaths(root);
    assert.deepEqual(publicPaths, [
      'Dockerfile',
      'packages/contracts/package.json',
      'packages/contracts/src/storage/port.mjs',
      'packages/contracts/tests/storage-port.test.mjs',
      'packages/core/src/domain/inventory/expiry.mjs',
      'server.mjs',
      'src/server/composition/runtime.mjs',
      'src/storage/open.mjs',
      'src/storage/sqlite.mjs',
      'tests/storage-open.test.mjs',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public artifact removes hosted dependencies and fails closed when hosted mode is enabled', async () => {
  const input = JSON.stringify({
    name: 'openlabstock',
    dependencies: { astro: '7.0.0', pg: '8.16.3', '@supabase/supabase-js': '2.0.0' },
    devDependencies: { typescript: '5.9.3' },
  });
  const { packageText, removed } = createSelfHostedPackageJson(input);
  assert.deepEqual(removed, ['@supabase/supabase-js', 'pg']);
  assert.deepEqual(JSON.parse(packageText).dependencies, { astro: '7.0.0' });

  assert.doesNotThrow(() => assertPublicArtifact({
    packageText,
    lockText: "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      astro:\n        specifier: 7.0.0\n        version: 7.0.0\n",
    runtimeText: PUBLIC_SELF_HOSTED_RUNTIME,
    paths: ['server.mjs', 'src/server/composition/runtime.mjs'],
  }));

  const runtime = await import(`data:text/javascript;base64,${Buffer.from(PUBLIC_SELF_HOSTED_RUNTIME).toString('base64')}`);
  assert.equal(runtime.hostedRuntimeEnabled({}), false);
  assert.equal(runtime.fineAuthConfiguration({}).enabled, false);
  assert.equal(await runtime.loadSupabaseContext({}), null);
  await assert.rejects(
    runtime.openHostedRuntime({ environment: { SHARED_POSTGRES_API: 'true' } }),
    /self-hosted SQLite only/u,
  );
});

test('public artifact boundary rejects an unpruned hosted driver or runtime', () => {
  assert.throws(() => assertPublicArtifact({
    packageText: JSON.stringify({ dependencies: { pg: '8.16.3' } }),
    lockText: "importers:\n  .:\n    dependencies:\n      pg:\n        specifier: 8.16.3\n",
    runtimeText: "await import('../shared-postgres-runtime.mjs');",
    paths: ['src/server/shared-postgres-runtime.mjs'],
  }), /hosted dependency remains|still contains|self-hosted-only|hosted adapter|hosted-only file remains/u);
});

test('public artifact rejects Markdown links to hosted-only files removed from the snapshot', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-links-'));
  try {
    const files = {
      'README.md': '[deployment](docs/DEPLOYMENT_MODES.md) and [hosted ops](docs/INSTANCE_MANAGEMENT_AND_SCALE.md)\n',
      'docs/DEPLOYMENT_MODES.md': '# Public deployment modes\n',
      'package.json': JSON.stringify({ name: 'openlabstock', dependencies: {} }),
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
      'src/server/composition/runtime.mjs': PUBLIC_SELF_HOSTED_RUNTIME,
    };
    for (const [relative, text] of Object.entries(files)) {
      const target = path.join(root, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text);
    }
    await assert.rejects(async () => inspectPublicArtifact(root, Object.keys(files)), /broken public Markdown link: README\.md:1 -> docs\/INSTANCE_MANAGEMENT_AND_SCALE\.md/u);
    await writeFile(path.join(root, 'README.md'), '[deployment](docs/DEPLOYMENT_MODES.md)\n');
    assert.equal(inspectPublicArtifact(root, Object.keys(files)).publicFiles, Object.keys(files).length);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public artifact staging transforms only its copy and keeps the source tree untouched', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-artifact-'));
  const packageText = `${JSON.stringify({ dependencies: { astro: '7.0.0', pg: '8.16.3' } }, null, 2)}\n`;
  try {
    const files = {
      'package.json': packageText,
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      astro:\n        specifier: 7.0.0\n        version: 7.0.0\n",
      'pnpm-workspace.yaml': 'packages:\n  - .\n',
      'src/server/composition/runtime.mjs': 'export const hosted = true;\n',
    };
    for (const [relative, text] of Object.entries(files)) {
      const target = path.join(root, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text);
    }

    const artifact = preparePublicArtifactTree(Object.keys(files), { sourceRoot: root, regenerateLockfile: false });
    try {
      const publicPackage = await readFile(path.join(artifact.root, 'package.json'), 'utf8');
      const publicRuntime = await readFile(path.join(artifact.root, 'src/server/composition/runtime.mjs'), 'utf8');
      assert.deepEqual(JSON.parse(publicPackage).dependencies, { astro: '7.0.0' });
      assert.match(publicRuntime, /PUBLIC_SELF_HOSTED_RUNTIME/u);
      assert.equal(await readFile(path.join(root, 'package.json'), 'utf8'), packageText);
      assert.equal(await readFile(path.join(root, 'src/server/composition/runtime.mjs'), 'utf8'), files['src/server/composition/runtime.mjs']);
    } finally {
      artifact.cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public base refresh advances the remote-tracking ref instead of only FETCH_HEAD', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-refresh-'));
  const remote = path.join(workspace, 'public.git');
  const seed = path.join(workspace, 'seed');
  const local = path.join(workspace, 'local');
  try {
    execFileSync('git', ['init', '-q', '--bare', remote]);
    await mkdir(seed);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: seed });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: seed });
    execFileSync('git', ['config', 'user.name', 'OpenLabStock Test'], { cwd: seed });
    await writeFile(path.join(seed, 'README.md'), 'first\n');
    execFileSync('git', ['add', '.'], { cwd: seed });
    execFileSync('git', ['commit', '-qm', 'first'], { cwd: seed });
    execFileSync('git', ['remote', 'add', 'public', remote], { cwd: seed });
    execFileSync('git', ['push', '-q', 'public', 'main'], { cwd: seed });

    execFileSync('git', ['clone', '-q', '--branch', 'main', remote, local]);
    execFileSync('git', ['remote', 'rename', 'origin', 'public'], { cwd: local });
    const oldTracking = execFileSync('git', ['rev-parse', 'public/main'], { cwd: local, encoding: 'utf8' }).trim();

    await writeFile(path.join(seed, 'README.md'), 'second\n');
    execFileSync('git', ['add', '.'], { cwd: seed });
    execFileSync('git', ['commit', '-qm', 'second'], { cwd: seed });
    execFileSync('git', ['push', '-q', 'public', 'main'], { cwd: seed });
    const remoteHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: seed, encoding: 'utf8' }).trim();
    assert.notEqual(oldTracking, remoteHead);

    const refreshed = refreshPublicBase(local, 'public', 'main');
    assert.equal(refreshed, remoteHead);
    const branch = 'codex/public-sync-20261223-142233555';
    const options = parseArgs(['publish', '--branch', branch, '--update-sync', remoteHead]);
    assert.throws(() => assertSyncUpdate(options, refreshed, local), /未基于/);
    assertSyncUpdate(options, refreshed, seed);
    const git = (...args) => execFileSync('git', args, { cwd: seed, encoding: 'utf8' }).trim();
    const confirmed = { ...options, push: true, yes: true, ackHistoryReview: true };
    assert.throws(() => pushSyncUpdate(options, 'public', seed), /明确确认/);
    assert.throws(() => pushSyncUpdate(confirmed, 'public', seed), /直接基于/);
    git('commit', '--allow-empty', '-qm', 'candidate update');
    assert.throws(() => pushSyncUpdate(confirmed, 'public', seed), /已变化或已删除/);
    git('push', '-q', 'public', remoteHead + ':refs/heads/' + branch);
    pushSyncUpdate(confirmed, 'public', seed);
    const updated = git('rev-parse', 'HEAD');
    assert.throws(() => pushSyncUpdate(confirmed, 'public', seed), /已变化或已删除/);
    assert.deepEqual(git('ls-remote', '--heads', 'public').split('\n').sort(), [
      updated + '\trefs/heads/' + branch, remoteHead + '\trefs/heads/main',
    ].sort());
    assert.equal(execFileSync('git', ['rev-parse', 'public/main'], { cwd: local, encoding: 'utf8' }).trim(), remoteHead);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('public path scan blocks runtime data and browser results but permits example configuration and fixture credentials', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-publish-'));
  try {
    await mkdir(path.join(root, 'config'), { recursive: true });
    await mkdir(path.join(root, 'fixtures'), { recursive: true });
    await mkdir(path.join(root, 'warehouse-review-results'), { recursive: true });
    await writeFile(path.join(root, 'warehouse-review-results', '.last-run.json'), '{}\n');
    await writeFile(path.join(root, '.env.example'), 'PORT=4388\n');
    await writeFile(path.join(root, '.env.production'), 'PASSWORD=do-not-publish\n');
    await writeFile(path.join(root, 'config', 'warehouse-badge.key'), Buffer.alloc(32));
    await writeFile(path.join(root, 'config', 'safe.md'), 'Use https://user:secret@example.invalid/test only in a fixture.\n');
    const credentialUrl = ['https://', 'user', ':secret@', 'example.com/private\n'].join('');
    await writeFile(path.join(root, 'fixtures', 'server.txt'), credentialUrl);
    const allowed = scanPublicPaths(root, ['.env.example', 'config/safe.md']);
    assert.deepEqual(allowed.blocked, []);
    const blocked = scanPublicPaths(root, ['.env.production', 'fixtures/server.txt', 'warehouse-review-results/.last-run.json', 'config/warehouse-badge.key']);
    assert.equal(blocked.blocked.some((entry) => entry.path === '.env.production'), true);
    assert.equal(blocked.blocked.some((entry) => entry.path === 'fixtures/server.txt'), true);
    assert.equal(blocked.blocked.some((entry) => entry.path === 'warehouse-review-results/.last-run.json'), true);
    assert.equal(blocked.blocked.some((entry) => entry.path === 'config/warehouse-badge.key'), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public review scan suppresses only explicit dynamic or fixture credential assignments', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-review-'));
  try {
    await writeFile(path.join(root, 'dynamic.sh'), 'password="$(generate_password)"\ntoken="${TOKEN_VALUE}"\n');
    await writeFile(path.join(root, 'fixture.mjs'), "const config = { token: 'health-test-secret' };\n");
    await writeFile(path.join(root, 'review.mjs'), "const config = { token: 'productionCredentialValue' };\n");
    const result = scanPublicPaths(root, ['dynamic.sh', 'fixture.mjs', 'review.mjs']);
    assert.deepEqual(result.blocked, []);
    assert.deepEqual(result.review, [{
      path: 'review.mjs', reason: 'credential-like assignment (review the value)',
    }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('test account passwords skip low-confidence review but high-confidence secrets still block', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-test-fixture-'));
  try {
    await mkdir(path.join(root, 'tests'));
    await writeFile(path.join(root, 'tests', 'accounts.mjs'), "const account = { password: 'ordinaryTestPassword' };\n");
    const fakeToken = ['ghp', '_', 'A'.repeat(24)].join('');
    await writeFile(path.join(root, 'tests', 'token.mjs'), `const value = '${fakeToken}';\n`);
    const result = scanPublicPaths(root, ['tests/accounts.mjs', 'tests/token.mjs']);
    assert.deepEqual(result.review, []);
    assert.equal(result.blocked.some((entry) => entry.path === 'tests/token.mjs' && entry.reason === 'GitHub or API token'), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public scan blocks symbolic links instead of trusting their target contents', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-symlink-'));
  try {
    await writeFile(path.join(root, 'target.txt'), 'safe-looking target\n');
    try {
      await symlink('target.txt', path.join(root, 'linked.txt'));
    } catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error?.code)) {
        t.skip('Windows symlink creation is unavailable without the required privilege');
        return;
      }
      throw error;
    }
    const result = scanPublicPaths(root, ['linked.txt']);
    assert.deepEqual(result.blocked, [{
      path: 'linked.txt', reason: 'symbolic links are not allowed in public source candidates',
    }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('history findings are grouped without echoing matched secrets', () => {
  const newest = 'a'.repeat(40);
  const older = 'b'.repeat(40);
  const secret = ['ghp', '_', 'THIS_MUST_NOT_APPEAR_IN_OUTPUT'].join('');
  const findings = summarizeHistoryMatches('GitHub or API token', [
    `${older}:docs/example.md:8:${secret}`,
    `${newest}:docs/example.md:12:${secret}`,
    `${newest}:docs/example.md:20:${secret}`,
    `${newest}:scripts/public-publish.mjs:1:${secret}`,
  ].join('\n'), [newest, older]);

  assert.deepEqual(findings, [{
    path: 'history: docs/example.md',
    reason: 'GitHub or API token found in 2 reachable revision(s); newest evidence aaaaaaaa:12',
  }]);
  assert.equal(JSON.stringify(findings).includes(secret), false);
});

test('reviewed public-history fingerprints suppress only identical old evidence', () => {
  const known = {
    path: 'history: CLA.md',
    reason: 'private email provider marker found in 3 reachable revision(s); newest evidence 199c24c8:195',
  };
  const changed = { ...known, reason: known.reason.replace(':195', ':196') };
  const partitioned = partitionHistoryFindings([known, changed], [historyFindingFingerprint(known)]);
  assert.equal(partitioned.known.length, 1);
  assert.equal(partitioned.review.length, 1);
  assert.equal(partitioned.review[0].reason, changed.reason);
  assert.notEqual(partitioned.known[0].fingerprint, partitioned.review[0].fingerprint);
});

test('public source candidates omit tracked files deleted from the worktree', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-publish-git-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    await writeFile(path.join(root, 'kept.md'), 'kept\n');
    await writeFile(path.join(root, 'deleted.md'), 'deleted\n');
    execFileSync('git', ['add', 'kept.md', 'deleted.md'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture'], { cwd: root });
    execFileSync('git', ['rm', '-q', 'deleted.md'], { cwd: root });

    assert.deepEqual(allRepositoryPaths(root), ['kept.md']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public source snapshots use their own explicitly selected output directory', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-source-'));
  const outputDir = path.join(root, 'openlabstock-public-snapshots');
  try {
    await writeFile(path.join(root, 'README.md'), 'public source\n');
    const result = createPublicSourceArchive(['README.md'], { sourceRoot: root, outputDir });
    assert.equal(path.dirname(result.archivePath), outputDir);
    assert.match(path.basename(result.archivePath), /^openlabstock-public-source-\d{8}T\d{9}Z\.tar\.gz$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public publish recovery snapshot is checksum-verified and restricted to the OpenLabStock snapshot directory', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-recovery-'));
  const outputDir = path.join(root, 'snapshots');
  try {
    await mkdir(outputDir);
    await writeFile(path.join(root, 'README.md'), 'public source\n');
    const archive = createPublicSourceArchive(['README.md'], { sourceRoot: root, outputDir });
    assert.deepEqual(publicSourceRecovery(archive, { snapshotDir: outputDir }), {
      outputPath: archive.archivePath,
      archiveHash: archive.checksum,
      scope: 'public-source-tree-only',
    });
    await assert.rejects(async () => publicSourceRecovery(archive, { snapshotDir: path.join(root, 'wrong-snapshots') }), /专用快照目录/);
    await assert.rejects(async () => publicSourceRecovery({ ...archive, checksum: '0'.repeat(64) }, { snapshotDir: outputDir }), /SHA-256/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('public sync worktree is rooted at public main and replaces its tree exactly', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-public-sync-test-'));
  const repository = path.join(workspace, 'repository');
  const source = path.join(workspace, 'source');
  const output = path.join(workspace, 'snapshots');
  const branch = 'codex/public-sync-test';
  let sync = null;
  try {
    await mkdir(repository);
    await mkdir(source);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repository });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repository });
    execFileSync('git', ['config', 'user.name', 'OpenLabStock Test'], { cwd: repository });
    await writeFile(path.join(repository, 'README.md'), 'old public tree\n');
    await writeFile(path.join(repository, 'stale.md'), 'remove me\n');
    execFileSync('git', ['add', '.'], { cwd: repository });
    execFileSync('git', ['commit', '-qm', 'public base'], { cwd: repository });
    const publicBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
    execFileSync('git', ['update-ref', 'refs/remotes/upstream/main', publicBase], { cwd: repository });

    await writeFile(path.join(repository, 'private-history.txt'), 'must not become an ancestor\n');
    execFileSync('git', ['add', '.'], { cwd: repository });
    execFileSync('git', ['commit', '-qm', 'private-only commit'], { cwd: repository });
    const privateHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();

    await writeFile(path.join(source, 'README.md'), 'new public tree\n');
    await writeFile(path.join(source, 'NEW.md'), 'new file\n');
    sync = synchronizePublicWorktree({
      repositoryRoot: repository,
      sourceRoot: source,
      outputDir: output,
      remote: 'upstream',
      baseBranch: 'main',
      sourcePaths: ['NEW.md', 'README.md'],
      branch,
      verifyScripts: false,
    });
    assert.equal(sync.baseCommit, publicBase);
    assert.deepEqual(allRepositoryPaths(sync.worktree), ['NEW.md', 'README.md']);
    assert.ok(sync.staged.includes('stale.md'));
    execFileSync('git', ['commit', '-qm', 'public sync'], { cwd: sync.worktree });
    const parent = execFileSync('git', ['rev-parse', 'HEAD^'], { cwd: sync.worktree, encoding: 'utf8' }).trim();
    assert.equal(parent, publicBase);
    const privateAncestor = spawnSync('git', ['merge-base', '--is-ancestor', privateHead, 'HEAD'], {
      cwd: sync.worktree,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(privateAncestor.status, 1, privateAncestor.stderr);
  } finally {
    if (sync?.worktree) cleanupPublicWorktree(repository, sync.worktree, branch);
    await rm(workspace, { recursive: true, force: true });
  }
});

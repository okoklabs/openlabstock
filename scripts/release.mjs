import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { preparePublicArtifactTree } from './public-publish.mjs';
import { assertDockerContextComplete } from './release-archive.mjs';
import { createReleaseProvenance, writeReleaseProvenance } from './release-provenance.mjs';
import {
  AUDIT_MAX_AGE_MS,
  dependencyState,
  documentationState,
  evidenceIsFresh,
  licenseState,
  readDocumentationReceipt,
  readPublicBoundaryReceipt,
  readVerificationReceipt,
  repositoryState,
  verificationState,
} from './verification-state.mjs';
import { defaultReleasePaths, releaseArtifactNames, releaseBaseState, releaseTuple } from './release-version.mjs';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const packageJsonPath = join(rootDir, 'package.json');
const metadata = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
const version = String(metadata.version ?? '');
if (!releaseTuple(version) || !/^\d{4}\.\d{1,2}\.\d{1,2}-r[1-9]\d*$/.test(version)) {
  throw new Error(`package.json version must match YYYY.M.D-rN, got ${version || '(empty)'}`);
}

const artifactNames = releaseArtifactNames(version);
const defaultPaths = defaultReleasePaths(rootDir, version);
const releaseTag = artifactNames.releaseTag;
const args = process.argv.slice(2).filter((argument) => argument !== '--');
const outputArgIndex = args.indexOf('--output');
const manifestArgIndex = args.indexOf('--manifest');
const outputValue = outputArgIndex >= 0 ? args[outputArgIndex + 1] : defaultPaths.archivePath;
const manifestValue = manifestArgIndex >= 0 ? args[manifestArgIndex + 1] : defaultPaths.manifestPath;
if (!outputValue || outputValue.startsWith('--')) throw new Error('--output requires a file path');
if (manifestArgIndex >= 0 && (!manifestValue || manifestValue.startsWith('--'))) throw new Error('--manifest requires a file path');
const outputPath = resolve(rootDir, outputValue);
const manifestPath = resolve(rootDir, manifestValue);
if (basename(outputPath) !== artifactNames.archiveName) {
  throw new Error(`生产包文件名必须是 ${artifactNames.archiveName}；当前为 ${basename(outputPath)}`);
}
if (basename(manifestPath) !== artifactNames.manifestName) {
  throw new Error(`manifest 文件名必须是 ${artifactNames.manifestName}；当前为 ${basename(manifestPath)}`);
}

function assertReleaseBase() {
  const state = releaseBaseState(rootDir, version);
  if (state.issues.length) throw new Error(state.issues.join(' '));
}

if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: corepack pnpm run release [--output path.tar.gz] [--manifest path.txt]');
  console.log(`Current package version: ${version}`);
  process.exit(0);
}

assertReleaseBase();

if (existsSync(outputPath)) {
  throw new Error(`Release archive already exists: ${relative(rootDir, outputPath)}. Increment package.json version or choose a new --output path.`);
}
if (existsSync(manifestPath)) {
  throw new Error(`Release manifest already exists: ${relative(rootDir, manifestPath)}. Increment package.json version or choose a new --manifest path.`);
}

const releaseChecks = [
  {
    label: 'Naming',
    script: 'scripts/check-naming.mjs',
    fresh: () => false,
  },
  {
    label: 'Public-boundary',
    script: 'scripts/check-public-boundary.mjs',
    fresh: () => readPublicBoundaryReceipt(rootDir)?.fingerprint === repositoryState(rootDir).fingerprint,
  },
  {
    label: 'Documentation',
    script: 'scripts/check-docs.mjs',
    fresh: () => readDocumentationReceipt(rootDir)?.fingerprint === documentationState(rootDir).fingerprint,
  },
];
for (const checkDefinition of releaseChecks) {
  if (checkDefinition.fresh()) {
    console.log(`${checkDefinition.label} checks reused.`);
    continue;
  }
  const check = spawnSync(process.execPath, [checkDefinition.script], { cwd: rootDir, encoding: 'utf8', stdio: 'inherit' });
  if (check.error) throw check.error;
  if (check.status !== 0) process.exit(check.status ?? 1);
}

const receipt = readVerificationReceipt(rootDir);
if (!receipt) throw new Error('No verification receipt found. Run corepack pnpm run verify before creating a release.');
const currentVerification = verificationState(rootDir);
const currentDependencies = dependencyState(rootDir);
const currentLicenses = licenseState(rootDir);
if (receipt.version !== version) throw new Error(`Verified version ${receipt.version ?? '(unknown)'} does not match package version ${version}. Run corepack pnpm run verify again.`);
if (receipt.node !== process.version) throw new Error(`Verified Node ${receipt.node ?? '(unknown)'} does not match ${process.version}. Run corepack pnpm run verify again.`);
if (receipt.fingerprint !== currentVerification.fingerprint) {
  throw new Error('Runtime, tests, dependencies, build output, or deployment files changed after verification. Run corepack pnpm run verify again.');
}
if (!evidenceIsFresh(receipt.licenses, currentLicenses)) throw new Error('License verification evidence is missing or stale. Run corepack pnpm run verify again.');
if (!evidenceIsFresh(receipt.audit, currentDependencies, { maxAgeMs: AUDIT_MAX_AGE_MS, node: process.version })) throw new Error('Production dependency audit is missing, stale, or older than 24 hours. Run corepack pnpm run verify again.');

const allowedRoots = [
  '.dockerignore', '.env.docker.example', 'AGENTS.md', 'astro.config.mjs', 'compose.yaml',
  'CHANGELOG.md', 'CLA.md', 'CODE_OF_CONDUCT.md', 'COMMERCIAL.md', 'CONTRIBUTING.md', 'DEPLOYMENT.md',
  'Dockerfile', 'GOVERNANCE.md', 'LICENSE', 'NOTICE', 'PRODUCT_REVIEW.md', 'README.md', 'README.en.md', 'ROADMAP.md',
  'SECURITY.md', 'SUPPORT.md', 'THIRD_PARTY_NOTICES.md', 'TODO.md', 'TRADEMARKS.md',
  'package.json', 'password.mjs', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'server.mjs', 'storage.mjs',
  '.github', 'deploy', 'dist', 'docs', 'packages/contracts', 'packages/core', 'public', 'scripts', 'src', 'tests',
];
const excludedReleasePaths = new Set([
  'docs/private', 'docs/DEPLOYMENT_OPERATIONS.md', 'docs/INSTANCE_MANAGEMENT_AND_SCALE.md',
  'deploy/postgres', 'tests',
  'scripts/benchmark-multitenant.mjs', 'scripts/migrate-sqlite-to-postgres.mjs',
  'src/server/postgres-inventory-api.mjs', 'src/server/shared-postgres-handler.mjs',
  'src/server/shared-postgres-runtime.mjs', 'src/server/supabase-context.mjs', 'src/server/supabase-team-access.mjs',
]);
function isExcluded(relativePath) {
  const normalized = relativePath.replaceAll('\\', '/').replace(/\/$/, '');
  return [...excludedReleasePaths].some((excluded) => normalized === excluded || normalized.startsWith(`${excluded}/`));
}
function isForbidden(relativePath) {
  const normalized = relativePath.replaceAll('\\', '/');
  const segments = normalized.split('/');
  if (segments.some((segment) => ['.git', 'node_modules', 'data', 'backups'].includes(segment))) return true;
  const basename = segments.at(-1) ?? '';
  if ((basename === '.env' || basename.startsWith('.env.')) && !basename.endsWith('.example')) return true;
  return /(?:\.sqlite(?:-(?:shm|wal))?|\.log|\.tar\.gz)$/i.test(basename);
}

function collectFiles(relativePath) {
  if (isExcluded(relativePath)) return [];
  const absolutePath = join(rootDir, relativePath);
  if (!existsSync(absolutePath)) throw new Error(`Required release path is missing: ${relativePath}`);
  const stat = lstatSync(absolutePath);
  if (stat.isFile()) return [relativePath.replaceAll('\\', '/')];
  if (!stat.isDirectory()) throw new Error(`Release path is not a regular file or directory: ${relativePath}`);
  const result = [];
  for (const entry of readdirSync(absolutePath, { withFileTypes: true })) {
    const child = `${relativePath}/${entry.name}`;
    if (isExcluded(child)) continue;
    if (isForbidden(child)) throw new Error(`Forbidden path found under release roots: ${child}`);
    if (entry.isDirectory()) result.push(...collectFiles(child));
    else if (entry.isFile()) result.push(child.replaceAll('\\', '/'));
    else throw new Error(`Unsupported filesystem entry in release roots: ${child}`);
  }
  return result;
}

const files = [...new Set(allowedRoots.flatMap(collectFiles))].sort();
const sourceFingerprint = repositoryState(rootDir).fingerprint;
const releaseProvenance = createReleaseProvenance({
  appVersion: version,
  githubActions: process.env.GITHUB_ACTIONS === 'true',
  githubSha: process.env.GITHUB_SHA,
  sourceCommit: process.env.OPENLABSTOCK_SOURCE_COMMIT,
});
const required = [
  '.dockerignore', '.env.docker.example', 'Dockerfile', 'compose.yaml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'dist/index.html', 'server.mjs', 'storage.mjs', 'password.mjs', 'scripts/backup.mjs',
  'scripts/pair-backup.mjs', 'scripts/restore-backup.mjs',
  'dist/warehouse/index.html', 'src/server/warehouse-terminal.mjs',
  'src/server/portable-workspace.mjs', 'src/server/portable-backup.mjs', 'src/components/FirstLedger.astro',
  'src/server/windows-update.mjs', 'scripts/release-version.mjs', 'src/server/backup-copy.mjs',
  'src/server/warehouse-sync.mjs', 'src/server/warehouse-migration.mjs', 'src/server/warehouse-identity.mjs',
  'src/server/member-badge.mjs',
  'src/server/warehouse-merge.mjs',
  'src/server/warehouse-merge-http.mjs',
  'packages/contracts/src/warehouse/migration.mjs', 'packages/core/src/domain/inventory/migration.mjs',
  'packages/contracts/src/warehouse/history.mjs',
  'packages/core/src/application/inventory/merge-preview.mjs',
  'packages/core/src/application/inventory/warehouse-transfer.mjs',
  'src/storage/warehouse-sync.mjs', 'src/storage/warehouse-catalog.mjs', 'src/storage/material-labels.mjs',
  'src/storage/warehouse-balances.mjs',
  'src/server/warehouse-allocation.mjs',
  'scripts/instance-agent.mjs', 'scripts/instance-registry.mjs', 'scripts/reset-owner-password.mjs', 'package.json', 'packages/contracts/package.json', 'packages/core/package.json', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md',
  'README.md', 'DEPLOYMENT.md', 'AGENTS.md',
  'deploy/openlabstock.sh', 'deploy/openlabstock.service', 'deploy/systemd/install-openlabstock.sh', 'deploy/systemd/update-openlabstock.sh',
  'deploy/systemd/openlabstock-backup.service', 'deploy/systemd/openlabstock-backup.timer',
];
for (const entry of required) {
  if (!files.includes(entry)) throw new Error(`Release file list is missing required entry: ${entry}`);
}

mkdirSync(dirname(outputPath), { recursive: true });
mkdirSync(dirname(manifestPath), { recursive: true });

const publicArtifact = preparePublicArtifactTree(files, { sourceRoot: rootDir });
try {
  const artifactFiles = writeReleaseProvenance(publicArtifact.root, publicArtifact.paths, releaseProvenance);
  assertDockerContextComplete(artifactFiles, readFileSync(join(publicArtifact.root, 'Dockerfile'), 'utf8'));
  const tar = spawnSync('tar', ['-czf', outputPath, '-C', publicArtifact.root, '--files-from=-'], {
    input: `${artifactFiles.join('\n')}\n`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (tar.error) throw tar.error;
  if (tar.status !== 0) throw new Error(`tar failed (${tar.status}): ${String(tar.stderr).trim()}`);

  const listing = spawnSync('tar', ['-tzf', outputPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (listing.error) throw listing.error;
  if (listing.status !== 0) throw new Error(`tar listing failed (${listing.status}): ${String(listing.stderr).trim()}`);
  const archivedFiles = String(listing.stdout).split(/\r?\n/).filter(Boolean).sort();
  assertDockerContextComplete(archivedFiles, readFileSync(join(publicArtifact.root, 'Dockerfile'), 'utf8'));
  for (const entry of required) {
    if (!archivedFiles.includes(entry)) throw new Error(`Archive is missing required entry: ${entry}`);
  }
  for (const entry of archivedFiles) {
    if (isForbidden(entry)) throw new Error(`Archive contains a forbidden entry: ${entry}`);
  }

  const smoke = spawnSync(process.execPath, ['scripts/release-smoke.mjs', outputPath], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (smoke.error || smoke.status !== 0) {
    if (existsSync(outputPath)) unlinkSync(outputPath);
    if (smoke.error) throw smoke.error;
    throw new Error(`Release smoke test failed (${smoke.status})`);
  }
  if (repositoryState(rootDir).fingerprint !== sourceFingerprint) {
    unlinkSync(outputPath);
    throw new Error('Repository files changed while the release archive was being created. Run verification and release again.');
  }

  const hash = createHash('sha256').update(readFileSync(outputPath)).digest('hex').toUpperCase();
  const manifest = [
    `package: ${metadata.name}`,
    `version: ${version}`,
    `release: ${releaseTag}`,
    `archive: ${basename(outputPath)}`,
    `sha256: ${hash}`,
    `source-sha256: ${sourceFingerprint}`,
    `source-commit: ${releaseProvenance.sourceCommit || 'unavailable'}`,
    `entries: ${archivedFiles.length}`,
    '',
    ...archivedFiles,
    '',
  ].join('\n');
  writeFileSync(manifestPath, manifest, 'utf8');
  console.log(manifest);
  console.log(`Release archive: ${outputPath}`);
  console.log(`Release manifest: ${manifestPath}`);
} catch (error) {
  if (existsSync(outputPath)) unlinkSync(outputPath);
  throw error;
} finally {
  publicArtifact.cleanup();
}

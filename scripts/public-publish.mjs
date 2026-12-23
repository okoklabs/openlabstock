import { createHash } from 'node:crypto';
import {
  existsSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareReleaseVersions, packageVersionAt } from './release-version.mjs';
import { createSelfHostedPackageJson, inspectPublicArtifact, PUBLIC_SELF_HOSTED_RUNTIME } from './public-artifact-contract.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const publicSnapshotDir = path.resolve(rootDir, '..', 'openlabstock-public-snapshots');
const publicOwner = 'okoklabs';
const publicRepository = 'openlabstock';
const defaultRemote = 'auto';
const defaultBranch = 'main';
const childProcessMaxBuffer = 64 * 1024 * 1024;
const publicHistoryBaselinePath = path.join(rootDir, '.github', 'public-history-baseline.json');

// These adapters and their integration fixtures are owned by the private
// hosted deployment. The public repository ships the shared core and the
// SQLite self-hosted application, not OKK tenant credentials or PostgreSQL
// runtime implementation.
const hostedOnlyPublicPathPatterns = [
  /^deploy\/postgres\//i,
  /^docs\/INSTANCE_MANAGEMENT_AND_SCALE\.md$/i,
  /^scripts\/(?:benchmark-multitenant|migrate-sqlite-to-postgres)\.mjs$/i,
  /^src\/server\/(?:postgres-|shared-postgres-|supabase-)/i,
  /^src\/storage\/postgres(?:-[^/]+)?\.mjs$/i,
  /^tests\/(?:benchmark-multitenant|fine-oauth|migrate-sqlite-to-postgres|postgres-.*|shared-postgres-.*|supabase-.*|runtime-composition)\.test\.mjs$/i,
];

const forbiddenPathPatterns = [
  /(^|\/)(?:data|backups|handoffs|docs\/private)(?:\/|$)/i,
  /(^|\/)(?:playwright-report|test-results|warehouse-[^/]+-results)(?:\/|$)/i,
  /(^|\/)(?:\.env(?:\..*)?|.*\.sqlite(?:-(?:shm|wal))?|.*\.tar\.gz|.*\.manifest\.txt|.*\.log)$/i,
  /(^|\/)warehouse-badge\.key$/i,
  /(^|\/)(?:\.git|node_modules|dist|\.astro)(?:\/|$)/i,
];

const forbiddenContentPatterns = [
  { label: 'private email provider marker', pattern: /ImprovMX/i },
  { label: 'private maintainer email', pattern: /okoklabs@outlook\.com/i },
  { label: 'production public IP', pattern: /(?:^|[^\d])8\.218\.237\.160(?:[^\d]|$)/ },
  { label: 'private network IP', pattern: /(?:^|[^\d])172\.19\.\d{1,3}\.\d{1,3}(?:[^\d]|$)/ },
  { label: 'production application path', pattern: /\/opt\/sysulab(?:[\s/]|$)/i },
  { label: 'production data path', pattern: /\/var\/lib\/sysulab(?:[\s/]|$)/i },
  { label: 'production systemd service', pattern: /\bsysulab\.service\b/i },
  { label: 'private production domain', pattern: /\bsysulab\.com\b/i },
  { label: 'private key material', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/i },
  { label: 'GitHub or API token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/ },
  { label: 'credential embedded in URL', kind: 'credentialUrl', pattern: /https?:\/\/[^\s/@:]+:[^\s/@]+@([^\s/]+)/ig },
];

const reviewPatterns = [
  {
    label: 'credential-like assignment (review the value)',
    kind: 'credentialAssignment',
    pattern: /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*(["'])([^"'\n]{6,})\1/ig,
  },
  { label: 'bearer credential (review the value)', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i },
];

function fail(message) {
  throw new Error(message);
}

function run(command, args, { cwd = rootDir, input = undefined, inherit = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: childProcessMaxBuffer,
    stdio: inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    ...(process.platform === 'win32' && command.endsWith('.cmd') ? { shell: true } : {}),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr ?? result.stdout ?? '').trim();
    fail(`${command} ${args.join(' ')} failed (${result.status}): ${detail || 'no error output'}`);
  }
  return String(result.stdout ?? '');
}

function tryRun(command, args, { cwd = rootDir } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: childProcessMaxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(process.platform === 'win32' && command.endsWith('.cmd') ? { shell: true } : {}),
  });
  return { status: result.status, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? ''), error: result.error };
}

function git(args, options = {}) {
  return run('git', args, options);
}

export function refreshPublicBase(repositoryRoot, remote, branch, { inherit = false } = {}) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(remote ?? ''))) fail(`无效 Git 远程名称：${remote || '(empty)'}`);
  if (!/^[A-Za-z0-9._/-]+$/.test(String(branch ?? '')) || String(branch).includes('..')) {
    fail(`无效公开分支名称：${branch || '(empty)'}`);
  }
  const destination = `refs/remotes/${remote}/${branch}`;
  run('git', [
    'fetch', remote,
    `+refs/heads/${branch}:${destination}`,
    '--prune', '--no-tags',
  ], { cwd: repositoryRoot, inherit });
  return run('git', ['rev-parse', `${destination}^{commit}`], { cwd: repositoryRoot }).trim();
}

function nulList(raw) {
  return String(raw).split('\0').filter(Boolean);
}

function normalizeRemote(raw) {
  const value = String(raw ?? '').trim();
  let host = '';
  let repositoryPath = '';
  const ssh = value.includes('://') ? null : /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(value);
  if (ssh) {
    host = ssh[1].toLowerCase();
    repositoryPath = ssh[2];
  } else {
    let url;
    try { url = new URL(value); } catch { return { valid: false, raw: value, reason: 'remote URL is not valid' }; }
    host = url.hostname.toLowerCase();
    repositoryPath = url.pathname.replace(/^\/+/, '');
  }
  repositoryPath = repositoryPath.replace(/\.git\/?$/, '').replace(/\/+$/, '');
  const segments = repositoryPath.split('/').filter(Boolean);
  const owner = segments[0] ?? '';
  const repository = segments[1] ?? '';
  const valid = host === 'github.com' && owner === publicOwner && repository === publicRepository && segments.length === 2;
  return {
    valid,
    raw: value,
    host,
    owner,
    repository,
    canonical: `https://github.com/${owner}/${repository}.git`,
    reason: valid ? '' : `must target github.com/${publicOwner}/${publicRepository}.git`,
  };
}

export function redactRemote(raw) {
  const parsed = normalizeRemote(raw);
  return parsed.host && parsed.owner && parsed.repository
    ? `${parsed.host}/${parsed.owner}/${parsed.repository}`
    : '<redacted remote>';
}

export function validatePublicRemote(raw) {
  const parsed = normalizeRemote(raw);
  if (!parsed.valid) fail(`公开发布已拒绝：远程地址 ${redactRemote(raw)} ${parsed.reason}`);
  return parsed;
}

function remoteUrls(remote, repositoryRoot = rootDir) {
  const fetchResult = tryRun('git', ['remote', 'get-url', remote], { cwd: repositoryRoot });
  const pushResult = tryRun('git', ['remote', 'get-url', '--push', remote], { cwd: repositoryRoot });
  if (fetchResult.status !== 0) fail(`找不到 Git 远程 ${remote}`);
  if (pushResult.status !== 0) fail(`无法读取 Git 远程 ${remote} 的推送地址`);
  return { fetch: fetchResult.stdout.trim(), push: pushResult.stdout.trim() };
}

export function resolvePublicRemoteName(requested = defaultRemote, repositoryRoot = rootDir) {
  if (requested && requested !== 'auto') return requested;
  const listed = tryRun('git', ['remote'], { cwd: repositoryRoot });
  const candidates = ['upstream', 'origin', ...String(listed.stdout ?? '').split(/\r?\n/).filter(Boolean)];
  for (const candidate of [...new Set(candidates)]) {
    try {
      const urls = remoteUrls(candidate, repositoryRoot);
      if (normalizeRemote(urls.fetch).valid && normalizeRemote(urls.push).valid) return candidate;
    } catch {
      // Missing or malformed candidates are skipped; the final error stays actionable.
    }
  }
  fail('找不到指向 github.com/okoklabs/openlabstock.git 的规范公共远程；请添加 upstream 或使用 --remote 指定。');
}

function assertPublicRemote(remote) {
  const urls = remoteUrls(remote);
  const fetch = validatePublicRemote(urls.fetch);
  const push = validatePublicRemote(urls.push);
  if (fetch.canonical !== push.canonical) fail(`公开发布已拒绝：${remote} 的 fetch/push 地址不一致`);
  return { name: remote, fetch: redactRemote(urls.fetch), push: redactRemote(urls.push), canonical: fetch.canonical };
}

function packageVersion() {
  const metadata = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  return String(metadata.version ?? '');
}

function assertVersionNotOlderThanPublicBase(remote, branch) {
  const current = packageVersion();
  const baseRef = `${remote}/${branch}`;
  const publicVersion = packageVersionAt(rootDir, baseRef);
  if (!publicVersion) {
    fail(`无法从 ${baseRef}:package.json 读取公开版本。请先成功刷新规范公共远程，再检查或准备发布。`);
  }
  if (publicVersion && compareReleaseVersions(current, publicVersion) === -1) {
    fail(`当前 package.json 版本 ${current} 早于 ${baseRef} 的 ${publicVersion}。请先升版或安全同步公开主线，禁止向公开仓库发布旧版本。`);
  }
  return { currentVersion: current, upstreamVersion: publicVersion };
}

function worktreePaths() {
  const tracked = nulList(git(['diff', '--name-only', '--diff-filter=ACDMRTUXB', 'HEAD', '-z']));
  const untracked = nulList(git(['ls-files', '--others', '--exclude-standard', '-z']));
  return [...new Set([...tracked, ...untracked])].sort();
}

function stagedPaths() {
  return nulList(git(['diff', '--cached', '--name-only', '--diff-filter=ACDMRTUXB', '-z'])).sort();
}

export function allRepositoryPaths(repositoryRoot = rootDir) {
  const candidates = nulList(run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repositoryRoot }));
  return candidates.filter((rawPath) => {
    const normalized = String(rawPath).replaceAll('\\', '/').replace(/^\.\//, '');
    if (hostedOnlyPublicPathPatterns.some((pattern) => pattern.test(normalized))) return false;
    try {
      const stat = lstatSync(path.join(repositoryRoot, normalized));
      return stat.isFile() || stat.isSymbolicLink();
    } catch {
      // A tracked file may have been deleted from the worktree. It must not
      // enter the source archive; the public sync worktree already starts
      // from the public base and will preserve that deletion naturally.
      return false;
    }
  }).sort();
}

function readTextIfSafe(filePath) {
  if (!existsSync(filePath)) return null;
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.size > 5_000_000) return null;
  const buffer = readFileSync(filePath);
  if (buffer.includes(0)) return null;
  return buffer.toString('utf8');
}

function contentMatches(entry, text) {
  if (entry.kind !== 'credentialUrl') return entry.pattern.test(text);
  for (const match of text.matchAll(entry.pattern)) {
    const host = String(match[1] ?? '').toLowerCase().replace(/[).,;]+$/, '');
    if (!(host === 'localhost' || host === '127.0.0.1' || host.endsWith('.invalid'))) return true;
  }
  return false;
}

function isExplicitFixtureValue(value) {
  const normalized = String(value ?? '').trim();
  if (/^\$(?:\(|\{|[A-Za-z_])/.test(normalized)) return true;
  return /^[A-Za-z0-9._-]+$/.test(normalized)
    && /(?:^|[._-])(?:test|smoke|fixture|example|dummy|placeholder|wrong)(?:[._-]|$)/i.test(normalized);
}

function reviewMatches(entry, text, normalizedPath) {
  if (entry.kind !== 'credentialAssignment') return entry.pattern.test(text);
  // Unit and integration tests intentionally contain passwords for synthetic
  // accounts. High-confidence token, key, and credential-URL rules still run
  // above and remain blocking in tests as well.
  if (/^tests\//i.test(normalizedPath)) return false;
  for (const match of text.matchAll(entry.pattern)) {
    if (!isExplicitFixtureValue(match[2])) return true;
  }
  return false;
}

export function scanPublicPaths(repositoryRoot, paths) {
  const blocked = [];
  const review = [];
  for (const rawPath of [...new Set(paths)].sort()) {
    const normalized = String(rawPath).replaceAll('\\', '/').replace(/^\.\//, '');
    const absolutePath = path.join(repositoryRoot, normalized);
    try {
      if (lstatSync(absolutePath).isSymbolicLink()) {
        blocked.push({ path: normalized, reason: 'symbolic links are not allowed in public source candidates' });
        continue;
      }
    } catch {
      blocked.push({ path: normalized, reason: 'candidate path is missing or unreadable' });
      continue;
    }
    if (normalized === 'scripts/check-public-boundary.mjs' || normalized === 'scripts/public-publish.mjs') continue;
    const basename = normalized.split('/').at(-1) ?? '';
    const isExampleEnvironment = /^\.env(?:\..+)?\.example$/i.test(basename);
    if (forbiddenPathPatterns.some((pattern) => pattern.test(normalized)) && !isExampleEnvironment) {
      blocked.push({ path: normalized, reason: 'forbidden path' });
      continue;
    }
    const text = readTextIfSafe(path.join(repositoryRoot, normalized));
    if (text === null) continue;
    for (const entry of forbiddenContentPatterns) {
      if (contentMatches(entry, text)) blocked.push({ path: normalized, reason: entry.label });
    }
    for (const entry of reviewPatterns) {
      if (reviewMatches(entry, text, normalized)) review.push({ path: normalized, reason: entry.label });
    }
  }
  return { blocked, review };
}

export function summarizeHistoryMatches(label, output, commitOrder = []) {
  const rank = new Map(commitOrder.map((commit, index) => [commit, index]));
  const grouped = new Map();
  for (const line of String(output ?? '').split(/\r?\n/).filter(Boolean)) {
    const match = /^([0-9a-f]{40,64}):(.+?):(\d+):(.*)$/i.exec(line);
    if (!match) continue;
    const [, commit, filePath, lineNumber] = match;
    if (/^scripts\/(?:check-public-boundary|public-publish)\.mjs$/i.test(filePath)) continue;
    const key = `${label}\0${filePath}`;
    const existing = grouped.get(key) ?? {
      path: `history: ${filePath}`,
      label,
      revisions: new Set(),
      newestCommit: commit,
      newestLine: Number(lineNumber),
      newestRank: rank.get(commit) ?? Number.MAX_SAFE_INTEGER,
    };
    existing.revisions.add(commit);
    const currentRank = rank.get(commit) ?? Number.MAX_SAFE_INTEGER;
    if (currentRank < existing.newestRank) {
      existing.newestCommit = commit;
      existing.newestLine = Number(lineNumber);
      existing.newestRank = currentRank;
    }
    grouped.set(key, existing);
  }
  return [...grouped.values()].map((finding) => ({
    path: finding.path,
    reason: `${finding.label} found in ${finding.revisions.size} reachable revision(s); newest evidence ${finding.newestCommit.slice(0, 8)}:${finding.newestLine}`,
  }));
}

export function historyFindingFingerprint(finding) {
  return createHash('sha256').update(`${finding.path}\0${finding.reason}`).digest('hex').toUpperCase();
}

export function partitionHistoryFindings(findings, acknowledgedFingerprints = []) {
  const acknowledged = new Set(acknowledgedFingerprints.map((entry) => String(entry).toUpperCase()));
  const known = [];
  const review = [];
  for (const finding of findings) {
    const fingerprint = historyFindingFingerprint(finding);
    (acknowledged.has(fingerprint) ? known : review).push({ ...finding, fingerprint });
  }
  return { known, review };
}

function readPublicHistoryBaseline() {
  if (!existsSync(publicHistoryBaselinePath)) return [];
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(publicHistoryBaselinePath, 'utf8'));
  } catch {
    fail('公开历史复核基线不是有效 JSON');
  }
  if (baseline?.format !== 1 || !Array.isArray(baseline.acknowledged)
    || baseline.acknowledged.some((entry) => !/^[A-F0-9]{64}$/i.test(String(entry)))) {
    fail('公开历史复核基线格式无效');
  }
  return baseline.acknowledged;
}

export function scanGitHistory(ref = 'HEAD') {
  const commits = String(tryRun('git', ['rev-list', ref]).stdout ?? '').split(/\r?\n/).filter(Boolean);
  if (commits.length === 0) return { blocked: [], commits: 0 };
  const historyExpressions = [
    ['private email provider marker', 'ImprovMX'],
    ['private maintainer email', 'okoklabs@outlook\\.com'],
    ['production public IP', '8\\.218\\.237\\.160'],
    ['private network IP', '172\\.19\\.'],
    ['production application path', '/opt/sysulab'],
    ['production data path', '/var/lib/sysulab'],
    ['production systemd service', 'sysulab\\.service'],
    ['private production domain', 'sysulab\\.com'],
    ['private key material', '-----BEGIN .*PRIVATE KEY-----'],
    ['GitHub or API token', '(gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]{12,}'],
    ['credential embedded in URL', 'https?://[^[:space:]/@:]+:[^[:space:]/]+@'],
  ];
  const blocked = [];
  for (const [label, expression] of historyExpressions) {
    const result = tryRun('git', ['grep', '-I', '-n', '-E', '-i', '-e', expression, ...commits]);
    if (result.status === 1) continue;
    if (result.status !== 0) {
      blocked.push({ path: `git history (${ref})`, reason: `${label}: ${result.stderr.trim() || 'history scan failed'}` });
      continue;
    }
    blocked.push(...summarizeHistoryMatches(label, result.stdout, commits));
    if (blocked.length >= 80) break;
  }
  return { blocked: blocked.slice(0, 80), commits: commits.length };
}

function printFindings(label, findings, { blocking = false } = {}) {
  if (findings.length === 0) return;
  console.log(`${label}:`);
  const visible = findings.slice(0, 20);
  for (const finding of visible) console.log(`- ${finding.path}: ${finding.reason}`);
  if (findings.length > visible.length) {
    const suffix = blocking ? '发布仍会停止' : '完整摘要会写入仓库外的检查清单';
    console.log(`- … 其余 ${findings.length - visible.length} 项已省略；${suffix}`);
  }
}

function runScript(label, script, args = []) {
  console.log(`\n== ${label} ==`);
  run(process.execPath, [path.join(rootDir, script), ...args], { inherit: true });
}

function runPnpm(args, { cwd = rootDir } = {}) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath) return run(process.execPath, [npmExecPath, ...args], { cwd, inherit: true });
  const candidates = process.platform === 'win32'
    ? [['cmd.exe', ['/d', '/s', '/c', 'corepack', 'pnpm', ...args]], ['cmd.exe', ['/d', '/s', '/c', 'pnpm', ...args]]]
    : [['corepack', ['pnpm', ...args]], ['pnpm', args]];
  let lastError = null;
  for (const [command, commandArgs] of candidates) {
    const result = tryRun(command, commandArgs, { cwd });
    if (!result.error && result.status === 0) {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      return result.stdout;
    }
    if (!result.error) {
      throw new Error(`${command} ${commandArgs.join(' ')} failed (${result.status}): ${result.stderr || result.stdout || 'no error output'}`);
    }
    lastError = result.error;
  }
  throw lastError ?? new Error('无法找到 pnpm 或 Corepack');
}

export function preparePublicArtifactTree(sourcePaths, { sourceRoot = rootDir, regenerateLockfile = true } = {}) {
  const paths = [...new Set(sourcePaths.map((entry) => String(entry).replaceAll('\\', '/').replace(/^\.\//u, '')))].sort();
  const hasPublicAppInputs = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'src/server/composition/runtime.mjs']
    .every((entry) => paths.includes(entry));
  if (!hasPublicAppInputs) return { root: sourceRoot, paths, cleanup() {} };

  const stagingRoot = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-public-artifact-'));
  try {
    for (const relativePath of paths) {
      if (path.isAbsolute(relativePath) || relativePath.split('/').some((segment) => segment === '..' || segment === '')) {
        fail(`公开候选文件路径无效：${relativePath}`);
      }
      const sourcePath = path.join(sourceRoot, relativePath);
      const sourceStat = lstatSync(sourcePath);
      if (!sourceStat.isFile()) fail(`公开候选必须是普通文件：${relativePath}`);
      const targetPath = path.join(stagingRoot, relativePath);
      mkdirSync(path.dirname(targetPath), { recursive: true });
      copyFileSync(sourcePath, targetPath);
    }

    const packagePath = path.join(stagingRoot, 'package.json');
    const selfHostedPackage = createSelfHostedPackageJson(readFileSync(packagePath, 'utf8'));
    writeFileSync(packagePath, selfHostedPackage.packageText, 'utf8');
    writeFileSync(path.join(stagingRoot, 'src/server/composition/runtime.mjs'), PUBLIC_SELF_HOSTED_RUNTIME, 'utf8');

    if (regenerateLockfile) {
      runPnpm(['install', '--lockfile-only', '--offline', '--ignore-scripts'], { cwd: stagingRoot });
    }
    inspectPublicArtifact(stagingRoot, paths);
    return {
      root: stagingRoot,
      paths,
      removedHostedDependencies: selfHostedPackage.removed,
      cleanup() { rmSync(stagingRoot, { recursive: true, force: true }); },
    };
  } catch (error) {
    rmSync(stagingRoot, { recursive: true, force: true });
    throw error;
  }
}

function runPreflight({ full = false } = {}) {
  const diff = tryRun('git', ['diff', '--check']);
  if (diff.status !== 0) fail(`git diff --check failed:\n${diff.stdout}${diff.stderr}`);
  const cachedDiff = tryRun('git', ['diff', '--cached', '--check']);
  if (cachedDiff.status !== 0) fail(`git diff --cached --check failed:\n${cachedDiff.stdout}${cachedDiff.stderr}`);
  runScript('naming', 'scripts/check-naming.mjs');
  runScript('public boundary', 'scripts/check-public-boundary.mjs');
  runScript('documentation', 'scripts/check-docs.mjs');
  console.log('\n== licenses ==');
  runPnpm(['run', 'check:licenses']);
  if (full) {
    console.log('\n== full verification ==');
    runPnpm(['run', 'verify:auto', '--', '--full']);
  }
}

function scanOrFail(paths, label) {
  const findings = scanPublicPaths(rootDir, paths);
  printFindings(`${label} blocked`, findings.blocked, { blocking: true });
  printFindings(`${label} manual review`, findings.review);
  if (findings.blocked.length) fail(`${label} contains content that cannot be published publicly`);
  return findings;
}

function publicBaseHistory(ref) {
  const findings = scanGitHistory(ref);
  const partitioned = partitionHistoryFindings(findings.blocked, readPublicHistoryBaseline());
  if (partitioned.known.length) {
    console.log(`公开基线历史：${partitioned.known.length} 项已审查旧证据与指纹基线一致，未重复展开。`);
  }
  if (partitioned.review.length) {
    console.warn(`公开基线 ${ref} 的历史包含已存在的敏感标记；本次同步不会把本地私有历史带入公开仓库，但建议另行审查公开仓库历史。`);
    printFindings('公开基线新增历史提示', partitioned.review);
  }
  return {
    blocked: partitioned.review.map(({ fingerprint, ...finding }) => finding),
    acknowledged: partitioned.known.length,
    commits: findings.commits,
  };
}

function timestamp() {
  return new Date().toISOString().replaceAll('-', '').replaceAll(':', '').replace('.', '');
}

function hashJson(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').toUpperCase();
}

function hashFile(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex').toUpperCase();
}

export function createPublicSourceArchive(paths, { sourceRoot = rootDir, outputDir = publicSnapshotDir } = {}) {
  mkdirSync(outputDir, { recursive: true });
  const timestampValue = timestamp();
  const archivePath = path.join(outputDir, `openlabstock-public-source-${timestampValue}.tar.gz`);
  const checksumPath = `${archivePath}.sha256`;
  const partialPath = `${archivePath}.partial-${process.pid}`;
  if (existsSync(archivePath) || existsSync(checksumPath)) {
    fail(`公开源码快照已存在，拒绝覆盖：${archivePath}`);
  }
  const artifact = preparePublicArtifactTree(paths, { sourceRoot });
  try {
    const tar = spawnSync('tar', ['-czf', partialPath, '-C', artifact.root, '--files-from=-'], {
      input: `${artifact.paths.join('\n')}\n`,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: childProcessMaxBuffer,
    });
    if (tar.error) throw tar.error;
    if (tar.status !== 0) fail(`公开源码快照生成失败：${String(tar.stderr ?? '').trim()}`);
    renameSync(partialPath, archivePath);
    const checksum = hashFile(archivePath);
    writeFileSync(checksumPath, `${checksum}  ${path.basename(archivePath)}\n`, { encoding: 'utf8', flag: 'wx' });
    return { archivePath, checksum, artifact: { publicFiles: artifact.paths.length, removedHostedDependencies: artifact.removedHostedDependencies ?? [] } };
  } finally {
    artifact.cleanup();
  }
}

export function publicSourceRecovery(sourceArchive, { snapshotDir = publicSnapshotDir } = {}) {
  const archivePath = path.resolve(String(sourceArchive?.archivePath ?? ''));
  const snapshotRoot = path.resolve(snapshotDir);
  const relativePath = path.relative(snapshotRoot, archivePath);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    fail('公开同步恢复快照必须位于 OpenLabStock 专用快照目录');
  }
  if (!existsSync(archivePath)) fail(`公开同步恢复快照不存在：${archivePath}`);
  const checksum = String(sourceArchive?.checksum ?? '').toUpperCase();
  if (!/^[A-F0-9]{64}$/.test(checksum) || hashFile(archivePath) !== checksum) {
    fail('公开同步恢复快照的 SHA-256 校验失败');
  }
  return {
    outputPath: archivePath,
    archiveHash: checksum,
    scope: 'public-source-tree-only',
  };
}

function publicSyncBranch() {
  return `codex/public-sync-${timestamp().replace('T', '-').replace(/Z$/, '')}`;
}

export function synchronizePublicWorktree({
  repositoryRoot = rootDir,
  sourceRoot = rootDir,
  outputDir = publicSnapshotDir,
  remote,
  baseBranch,
  sourcePaths,
  branch,
  verifyScripts = true,
}) {
  const worktree = mkdtempSync(path.join(os.tmpdir(), 'openlabstock-public-sync-'));
  try {
    const archive = createPublicSourceArchive(sourcePaths, { sourceRoot, outputDir });
    const publicBaseRef = `refs/remotes/${remote}/${baseBranch}`;
    const baseCommit = run('git', ['rev-parse', `${publicBaseRef}^{commit}`], { cwd: repositoryRoot }).trim();
    run('git', ['worktree', 'add', '-b', branch, worktree, baseCommit], { cwd: repositoryRoot });
    const worktreeHead = run('git', ['rev-parse', 'HEAD'], { cwd: worktree }).trim();
    if (worktreeHead !== baseCommit) fail(`公共同步工作树没有从 ${publicBaseRef} 的精确提交创建`);
    run('git', ['rm', '-r', '--ignore-unmatch', '.'], { cwd: worktree });
    run('tar', ['-xzf', archive.archivePath, '-C', worktree]);
    run('git', ['add', '-A'], { cwd: worktree });
    const synchronizedPaths = allRepositoryPaths(worktree);
    const normalizedSourcePaths = [...new Set(sourcePaths.map((entry) => String(entry).replaceAll('\\', '/')))].sort();
    if (JSON.stringify(synchronizedPaths) !== JSON.stringify(normalizedSourcePaths)) {
      fail('公共同步工作树的文件集合与已审查候选不一致');
    }
    const staged = nulList(run('git', ['diff', '--cached', '--name-only', '--diff-filter=ACDMRTUXB', '-z'], { cwd: worktree })).sort();
    const stagedExistingPaths = staged.filter((entry) => existsSync(path.join(worktree, entry)));
    const findings = scanPublicPaths(worktree, stagedExistingPaths);
    printFindings('公共同步工作树 blocked', findings.blocked, { blocking: true });
    printFindings('公共同步工作树 manual review', findings.review);
    if (findings.blocked.length) fail('公共同步工作树包含不能公开的内容');
    if (verifyScripts) {
      run(process.execPath, [path.join(worktree, 'scripts', 'check-public-boundary.mjs'), '--snapshot'], { cwd: worktree, inherit: true });
      run(process.execPath, [path.join(worktree, 'scripts', 'check-docs.mjs')], { cwd: worktree, inherit: true });
    }
    return { worktree, staged, archive, baseCommit };
  } catch (error) {
    console.error(`公共同步工作树已保留供检查：${worktree}`);
    throw error;
  }
}

export function cleanupPublicWorktree(repositoryRoot, worktree, branch) {
  run('git', ['worktree', 'remove', '--force', worktree], { cwd: repositoryRoot });
  run('git', ['branch', '-D', branch], { cwd: repositoryRoot });
}

function writeManifest({ command, remote, branch, syncBranch = null, publicBaseCommit = null, paths, staged, findings, historyAcknowledged = false, recoverySnapshot = null, sourceArchive = null }) {
  mkdirSync(publicSnapshotDir, { recursive: true });
  const generatedAt = new Date().toISOString();
  const name = `openlabstock-public-publish-${timestamp()}.json`;
  const outputPath = path.join(publicSnapshotDir, name);
  const manifest = {
    format: 1,
    generatedAt,
    command,
    remote,
    branch,
    syncBranch,
    publicBaseCommit,
    sourceHead: git(['rev-parse', 'HEAD']).trim(),
    packageVersion: packageVersion(),
    worktreeDirty: worktreePaths().length > 0,
    candidateFiles: paths,
    stagedFiles: staged,
    blocked: findings.blocked,
    manualReview: findings.review,
    history: findings.history ?? { blocked: [], commits: 0 },
    historyReviewRequired: true,
    historyReviewAcknowledged: historyAcknowledged,
    recoverySnapshot: recoverySnapshot ? {
      archive: recoverySnapshot.outputPath,
      sha256: recoverySnapshot.archiveHash,
      scope: recoverySnapshot.scope,
    } : null,
    sourceArchive: sourceArchive ? { file: path.basename(sourceArchive.archivePath), sha256: sourceArchive.checksum } : null,
  };
  manifest.manifestSha256 = hashJson(manifest);
  writeFileSync(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  return outputPath;
}

function validateUpdateOptions(options) {
  if (options.updateSync === undefined) return;
  if (options.command !== 'publish' || !/^codex\/public-sync-\d{8}-\d{9}$/.test(options.branch)
    || !/^[0-9a-f]{40}$/.test(options.updateSync)) {
    fail('--update-sync 仅接受公开同步分支及其完整的 40 位提交 SHA');
  }
}

export function assertSyncUpdate(options, baseCommit, repositoryRoot = rootDir) {
  validateUpdateOptions(options);
  if (options.updateSync === undefined) return;
  if (baseCommit !== options.updateSync) fail('公开候选已变化，请重新核对 PR 最新提交');
  if (tryRun('git', ['merge-base', '--is-ancestor', baseCommit, 'HEAD'], { cwd: repositoryRoot }).status !== 0) {
    fail('当前源码未基于待更新的 PR 提交，请先获取并整合该候选');
  }
}

export function pushSyncUpdate(options, remote, cwd) {
  validateUpdateOptions(options);
  if (!options.updateSync || !options.push || !options.yes || !options.ackHistoryReview) {
    fail('更新候选必须明确确认公开上传');
  }
  const parents = run('git', ['show', '-s', '--format=%P', 'HEAD'], { cwd }).trim();
  if (parents !== options.updateSync) fail('更新提交必须直接基于指定的公开候选');
  const ref = `refs/heads/${options.branch}`;
  const tip = run('git', ['ls-remote', '--refs', remote, ref], { cwd }).trim();
  if (tip !== `${options.updateSync}\t${ref}`) fail('公开候选已变化或已删除，停止上传');
  run('git', ['push', remote, `HEAD:${ref}`], { cwd, inherit: true });
}

export function parseArgs(argv) {
  const first = argv[0];
  const options = { command: !first || first === '--help' || first === '-h' ? 'help' : first, remote: defaultRemote, branch: defaultBranch, push: false, yes: false, ackHistoryReview: false, full: false, message: '' };
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--') continue;
    if (argument === '--remote') { options.remote = argv[++index] ?? ''; continue; }
    if (argument === '--branch') { options.branch = argv[++index] ?? ''; continue; }
    if (argument === '--update-sync') { options.updateSync = argv[++index] ?? ''; continue; }
    if (argument === '--message' || argument === '-m') { options.message = argv[++index] ?? ''; continue; }
    if (argument === '--push') { options.push = true; continue; }
    if (argument === '--yes') { options.yes = true; continue; }
    if (argument === '--ack-history-review') { options.ackHistoryReview = true; continue; }
    if (argument === '--full') { options.full = true; continue; }
    if (argument === '--help' || argument === '-h') { options.command = 'help'; continue; }
    fail(`未知参数：${argument}`);
  }
  validateUpdateOptions(options);
  return options;
}

function usage() {
  console.log('跟进已有 PR：publish --branch codex/public-sync-YYYYMMDD-HHmmssSSS --update-sync <完整公开提交 SHA>，仍需原发布确认参数。');
  console.log(`OpenLabStock public publishing\n\nUsage:\n  corepack pnpm run public:check\n  corepack pnpm run public:prepare\n  corepack pnpm run public:publish -- --message "说明本次公开改动" --push --yes --ack-history-review\n\n默认远程：auto（优先 upstream，其次 origin），目标必须是 https://github.com/okoklabs/openlabstock.git\n私有远程和其他仓库会被拒绝。\n\ncheck    只检查当前公开候选文件，不修改 Git 状态。\nprepare  检查并在仓库外生成干净公开源码快照、SHA-256 和发布清单。\npublish  以公开主线为父提交创建临时公共同步分支，只推送干净文件树。\n\n--full   在 check/prepare 中追加完整 verify:auto；publish 始终执行完整验证。\n--ack-history-review\n         确认你理解本地私有历史不会被推送，公开基线的既有历史需单独治理。`);
}

async function commandCheck(options) {
  const remote = assertPublicRemote(resolvePublicRemoteName(options.remote));
  refreshPublicBase(rootDir, remote.name, options.branch);
  const paths = allRepositoryPaths();
  runPreflight({ full: options.full });
  const findings = scanOrFail(paths, '公共候选文件');
  const artifact = preparePublicArtifactTree(paths);
  try {
    console.log(`自部署制品隔离通过：移除托管依赖 ${artifact.removedHostedDependencies?.join(', ') || '(无)'}；公开文件 ${artifact.paths.length} 个。`);
  } finally {
    artifact.cleanup();
  }
  const version = assertVersionNotOlderThanPublicBase(remote.name, options.branch);
  const history = publicBaseHistory(`${remote.name}/${options.branch}`);
  const manifestPath = writeManifest({ command: 'check', remote, branch: options.branch, paths, staged: [], findings: { ...findings, history } });
  console.log(`\n公共发布检查通过。清单：${manifestPath}`);
  console.log(`公开基线版本：${version.upstreamVersion || '(未读取)'}；check 不会提交或推送。`);
}

async function commandPrepare(options) {
  const remote = assertPublicRemote(resolvePublicRemoteName(options.remote));
  refreshPublicBase(rootDir, remote.name, options.branch);
  const paths = allRepositoryPaths();
  runPreflight({ full: options.full });
  const findings = scanOrFail(paths, '待发布文件');
  assertVersionNotOlderThanPublicBase(remote.name, options.branch);
  const history = publicBaseHistory(`${remote.name}/${options.branch}`);
  const sourceArchive = createPublicSourceArchive(paths);
  const manifestPath = writeManifest({ command: 'prepare', remote, branch: options.branch, paths, staged: stagedPaths(), findings: { ...findings, history }, sourceArchive });
  console.log(`\n干净公开源码快照：${sourceArchive.archivePath}`);
  console.log(`SHA-256：${sourceArchive.checksum}`);
  console.log(`发布清单：${manifestPath}`);
  console.log('尚未创建提交或推送，也没有修改当前仓库的暂存区。');
}

export function publicReviewHint(options, syncBranch) {
  const repo = `https://github.com/${publicOwner}/${publicRepository}`;
  const base = options.updateSync ? defaultBranch : options.branch;
  const compare = `${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(syncBranch)}?expand=1`;
  if (!options.updateSync) return `创建合并请求：${compare}`;
  const query = encodeURIComponent(`is:pr head:${syncBranch}`);
  return `分支已快进，尚未核对 PR 状态。先查看该分支的 PR：${repo}/pulls?q=${query}\n如尚未创建，请核对目标分支和差异：${compare}`;
}

async function commandPublish(options) {
  const remote = assertPublicRemote(resolvePublicRemoteName(options.remote));
  if (options.branch !== defaultBranch) console.log(`公开基线分支：${options.branch}`);
  if (!options.push || !options.yes || !options.ackHistoryReview) {
    console.log('publish 默认只生成公开快照，不会提交或推送。真正上传必须同时提供 --push --yes --ack-history-review。');
    await commandPrepare(options);
    return;
  }
  if (!options.message.trim()) fail('真正发布需要 --message "本次改动说明"');
  const base = refreshPublicBase(rootDir, remote.name, options.branch, { inherit: true });
  assertSyncUpdate(options, base);
  const paths = allRepositoryPaths();
  runPreflight({ full: true });
  const findings = scanOrFail(paths, '待发布文件');
  assertVersionNotOlderThanPublicBase(remote.name, options.branch);
  const history = publicBaseHistory(`${remote.name}/${options.branch}`);
  const temporaryBranch = publicSyncBranch();
  const syncBranch = options.updateSync ? options.branch : temporaryBranch;
  const sync = synchronizePublicWorktree({ remote: remote.name, baseBranch: options.branch, sourcePaths: paths, branch: temporaryBranch });
  // The clean source snapshot is the recovery copy for public publishing.
  // Do not bundle the containing private monorepo's Git history or files.
  const recoverySnapshot = publicSourceRecovery(sync.archive);
  try {
    const stagedFindings = scanPublicPaths(sync.worktree, sync.staged);
    const mergedFindings = {
      blocked: [...findings.blocked, ...stagedFindings.blocked],
      review: [...new Map([...findings.review, ...stagedFindings.review].map((entry) => [`${entry.path}:${entry.reason}`, entry])).values()],
      history,
    };
    if (tryRun('git', ['diff', '--cached', '--quiet'], { cwd: sync.worktree }).status === 0) {
      fail('当前公开文件树与 upstream 基线一致，没有需要上传的改动');
    }
    run('git', ['commit', '-m', options.message.trim()], { cwd: sync.worktree, inherit: true });
    if (options.updateSync) {
      assertSyncUpdate(options, sync.baseCommit);
      pushSyncUpdate(options, remote.name, sync.worktree);
    } else {
      run('git', ['push', remote.name, `HEAD:refs/heads/${syncBranch}`], { cwd: sync.worktree, inherit: true });
    }
    const manifestPath = writeManifest({
      command: 'publish', remote, branch: options.branch, syncBranch, publicBaseCommit: sync.baseCommit, paths, staged: sync.staged,
      findings: mergedFindings, historyAcknowledged: true, recoverySnapshot, sourceArchive: sync.archive,
    });
    console.log(`\n公开同步恢复快照（仅含 OpenLabStock 公开文件）：${recoverySnapshot.outputPath}`);
    console.log(`公开源码快照：${sync.archive.archivePath}`);
    console.log(`发布清单：${manifestPath}`);
    console.log(`公开同步分支已上传：${syncBranch}`);
    console.log(publicReviewHint(options, syncBranch));
    console.log('本地私有 Git 历史没有被推送；生产 Release 仍由 release:prepare 和版本 tag 工作流生成。');
    cleanupPublicWorktree(rootDir, sync.worktree, temporaryBranch);
  } catch (error) {
    console.error(`公共同步工作树已保留供检查：${sync.worktree}`);
    throw error;
  }
}

export async function runPublicPublish(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.command === 'help') { usage(); return; }
  if (options.command === 'check') return commandCheck(options);
  if (options.command === 'prepare') return commandPrepare(options);
  if (options.command === 'publish') return commandPublish(options);
  fail(`未知命令：${options.command}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPublicPublish().catch((error) => {
    console.error(`Public publish failed: ${error.message}`);
    process.exitCode = 1;
  });
}

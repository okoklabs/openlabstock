import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allRepositoryPaths,
  refreshPublicBase,
  resolvePublicRemoteName,
  validatePublicRemote,
} from './public-publish.mjs';
import { defaultReleasePaths, packageVersionAt, releaseArtifactNames } from './release-version.mjs';
import { repositoryState } from './verification-state.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const defaultBranch = 'main';
const childProcessMaxBuffer = 64 * 1024 * 1024;

function fail(message) {
  throw new Error(message);
}

function runGit(args, { cwd = rootDir, inherit = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: childProcessMaxBuffer,
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr ?? result.stdout ?? '').trim();
    fail(`git ${args.join(' ')} failed (${result.status}): ${detail || 'no error output'}`);
  }
  return {
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}


function packageVersion(repositoryRoot = rootDir) {
  const metadata = JSON.parse(readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'));
  return String(metadata.version ?? '');
}

function manifestFields(source) {
  const fields = new Map();
  for (const line of String(source ?? '').split(/\r?\n/)) {
    const match = /^([a-z][a-z0-9-]*):\s*(.+)$/i.exec(line);
    if (!match || fields.has(match[1])) continue;
    fields.set(match[1], match[2].trim());
  }
  return fields;
}

function fileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex').toUpperCase();
}

export function validateLocalReleaseEvidence(repositoryRoot, version) {
  const artifacts = releaseArtifactNames(version);
  const paths = defaultReleasePaths(repositoryRoot, version);
  if (!artifacts || !paths) fail(`应用版本不符合 YYYY.M.D-rN：${version || '(empty)'}`);
  if (!existsSync(paths.archivePath)) fail(`缺少当前版本的本地生产包：${paths.archivePath}`);
  if (!existsSync(paths.manifestPath)) fail(`缺少当前版本的发布清单：${paths.manifestPath}`);
  const fields = manifestFields(readFileSync(paths.manifestPath, 'utf8'));
  const expected = {
    version,
    release: artifacts.releaseTag,
    archive: artifacts.archiveName,
  };
  for (const [field, value] of Object.entries(expected)) {
    if (fields.get(field) !== value) fail(`发布清单的 ${field} 与当前版本不一致`);
  }
  const expectedArchiveHash = String(fields.get('sha256') ?? '').toUpperCase();
  if (!/^[A-F0-9]{64}$/.test(expectedArchiveHash)) fail('发布清单缺少有效的生产包 SHA-256');
  const actualArchiveHash = fileSha256(paths.archivePath);
  if (actualArchiveHash !== expectedArchiveHash) fail('本地生产包与发布清单的 SHA-256 不一致');
  const expectedSource = String(fields.get('source-sha256') ?? '').toUpperCase();
  if (!/^[A-F0-9]{64}$/.test(expectedSource)) fail('发布清单缺少有效的 source-sha256；请用当前发布流程重新生成生产包');
  const currentSource = repositoryState(repositoryRoot).fingerprint;
  if (currentSource !== expectedSource) {
    fail('本机公开候选在生产包生成后发生了变化；请重新运行 release:prepare，再同步和合并该版本。');
  }
  return {
    archivePath: paths.archivePath,
    manifestPath: paths.manifestPath,
    archiveSha256: actualArchiveHash,
    sourceSha256: currentSource,
  };
}

function assertCanonicalRemote(remote, repositoryRoot = rootDir) {
  const fetchUrl = runGit(['remote', 'get-url', remote], { cwd: repositoryRoot }).stdout.trim();
  const pushUrl = runGit(['remote', 'get-url', '--push', remote], { cwd: repositoryRoot }).stdout.trim();
  const fetch = validatePublicRemote(fetchUrl);
  const push = validatePublicRemote(pushUrl);
  if (fetch.canonical !== push.canonical) fail(`公开远程 ${remote} 的 fetch/push 地址不一致`);
  return { name: remote, canonical: fetch.canonical };
}

function workingBlobs(repositoryRoot, paths) {
  const blobs = new Map();
  // Keep Windows command lines bounded. Git still applies each path's clean filters.
  for (let start = 0; start < paths.length;) {
    let end = start;
    let length = 0;
    while (end < paths.length && length < 8000) length += paths[end++].length + 3;
    const batch = paths.slice(start, end);
    const output = runGit(['hash-object', '--', ...batch], { cwd: repositoryRoot }).stdout;
    const hashes = output.trim().split(/\r?\n/);
    if (hashes.length !== batch.length) fail('Git 返回的文件指纹数量不匹配');
    batch.forEach((entry, index) => blobs.set(entry, hashes[index]));
    start = end;
  }
  return blobs;
}

export function comparePublicTree(repositoryRoot, publicRef, candidatePaths = allRepositoryPaths(repositoryRoot)) {
  const listing = runGit(['ls-tree', '-r', '-z', publicRef], { cwd: repositoryRoot }).stdout;
  const publicBlobs = new Map();
  for (const record of listing.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    publicBlobs.set(record.slice(tab + 1), record.slice(0, tab).split(' ')[2]);
  }
  const publicPaths = [...publicBlobs.keys()].sort();
  const candidateSet = new Set(candidatePaths);
  const missingFromPublic = candidatePaths.filter((entry) => !publicBlobs.has(entry));
  const extraInPublic = publicPaths.filter((entry) => !candidateSet.has(entry));
  const common = candidatePaths.filter((entry) => publicBlobs.has(entry));
  const local = workingBlobs(repositoryRoot, common);
  const changed = common.filter((entry) => local.get(entry) !== publicBlobs.get(entry));
  return {
    matches: missingFromPublic.length === 0 && extraInPublic.length === 0 && changed.length === 0,
    candidateFiles: candidatePaths.length,
    publicFiles: publicPaths.length,
    missingFromPublic,
    extraInPublic,
    changed,
  };
}

function remoteTagCommit(remote, tag, repositoryRoot = rootDir) {
  const output = runGit([
    'ls-remote', '--tags', remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`,
  ], { cwd: repositoryRoot }).stdout;
  const lines = output.split(/\r?\n/).filter(Boolean).map((line) => line.split(/\s+/));
  const peeled = lines.find(([, ref]) => ref === `refs/tags/${tag}^{}`)?.[0];
  return peeled ?? lines.find(([, ref]) => ref === `refs/tags/${tag}`)?.[0] ?? '';
}

export function releaseTagRefspec(commit, tag) {
  if (!/^[0-9a-f]{40}$/i.test(String(commit ?? ''))) fail('公开主线提交 SHA 无效');
  if (!/^\d{8}-r[1-9]\d*$/.test(String(tag ?? ''))) fail('发布标签必须使用 YYYYMMDD-rN');
  return `${commit}:refs/tags/${tag}`;
}

export function parseReleaseTagArgs(argv) {
  const options = { remote: 'auto', branch: defaultBranch, push: false, yes: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--') continue;
    if (argument === '--remote') { options.remote = argv[++index] ?? ''; continue; }
    if (argument === '--branch') { options.branch = argv[++index] ?? ''; continue; }
    if (argument === '--push') { options.push = true; continue; }
    if (argument === '--yes') { options.yes = true; continue; }
    if (argument === '--help' || argument === '-h') { options.help = true; continue; }
    fail(`未知参数：${argument}`);
  }
  if (options.branch !== defaultBranch) fail('正式 Release 标签只能从公开 main 创建');
  return options;
}

function usage() {
  console.log(`OpenLabStock release tag publisher

用法：
  corepack pnpm run release:tag
  corepack pnpm run release:tag -- --push --yes

默认只读取并核对公开 main，不创建标签。真正上传必须同时提供 --push --yes。
程序拒绝给私有 HEAD、未合并分支、版本不一致或文件树不一致的提交打标签。`);
}

function summarizeDifferences(comparison) {
  const groups = [
    ['尚未进入公开 main', comparison.missingFromPublic],
    ['公开 main 仍有本机候选没有的文件', comparison.extraInPublic],
    ['内容不一致', comparison.changed],
  ];
  return groups.filter(([, files]) => files.length > 0)
    .map(([label, files]) => `${label}：${files.slice(0, 8).join(', ')}${files.length > 8 ? ` 等 ${files.length} 项` : ''}`)
    .join('\n');
}

export function publishReleaseTag(options = parseReleaseTagArgs(process.argv.slice(2))) {
  if (options.help) { usage(); return { published: false, help: true }; }
  const remoteName = resolvePublicRemoteName(options.remote, rootDir);
  const remote = assertCanonicalRemote(remoteName);
  refreshPublicBase(rootDir, remote.name, options.branch, { inherit: true });
  const publicRef = `${remote.name}/${options.branch}`;
  const currentVersion = packageVersion();
  const publicVersion = packageVersionAt(rootDir, publicRef);
  const artifacts = releaseArtifactNames(currentVersion);
  if (!artifacts) fail(`本机 package.json 版本不符合 YYYY.M.D-rN：${currentVersion || '(empty)'}`);
  if (publicVersion !== currentVersion) {
    fail(`版本尚未对齐：本机为 ${currentVersion}，公开 ${options.branch} 为 ${publicVersion || '(无法读取)'}。请先合并同版本的公开同步 PR。`);
  }

  const comparison = comparePublicTree(rootDir, publicRef);
  if (!comparison.matches) {
    fail(`公开 ${options.branch} 与本机公开候选树不一致，不能创建标签。请先重新同步并合并 PR。\n${summarizeDifferences(comparison)}`);
  }

  const commit = runGit(['rev-parse', `${publicRef}^{commit}`]).stdout.trim();
  const existing = remoteTagCommit(remote.name, artifacts.releaseTag);
  if (existing) {
    if (existing === commit) {
      console.log(`发布标签已经存在且指向公开 ${options.branch}：${artifacts.releaseTag} -> ${commit}`);
      return { published: false, alreadyExists: true, version: currentVersion, tag: artifacts.releaseTag, commit };
    }
    fail(`远程标签 ${artifacts.releaseTag} 已指向 ${existing}，与公开 ${options.branch} 的 ${commit} 不一致；不会覆盖。`);
  }

  const evidence = validateLocalReleaseEvidence(rootDir, currentVersion);

  console.log(`公开远程：${remote.canonical}`);
  console.log(`公开分支：${options.branch}`);
  console.log(`应用版本：${currentVersion}`);
  console.log(`发布标签：${artifacts.releaseTag}`);
  console.log(`目标提交：${commit}`);
  console.log(`文件树：${comparison.publicFiles} 个文件，与本机公开候选完全一致`);
  console.log(`生产包：${evidence.archivePath}`);
  console.log(`生产包 SHA-256：${evidence.archiveSha256}`);
  if (!options.push || !options.yes) {
    console.log('预览完成，没有创建标签。确认 PR 已合并后，使用 --push --yes 上传唯一标签。');
    return { published: false, version: currentVersion, tag: artifacts.releaseTag, commit };
  }

  const refspec = releaseTagRefspec(commit, artifacts.releaseTag);
  runGit(['push', remote.name, refspec], { inherit: true });
  const verified = remoteTagCommit(remote.name, artifacts.releaseTag);
  if (verified !== commit) fail(`标签上传后复核失败：${artifacts.releaseTag}`);
  console.log(`发布标签已上传：${artifacts.releaseTag} -> ${commit}`);
  console.log('GitHub Actions 将从公开 main 的该提交生成生产包和 manifest。');
  return { published: true, version: currentVersion, tag: artifacts.releaseTag, commit };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    publishReleaseTag();
  } catch (error) {
    console.error(`Release tag failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

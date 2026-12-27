import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compareReleaseVersions,
  packageVersionAt,
  publicBaseRef,
  releaseBaseState,
  releaseTagState,
} from './release-version.mjs';
import { validateLocalReleaseEvidence } from './publish-release-tag.mjs';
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

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function gitText(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
}

function gitVersion(ref) {
  return ref ? packageVersionAt(rootDir, ref) : '';
}

function dirtyPaths() {
  const result = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: rootDir, encoding: 'utf8' });
  if (result.status !== 0) throw new Error('无法核实工作树状态，请检查 Git。');
  const raw = result.stdout.trim();
  return raw ? raw.split(/\r?\n/).filter(Boolean) : [];
}

export function readDevelopmentBaseline(root, publicRef = publicBaseRef(root)) {
  const branch = gitText(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const head = gitText(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
  // Use the remote-tracking ref, not a local branch with the same short name.
  const publicCommit = publicRef
    ? gitText(root, ['rev-parse', '--verify', `refs/remotes/${publicRef}^{commit}`])
    : '';
  const counts = head && publicCommit
    ? /^(\d+)\s+(\d+)$/.exec(gitText(root, ['rev-list', '--left-right', '--count', `${publicCommit}...${head}`]))
    : null;
  const behind = counts ? Number(counts[1]) : null;
  const ahead = counts ? Number(counts[2]) : null;
  const relation = !counts ? 'unknown'
    : behind ? (ahead ? 'diverged' : 'behind') : ahead ? 'ahead' : 'equal';
  return { branch, head, publicRef, publicCommit, behind, ahead, relation };
}

export function releaseStatusConclusion({
  evidenceReady,
  releaseIssues = [],
  currentVersion,
  publicVersion = '',
  publicTagHealthy = false,
  publicTagExists = false,
  publicTagAtMain = true,
  baselineRelation,
  clean = false,
  localReleaseReady = false,
  localReleaseError = '',
} = {}) {
  if (baselineRelation === 'behind' || baselineRelation === 'diverged') {
    return '结论：当前分支缺少公开主线提交，即使版本号相同也不是同一基线。保留原工作树；新任务从已获取的公开主线新建分支，已有改动先确认是否已合入。';
  }
  if (baselineRelation === 'unknown') {
    return '结论：未能比较当前提交和公开主线。先从规范的 GitHub 远程获取 main，再判断是否继续开发或发布。';
  }
  if (releaseIssues.length > 0) {
    return '结论：发布基线不可用；先安全同步公开主线或修正版本，不要创建生产包或标签。';
  }
  const comparison = publicVersion ? compareReleaseVersions(currentVersion, publicVersion) : null;
  if (comparison === 0 && !publicTagHealthy) {
    if (publicTagExists) {
      return '结论：本地标签与公开主线的版本或历史不符。先核对远程标签及完整提交历史，不要重新打包或移动标签。';
    }
    const next = localReleaseReady ? '预览 release:tag' : '从对应的主线提交生成生产包';
    return `结论：本地缺少对应标签，不代表该版本未发布。先从规范远程获取 main 和标签（git fetch --tags），核对 GitHub Release。只有确认远程也未打标签、源码与主线一致且完整验证通过后，才可${next}。`;
  }
  if (!evidenceReady && clean && baselineRelation === 'equal' && comparison === 0 && publicTagAtMain) {
    return '结论：工作树和已获取的公开主线、版本标签一致，可直接开始开发。改动后按范围检查，发布前仍需完整验证。';
  }
  if (!evidenceReady) {
    return '结论：先运行 corepack pnpm run verify:auto；验证通过后再根据状态提示继续。';
  }
  if (comparison === 0) {
    return publicTagAtMain
      ? `结论：${currentVersion} 已在公开 main 且有匹配标签；本地标签不能证明发行附件或线上状态。若有新改动需要发布，使用新版本，不移动已有标签。`
      : `结论：公开 main 已有 ${currentVersion} 标签之后的提交；这些提交不属于该标签。若要发布主线的新改动，使用新版本，不移动已有标签。`;
  }
  if (comparison === 1 || !publicVersion) {
    if (localReleaseReady) {
      return '结论：当前候选版本和生产包已就绪，但尚未进入公开 main；下一步运行 public:publish 并合并 Pull Request。';
    }
    if (/生产包生成后发生了变化|Release archive already exists|已存在/.test(localReleaseError)) {
      return '结论：同版本生产包已存在但与当前源码不一致；不要覆盖旧包，运行 corepack pnpm run release:prepare -- --next 生成新的规范 revision。';
    }
    return '结论：当前候选版本已经验证但尚未生成匹配生产包；运行 corepack pnpm run release 完成该锁定版本，不要再次升版。';
  }
  return '结论：当前版本早于公开主线；先安全同步公开主线，再重新开始发布。';
}

export function showVerificationStatus() {
  const metadata = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const runtimeReceipt = readVerificationReceipt(rootDir);
  const dependencies = dependencyState(rootDir);
  const licenses = licenseState(rootDir);
  const docsState = documentationState(rootDir);
  const docsReceipt = readDocumentationReceipt(rootDir);
  const publicState = repositoryState(rootDir);
  const publicReceipt = readPublicBoundaryReceipt(rootDir);
  const runtimeFresh = [1, 2].includes(runtimeReceipt?.format)
    && runtimeReceipt.version === metadata.version
    && existsSync(path.join(rootDir, 'dist'))
    && runtimeReceipt.fingerprint === verificationState(rootDir).fingerprint
    && runtimeReceipt.node === process.version;
  const docsFresh = docsReceipt?.format === 1 && docsReceipt.fingerprint === docsState.fingerprint;
  const publicFresh = publicReceipt?.format === 1 && publicReceipt.fingerprint === publicState.fingerprint;
  const licensesFresh = evidenceIsFresh(runtimeReceipt?.licenses, licenses);
  const auditFresh = evidenceIsFresh(runtimeReceipt?.audit, dependencies, { maxAgeMs: AUDIT_MAX_AGE_MS, node: process.version });
  const releaseBase = releaseBaseState(rootDir, metadata.version);
  const publicRef = publicBaseRef(rootDir);
  const baseline = readDevelopmentBaseline(rootDir, publicRef);
  const headVersion = gitVersion(baseline.head);
  const publicVersion = gitVersion(baseline.publicCommit);
  const publicTag = releaseTagState(rootDir, publicVersion, baseline.publicCommit);
  const publicTagHealthy = publicTag.exists && publicTag.matchesVersion && publicTag.reachable !== false;
  const publicTagCommit = publicTag.exists
    ? gitText(rootDir, ['rev-parse', '--verify', `refs/tags/${publicTag.releaseTag}^{commit}`])
    : '';
  const publicTagAtMain = Boolean(publicTagCommit && publicTagCommit === baseline.publicCommit);
  const dirty = dirtyPaths();
  let localRelease = null;
  let localReleaseError = '';
  try {
    localRelease = validateLocalReleaseEvidence(rootDir, metadata.version);
  } catch (error) {
    localReleaseError = error instanceof Error ? error.message : String(error);
  }

  console.log(`当前 checkout：${rootDir}`);
  console.log(`当前分支：${baseline.branch || 'detached HEAD 或无法读取'}；HEAD：${baseline.head || '无法读取'}`);
  console.log(`已获取的公开主线：${baseline.publicRef || '未找到规范 GitHub 远程的追踪分支'}${baseline.publicCommit ? ` @ ${baseline.publicCommit}` : ''}（本命令不连接网络）`);
  if (baseline.relation !== 'unknown') {
    console.log(`提交差异（相对于已获取的公开主线）：领先 ${baseline.ahead}，落后 ${baseline.behind}`);
  }
  console.log(`工作树 package.json 版本：${metadata.version}`);
  console.log(`HEAD 提交中的版本：${headVersion || '无法读取'}`);
  console.log(`公开主线版本：${publicVersion || `未检测到规范公共远程主线${publicRef ? `（${publicRef}）` : '（先 fetch GitHub 公共远程）'}`}`);
  if (publicVersion) {
    const tagDetail = !publicTag.exists
      ? `缺失 ${publicTag.releaseTag}；该主线版本没有对应的本地发布标签证据`
      : !publicTag.matchesVersion
        ? `${publicTag.releaseTag} 指向版本 ${publicTag.version || '无法读取'}，与主线不一致`
        : publicTag.reachable === false
          ? `${publicTag.releaseTag} 存在，但不属于 ${publicRef} 的历史`
          : `${publicTag.releaseTag} @ ${publicTagCommit}；${publicTagAtMain ? '与公开主线指向同一提交' : '位于主线历史，不覆盖该标签之后的改动'}`;
    console.log(`公开主线对应标签：${tagDetail}`);
  }
  console.log(`最新本地发布标签：${releaseBase.newestTagVersion || '未检测到'}`);
  console.log(`本地生产包证据：${localRelease
    ? `有效（${path.basename(localRelease.archivePath)}；${localRelease.archiveSha256}）`
    : `不可用（${localReleaseError || '未检测到'}）`}`);
  console.log(`工作树：${dirty.length ? `有 ${dirty.length} 个未提交路径` : '干净'}`);
  if (dirty.length) console.log('提示：工作树版本可以用于本地验证/发布，但不能把它误认为已经推送到 GitHub 的版本。');
  console.log(`运行时验证：${runtimeFresh ? `可复用（${runtimeReceipt.verifiedAt}）` : '需要刷新'}`);
  console.log(`许可证检查：${licensesFresh ? `可复用（${runtimeReceipt.licenses.verifiedAt}）` : '需要刷新'}`);
  console.log(`生产依赖审计：${auditFresh ? `可复用（${runtimeReceipt.audit.verifiedAt}，24 小时内）` : '需要刷新'}`);
  console.log(`文档检查：${docsFresh ? `可复用（${docsReceipt.verifiedAt}）` : '需要刷新'}`);
  console.log(`公共边界：${publicFresh ? `可复用（${publicReceipt.verifiedAt}）` : '需要刷新'}`);
  if (releaseBase.issues.length) {
    console.log(`发布基线：不可发布；${releaseBase.issues.join(' ')}`);
  } else {
    console.log(`发布基线：可用；公开主线 ${releaseBase.upstreamVersion || '未知'}；本地标签 ${releaseBase.newestTagVersion || '未知'}`);
  }
  const evidenceReady = runtimeFresh && docsFresh && publicFresh && licensesFresh && auditFresh;
  console.log(releaseStatusConclusion({
    evidenceReady,
    releaseIssues: releaseBase.issues,
    currentVersion: metadata.version,
    publicVersion,
    publicTagHealthy,
    publicTagExists: publicTag.exists,
    publicTagAtMain,
    baselineRelation: baseline.relation,
    clean: dirty.length === 0,
    localReleaseReady: Boolean(localRelease),
    localReleaseError,
  }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  showVerificationStatus();
}

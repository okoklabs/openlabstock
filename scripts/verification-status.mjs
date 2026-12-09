import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

function gitText(args) {
  try {
    return execFileSync('git', args, { cwd: rootDir, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function gitVersion(ref) {
  return ref ? packageVersionAt(rootDir, ref) : '';
}

function dirtyPaths() {
  const raw = gitText(['status', '--porcelain']);
  return raw ? raw.split(/\r?\n/).filter(Boolean) : [];
}

export function releaseStatusConclusion({
  evidenceReady,
  releaseIssues = [],
  currentVersion,
  publicVersion = '',
  publicTagHealthy = false,
  localReleaseReady = false,
  localReleaseError = '',
} = {}) {
  if (!evidenceReady) {
    return '结论：先运行 corepack pnpm run verify:auto；验证通过后再根据状态提示继续。';
  }
  if (releaseIssues.length > 0) {
    return '结论：发布基线不可用；先安全同步公开主线或修正版本，不要创建生产包或标签。';
  }
  const comparison = publicVersion ? compareReleaseVersions(currentVersion, publicVersion) : null;
  if (comparison === 0) {
    if (publicTagHealthy) {
      return `结论：${currentVersion} 已在公开 main 且有匹配标签；不要重复升版或重新打标签。新改动从 release:prepare -- --next 开始。`;
    }
    if (localReleaseReady) {
      return '结论：公开 main 已是当前版本且本地生产包证据有效；下一步运行 corepack pnpm run release:tag 预览，确认后再推送标签。';
    }
    return '结论：公开 main 已是当前版本，但缺少匹配的本地生产包证据；先运行 corepack pnpm run release 复现该锁定版本，再运行 release:tag。';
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
  const headVersion = gitVersion('HEAD');
  const publicRef = publicBaseRef(rootDir);
  const publicVersion = gitVersion(publicRef);
  const publicTag = releaseTagState(rootDir, publicVersion, publicRef);
  const publicTagHealthy = publicTag.exists && publicTag.matchesVersion && publicTag.reachable !== false;
  const dirty = dirtyPaths();
  let localRelease = null;
  let localReleaseError = '';
  try {
    localRelease = validateLocalReleaseEvidence(rootDir, metadata.version);
  } catch (error) {
    localReleaseError = error instanceof Error ? error.message : String(error);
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
          : `${publicTag.releaseTag} 存在、版本匹配且属于公开主线历史`;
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
    localReleaseReady: Boolean(localRelease),
    localReleaseError,
  }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  showVerificationStatus();
}

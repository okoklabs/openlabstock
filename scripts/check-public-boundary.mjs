import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkClaState } from './cla-state.mjs';
import { inspectPublicArtifact } from './public-artifact-contract.mjs';
import { PUBLIC_BOUNDARY_RECEIPT, repositoryState } from './verification-state.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const requiredFiles = [
  'AGENTS.md', 'README.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md',
  'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'GOVERNANCE.md',
  'TRADEMARKS.md', 'DEPLOYMENT.md', 'CLA.md', 'package.json',
];
const forbiddenPathPatterns = [
  /(^|\/)docs\/private(?:\/|$)/i,
  /(^|\/)docs\/DEPLOYMENT_OPERATIONS\.md$/i,
  /(^|\/)deploy\/CUSTOMER_INSTANCE_RUNBOOK\.md$/i,
  /(^|\/)(?:\.sysulab-(?:docs-)?verification|\.openlabstock-(?:auto-|docs-|public-)?verification)\.json$/i,
  /(?:\.sqlite(?:-(?:shm|wal))?|\.tar\.gz|\.manifest\.txt|\.log)$/i,
  /(^|\/)warehouse-badge\.key$/i,
];
const forbiddenContent = [
  /ImprovMX/i,
  /okoklabs@outlook\.com/i,
  /(?:^|[^\d])8\.218\.237\.160(?:[^\d]|$)/,
  /(?:^|[^\d])172\.19\.\d{1,3}\.\d{1,3}(?:[^\d]|$)/,
  /\/opt\/sysulab(?:[\s/]|$)/i,
  /\/var\/lib\/sysulab(?:[\s/]|$)/i,
  /\bsysulab\.service\b/i,
  /\bsysulab\.com\b/i,
];

function relative(file) { return path.relative(rootDir, file).replaceAll('\\', '/'); }

function collect(directory) {
  const result = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (['.git', 'node_modules', 'dist', '.astro', 'data', 'backups', 'handoffs'].includes(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...collect(absolute));
    else if (entry.isFile()) result.push(absolute);
  }
  return result;
}

const failures = [];
const snapshotMode = process.argv.includes('--snapshot');
let repositoryFiles = null;
try {
  repositoryFiles = new Set(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: rootDir }).toString().split('\0').filter(Boolean));
} catch {
  // Source archives do not have a Git index; CI and normal checkouts do.
}
for (const required of requiredFiles) {
  if (!existsSync(path.join(rootDir, required))) failures.push(`缺少公共治理文件：${required}`);
}

const filesToInspect = repositoryFiles
  ? [...repositoryFiles].map((name) => path.join(rootDir, name)).filter(existsSync)
  : collect(rootDir);

for (const file of filesToInspect) {
  const name = relative(file);
  if (/^\.(?:sysulab-(?:docs-)?verification|openlabstock-(?:auto-|docs-|public-)?verification)\.json$/i.test(name)) {
    if (repositoryFiles?.has(name)) failures.push(`验证回执不能被提交：${name}`);
    continue;
  }
  if (forbiddenPathPatterns.some((pattern) => pattern.test(name))) failures.push(`公共仓库禁止路径：${name}`);
  if (name === 'scripts/check-public-boundary.mjs' || name === 'scripts/public-publish.mjs') continue;
  const stat = lstatSync(file);
  if (stat.size > 2_000_000) continue;
  const content = readFileSync(file);
  if (content.includes(0)) continue;
  const text = content.toString('utf8');
  for (const pattern of forbiddenContent) {
    if (pattern.test(text)) failures.push(`公共文件包含私有标记 ${pattern}：${name}`);
  }
}

const packageJson = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
if (packageJson.license !== 'AGPL-3.0-only') failures.push(`package.json license 必须为 AGPL-3.0-only：${packageJson.license ?? '(empty)'}`);
const serverEntry = readFileSync(path.join(rootDir, 'server.mjs'), 'utf8');
for (const hostedAdapter of ['./src/server/shared-postgres-runtime.mjs', './src/server/supabase-context.mjs']) {
  const escapedPath = hostedAdapter.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const staticImport = new RegExp(`(?:from\\s*|import\\s*)['\"]${escapedPath}['\"]`);
  if (staticImport.test(serverEntry)) failures.push(`自部署入口不得静态加载 OKK 托管适配器：${hostedAdapter}`);
}
if (!serverEntry.includes("from './src/server/composition/runtime.mjs'")) {
  failures.push('server.mjs 必须通过 composition/runtime.mjs 装配可选托管运行时');
}
const claState = checkClaState(rootDir);
for (const failure of claState.failures) failures.push(`CLA 状态不一致：${failure}`);
if (snapshotMode) {
  try {
    inspectPublicArtifact(rootDir, filesToInspect.map(relative));
  } catch (error) {
    failures.push(...String(error?.message ?? error).split(/\r?\n/u).filter(Boolean));
  }
}

if (failures.length) {
  console.error(failures.map((failure) => `- ${failure}`).join('\n'));
  process.exit(1);
}
console.log(`Public boundary check passed: ${requiredFiles.length} governance files and ${filesToInspect.length} repository files checked; CLA v${claState.version} active since ${claState.activationDate}`);
const state = repositoryState(rootDir);
writeFileSync(path.join(rootDir, PUBLIC_BOUNDARY_RECEIPT), `${JSON.stringify({
  format: 1,
  fingerprint: state.fingerprint,
  files: state.files.length,
  entries: state.entries,
  verifiedAt: new Date().toISOString(),
}, null, 2)}\n`, 'utf8');
console.log(`Public-boundary receipt: ${PUBLIC_BOUNDARY_RECEIPT}`);

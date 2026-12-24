import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePackageManager, runPackageCommand } from './package-manager.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function usage() {
  console.log(`OpenLabStock 开发者工具

说明：本工具默认只操作当前电脑上的源码和发布产物，不会更新 VPS。
delivery 只读查询公开 GitHub；公开同步和发布标签需要明确确认才会推送。

用法：
  corepack pnpm run developer                 打开中文开发者菜单
  corepack pnpm run developer -- doctor       检查本机开发环境（只读）
  corepack pnpm run developer -- status       查看工作树、与已获取主线的提交差异和验证状态（只读）
  corepack pnpm run developer -- delivery 123 核对指定 GitHub PR、检查、主线和本机生产包（只读）
  corepack pnpm run developer -- check        按变更风险验证本地代码（只读）
  corepack pnpm run developer -- release      升版、验证并生成 VPS 可用生产包（不上传）
  corepack pnpm run developer -- release-tag  核对公开 main 并创建 GitHub 版本标签
  corepack pnpm run developer -- public-check  检查哪些文件可以公开（只读）
  corepack pnpm run developer -- public-prepare 生成公开源码快照（不推送）
  corepack pnpm run developer -- public-publish --message "说明" --push --yes --ack-history-review
                                               审核并推送 GitHub 公开同步分支
  corepack pnpm run developer -- handoff      生成 AI / 维护者代码交接包
  corepack pnpm run developer -- maintenance  生成代码交接包和独立数据库备份

安全边界：
  release 只在本机生成已验证的生产包，不自动上传、不更新 GitHub、不部署 VPS；
  release-tag 默认只预览，确认后才会给公开 main 的精确提交创建 GitHub 标签；
  public-publish 只有显式确认后才会推送 GitHub 公开同步分支；
  生产数据库始终由服务器运维入口单独备份。`);
}

function runNode(label, script, args = []) {
  console.log(`\n== ${label} ==`);
  const result = spawnSync(process.execPath, [path.join(rootDir, 'scripts', script), ...args], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status ?? 1}`);
}

function ensureDependencies() {
  if (existsSync(path.join(rootDir, 'node_modules', '.pnpm', 'lock.yaml'))) return;
  console.log('未检测到已安装依赖，正在按 pnpm-lock.yaml 自动安装（不会修改业务数据）...');
  runPackageCommand({
    rootDir,
    label: 'pnpm install --frozen-lockfile',
    args: ['install', '--frozen-lockfile'],
  });
}

function commandVersion(command, args = ['--version']) {
  const result = spawnSync(command, args, { cwd: rootDir, encoding: 'utf8' });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout ?? '').trim().split(/\r?\n/)[0] || '(unknown version)';
}

function doctor() {
  const metadata = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const requiredNode = /^>=([0-9]+)\.([0-9]+)\.([0-9]+)/.exec(metadata.engines?.node ?? '');
  const currentNode = process.versions.node.split('.').map(Number);
  const requiredNodeParts = requiredNode ? requiredNode.slice(1).map(Number) : [22, 12, 0];
  const nodeReady = currentNode[0] > requiredNodeParts[0]
    || (currentNode[0] === requiredNodeParts[0] && (currentNode[1] > requiredNodeParts[1]
      || (currentNode[1] === requiredNodeParts[1] && currentNode[2] >= requiredNodeParts[2])));
  const packageManager = (() => {
    try { return resolvePackageManager(); } catch { return null; }
  })();
  const gitVersion = commandVersion('git');
  const dependenciesReady = existsSync(path.join(rootDir, 'node_modules', '.pnpm', 'lock.yaml'));
  const checks = [
    ['Node.js', `${process.version} (requires ${metadata.engines?.node ?? 'configured version'})`, nodeReady],
    ['Git', gitVersion ?? 'not found', Boolean(gitVersion)],
    ['Package manager', packageManager ? `${packageManager.command} ${packageManager.prefix.join(' ')}`.trim() : 'not found', Boolean(packageManager)],
    ['Dependencies', dependenciesReady ? 'installed from lockfile' : 'not installed; the developer entry can install them', true],
  ];
  console.log('OpenLabStock 本机开发环境检查');
  for (const [label, detail, ready] of checks) console.log(`${ready ? '通过' : '失败'}  ${label}: ${detail}`);
  if (!nodeReady || !gitVersion || !packageManager) {
    throw new Error('开发环境尚未就绪；请先安装 Node.js 22.12+、Git 和 Corepack（随 Node.js 提供）。');
  }
  console.log('建议：首次使用选择“验证本地代码”；缺少依赖时会按 pnpm-lock.yaml 自动安装。');
}

async function menu() {
  const choices = [
    ['doctor', '检查开发环境'],
    ['status', '查看开发状态'],
    ['check', '运行变更验证'],
    ['release', '升版并生成生产包'],
    ['release-tag', '核对公开主线并发布版本标签'],
    ['public-check', '检查公开边界'],
    ['public-prepare', '生成公开源码快照'],
    ['public-publish', '审核并推送 GitHub 公开同步分支'],
    ['handoff', '生成 AI 交接包'],
    ['maintenance', '生成交接包和数据库备份'],
    ['delivery', '核对 GitHub PR 与主线交付状态（只读）'],
  ];
  console.log('\nOpenLabStock 开发者工具');
  console.log('本菜单主要操作本机源码；带“GitHub”的选项才会连接公开仓库；不会更新 VPS。');
  choices.forEach(([key, label], index) => console.log(`${index + 1}. ${label} (${key})`));
  console.log('0. 退出');
  const answer = await prompt('选择操作：');
  const selected = choices[Number(answer) - 1]?.[0];
  if (!selected) return;
  await runCommand(selected, []);
}

function prompt(question) {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => readline.question(question, (answer) => {
    readline.close();
    resolve(answer.trim());
  }));
}

async function runPublicPublish(args) {
  if (args.length > 0) {
    runNode('public-publish', 'public-publish.mjs', ['publish', ...args]);
    return;
  }
  const message = await prompt('公开同步说明：');
  if (!message) throw new Error('公开同步说明不能为空');
  const confirmation = await prompt('输入 PUBLISH 确认创建并推送公开同步分支：');
  if (confirmation !== 'PUBLISH') {
    console.log('已取消；没有提交或推送。');
    return;
  }
  runNode('public-publish', 'public-publish.mjs', [
    'publish', '--message', message, '--push', '--yes', '--ack-history-review',
  ]);
}

async function runReleaseTag(args) {
  if (args.length > 0) {
    runNode('release:tag', 'publish-release-tag.mjs', args);
    return;
  }
  runNode('release:tag preview', 'publish-release-tag.mjs');
  const confirmation = await prompt('确认公开同步 PR 已合并；输入 TAG 创建并推送上述标签：');
  if (confirmation !== 'TAG') {
    console.log('已取消；没有创建或推送标签。');
    return;
  }
  runNode('release:tag', 'publish-release-tag.mjs', ['--push', '--yes']);
}

async function runCommand(command, args) {
  switch (command) {
    case 'doctor':
      doctor();
      return;
    case 'status':
      runNode('verify:status', 'verification-status.mjs');
      return;
    case 'delivery':
      runNode('delivery', 'delivery-status.mjs', args.length ? args : [await prompt('公开 PR 编号：')]);
      return;
    case 'check':
      ensureDependencies();
      runNode('verify:auto', 'verify-auto.mjs', args);
      return;
    case 'release':
      ensureDependencies();
      runNode('release:prepare', 'prepare-release.mjs', ['--next', ...args]);
      return;
    case 'release-tag':
      await runReleaseTag(args);
      return;
    case 'public-check':
      ensureDependencies();
      runNode('public-check', 'public-publish.mjs', ['check', ...args]);
      return;
    case 'public-prepare':
      ensureDependencies();
      runNode('public-prepare', 'public-publish.mjs', ['prepare', ...args]);
      return;
    case 'public-publish':
      ensureDependencies();
      await runPublicPublish(args);
      return;
    case 'handoff':
      runNode('handoff', 'handoff.mjs', args);
      return;
    case 'maintenance':
      runNode('maintenance:all', 'maintenance.mjs', ['all', ...args]);
      return;
    case 'help':
    case '--help':
    case '-h':
      usage();
      return;
    default:
      throw new Error(`未知开发者操作：${command}（使用 --help 查看）`);
  }
}

const argv = process.argv.slice(2).filter((argument) => argument !== '--');
const command = argv.shift();
try {
  if (!command) await menu();
  else await runCommand(command, argv);
} catch (error) {
  console.error(`Developer workflow failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

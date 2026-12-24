import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateLocalReleaseEvidence } from './publish-release-tag.mjs';
import { mainQualityRun } from './promote-main.mjs';

const repo = 'okoklabs/openlabstock';
const root = fileURLToPath(new URL('../', import.meta.url));

async function get(path) {
  const response = await fetch('https://api.github.com/repos/' + repo + '/' + path, {
    redirect: 'error', signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error('GitHub HTTP ' + response.status + '，无法确认交付状态。');
  return response.json();
}

function outcome(run) {
  return (run?.status === 'completed' ? run.conclusion : run?.status) ?? '未确认';
}

export async function deliveryStatus(number, read = get) {
  if (!/^[1-9]\d*$/.test(number)) throw new Error('请输入一个公开 PR 编号。');
  const pr = await read('pulls/' + number);
  const sha = pr.head.sha;
  if (pr.number !== Number(number) || pr.base.ref !== 'main' || pr.base.repo.full_name !== repo
      || pr.head.repo?.full_name !== repo || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error('仅支持本仓库合入 main 的 PR。');
  }
  const [head, main, actions, statuses] = await Promise.all([
    read('git/commits/' + sha), read('commits/main'),
    read('actions/runs?event=pull_request&head_sha=' + sha),
    read('commits/' + sha + '/status'),
  ]);
  if (head.sha !== sha || statuses.sha !== sha || !/^[a-f0-9]{40}$/.test(main.sha)) {
    throw new Error('GitHub 返回的提交不匹配。');
  }
  const mainRuns = await read('actions/workflows/quality.yml/runs?branch=main&event=push&head_sha=' + main.sha);
  const checks = {};
  for (const [label, file] of [['Quality', 'quality'], ['Docker', 'docker-smoke']]) {
    const run = actions.workflow_runs.find(r => r.event === 'pull_request' && r.head_sha === sha
      && r.path === '.github/workflows/' + file + '.yml'
      && r.pull_requests?.some(link => link.number === pr.number && link.base?.sha === pr.base.sha));
    checks[label] = outcome(run);
  }
  checks.CLA = statuses.statuses.find(s => s.context === 'license/cla')?.state ?? '未确认';
  return { sha, tree: head.tree.sha, main: main.sha, mainTree: main.commit.tree.sha, checks,
    mainQuality: outcome(mainQualityRun(main.sha, mainRuns.workflow_runs)),
    state: pr.merged ? '已合并' : pr.state === 'closed' ? '已关闭未合并' : pr.draft ? '草稿' : '待合并' };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const report = await deliveryStatus(args.length === 1 ? args[0] : '');
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const tree = git('rev-parse', 'HEAD^{tree}');
    const dirty = Boolean(git('status', '--porcelain'));
    const { version } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
    console.log(`PR #${args[0]}：${report.state} · ${report.sha}`);
    console.log('PR 检查：' + Object.entries(report.checks).map(([k, v]) => k + ' ' + v).join('；'));
    console.log('main：' + report.main + '；主线 Quality：' + report.mainQuality);
    console.log(`本机 ${version}：${dirty ? '有未提交变更' : '工作树干净'}；HEAD 文件树与 PR ${tree === report.tree ? '一致' : '不同'}，与 main ${tree === report.mainTree ? '一致' : '不同'}`);
    try {
      const evidence = validateLocalReleaseEvidence(root, version);
      console.log('本机生产包与源码匹配：' + evidence.archiveSha256);
    } catch (error) {
      if (dirty || (tree !== report.tree && tree !== report.mainTree)) {
        console.log('本机生产包未确认：请回到与候选匹配的干净发行工作树核对，保留原归档。');
      } else {
        console.log('本机生产包未确认：' + error.message);
      }
    }
    console.log('只读核对；PR 检查不代表主线 Quality、正式发行或线上部署。');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

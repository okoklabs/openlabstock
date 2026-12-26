import { appendFileSync } from 'node:fs';

const projects = ['desktop', 'tablet-900x1200', 'mobile-390x844'];
const desktopOnly = new Set(['receipt', 'keyboard', 'sidebar']);
const flows = {
  'first-ledger': '首次使用与恢复入口',
  workspace: '原地配对与已有库存保护',
  'review-pages': '差异清单分页与离线搜索',
  merge: '双方核对合并与旧标签接续',
  migrate: '首次迁入空服务器与确认前保护',
  stocktake: '微量盘差登记',
  print: '耗材标签下载与打印',
  restore: '单机密码帮助与备份换机', pair: '空白机配对', login: '登录与扫码确认',
  hid: '键盘扫码与旧标签', sync: '同步状态与复核', manual: '离线个人码与手工登记',
  camera: '模拟摄像头连续扫码', receipt: '成员下发与丢回执防重', keyboard: '绑卡与键盘出入库',
  sidebar: '桌面导航', export: '流水导出', labels: '耗材标识', expiry: '临期提醒',
  settings: '实验室设置', profile: '成员账号设置', handoff: '共享终端换人',
  badge: '个人码与卡片', password: '改密后重新登录',
};

export function flowMatrix(tests) {
  const labels = new Map(Object.entries(flows));
  for (const { tags } of tests) {
    for (const tag of tags) {
      if (!/^@flow-[a-z0-9-]+$/.test(tag)) continue;
      const key = tag.slice('@flow-'.length);
      if (!labels.has(key)) labels.set(key, tag);
    }
  }
  return Array.from(labels, ([key, label]) => {
    const cells = projects.map((project) => {
      if (desktopOnly.has(key) && project !== 'desktop') return '不适用';
      const matching = tests.filter((test) => test.project === project && test.tags.includes('@flow-' + key));
      if (!matching.length) return '缺失';
      if (matching.some((test) => test.outcome === 'unexpected' || test.outcome === 'flaky')) return '失败';
      if (matching.some((test) => test.outcome !== 'expected' || test.status !== 'passed')) return '未通过';
      return '通过';
    });
    return [label, ...cells];
  });
}

export default class FlowReporter {
  onBegin(_config, suite) {
    this.suite = suite;
  }

  onEnd() {
    const rows = flowMatrix(this.suite.allTests().map((test) => ({
      project: test.parent.project()?.name, tags: test.tags,
      outcome: test.outcome(), status: test.results.at(-1)?.status,
    })));
    const summary = [
      '### OpenLabStock 浏览器流程（模拟环境，不代表真机或托管验收）',
      '', '| 流程 | 桌面 | 平板 | 手机 |', '| --- | --- | --- | --- |',
      ...rows.map((row) => '| ' + row.join(' | ') + ' |'), '',
    ].join('\n');
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    if (rows.some(([, ...cells]) => cells.some((cell) => !['通过', '不适用'].includes(cell)))) {
      return { status: 'failed' };
    }
  }
}

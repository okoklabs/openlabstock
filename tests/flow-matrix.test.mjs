import assert from 'node:assert/strict';
import test from 'node:test';
import { flowMatrix } from '../scripts/flow-matrix.mjs';

test('浏览器验收表要求迁入和差异核对，并跟踪尚未命名的新流程', () => {
  const rows = flowMatrix([
    { project: 'desktop', tags: ['@flow-migrate', '@flow-review-pages', '@flow-new', '@other'], outcome: 'expected', status: 'passed' },
    { project: 'mobile-390x844', tags: ['@flow-new'], outcome: 'skipped', status: 'skipped' },
  ]);
  assert.deepEqual(rows.find(([label]) => label.includes('首次迁入')).slice(1), ['通过', '缺失', '缺失']);
  assert.deepEqual(rows.find(([label]) => label.includes('差异清单')).slice(1), ['通过', '缺失', '缺失']);
  assert.deepEqual(rows.find(([label]) => label.includes('双方核对合并')).slice(1), ['缺失', '缺失', '缺失']);
  assert.deepEqual(rows.filter(([label]) => label.startsWith('@')), [['@flow-new', '通过', '缺失', '未通过']]);
});

test('browser matrix distinguishes missing, skipped, failed and desktop-only flows', () => {
  const rows = flowMatrix([
    { project: 'desktop', tags: ['@flow-camera', '@flow-keyboard'], outcome: 'expected', status: 'passed' },
    { project: 'tablet-900x1200', tags: ['@flow-camera'], outcome: 'skipped', status: 'skipped' },
    { project: 'mobile-390x844', tags: ['@flow-camera'], outcome: 'flaky', status: 'passed' },
    { project: 'desktop', tags: ['@flow-login'], outcome: 'expected', status: 'failed' },
  ]);
  const cells = (name) => rows.find(([label]) => label.includes(name)).slice(1);
  assert.deepEqual(cells('摄像头'), ['通过', '未通过', '失败']);
  assert.deepEqual(cells('绑卡'), ['通过', '不适用', '不适用']);
  assert.deepEqual(cells('登录与扫码'), ['未通过', '缺失', '缺失']);
});

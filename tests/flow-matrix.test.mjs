import assert from 'node:assert/strict';
import test from 'node:test';
import { flowMatrix } from '../scripts/flow-matrix.mjs';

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

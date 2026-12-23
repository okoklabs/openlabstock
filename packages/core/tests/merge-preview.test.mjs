import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareMergePreview } from '../src/application/inventory/merge-preview.mjs';

function setup() {
  const snapshot = id => ({
    groups: [{ id, name: 'A 组' }],
    members: [{ id, group_id: id, name: '同学甲', active: 1, username: 'private' }],
    inventory: { materials: [{ id, name: '试管-A', unit: '盒', spec: '10 ml', quantity: 0.2, tracking_mode: 'quantity', active: 1 }] },
  });
  const local = snapshot('local'), remote = snapshot('remote');
  remote.inventory.materials[0].name = '试管 a';
  const line = { material_id: 'local', user_id: 'local', group_id: 'local', group_name: 'A 组',
    manual: true, occurred_at: '2026-01-01T01:00:00Z', quantity: 0.1, type: 'in', unit: '盒' };
  return { local, remote, line, plan: (...items) => prepareMergePreview(local, remote, items.length ? items : [line]) };
}

test('核对只接受当前候选，确认成员与耗材后才试算，取消不修改任一端', () => {
  const { local, remote, plan } = setup();
  const before = structuredClone([local, remote]);
  const { examples, estimate } = plan();
  assert.doesNotMatch(JSON.stringify(examples), /private/);
  assert.deepEqual(examples.map(row => row.key), ['member:local', 'material:local']);
  assert.equal(estimate([]).excluded, 1);
  assert.equal(estimate(['member:local']).included, 0);
  assert.throws(() => estimate(['material:other']), { statusCode: 400 });
  assert.throws(() => estimate(['member:local', 'member:local']), { statusCode: 400 });
  const result = estimate(examples.map(row => row.key));
  assert.equal(result.included, 1);
  assert.equal(result.examples[0].after, 0.3);
  assert.equal(estimate([]).examples[0].after, undefined);
  assert.deepEqual([local, remote], before);
});

test('同名不直接合并；重名、停用、调组、单位或规格冲突、删除和已有对应都不能勾选', () => {
  for (const change of [
    r => r.members.push({ ...r.members[0], id: 'another' }),
    (r, l) => r.members[0].name = l.members[0].name = '系统所有者',
    r => r.members[0].active = 0, r => r.groups[0].name = 'B 组',
    r => r.inventory.materials[0].spec = '50 ml', r => r.inventory.materials[0].unit = '支',
    r => r.inventory.materials[0].active = 0, r => r.inventory.materials[0].tracking_mode = 'tracked',
    (_, l) => l.members.length = 0,
    (_, l) => l.members.push({ ...l.members[0], name: '同学乙', id: 'remote' }),
  ]) {
    const { local, remote, plan } = setup();
    change(remote, local);
    const { examples, estimate } = plan();
    const excluded = examples.find(row => row.reason);
    assert.ok(excluded, String(change));
    assert.equal(excluded.key, undefined);
    assert.equal(estimate(examples.flatMap(row => row.key ?? [])).included, 0);
  }
});

test('复用原编号，按登记时间逐笔试算；不完整的一项整项排除，不影响其他耗材', () => {
  const { local, remote, line, plan } = setup();
  Object.assign(remote, structuredClone(local));
  for (const view of [local, remote]) {
    view.inventory.materials.push({ ...view.inventory.materials[0], id: 'other', name: '手套' });
  }
  for (const bad of [{ type: 'out', quantity: 1 }, { manual: false }, { group_name: '原分组' }, { unit: '桶' }]) {
    const preview = plan({ ...line, quantity: 10, occurred_at: '2026-01-02T01:00:00Z' }, { ...line, ...bad },
      { ...line, material_id: 'other' });
    assert.equal(preview.examples.length, 0);
    const result = preview.estimate([]);
    assert.deepEqual([result.included, result.excluded], [1, 2]);
    assert.equal(result.examples[0].after, undefined);
    assert.equal(result.examples[1].after, 0.3);
  }
});

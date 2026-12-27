import assert from 'node:assert/strict';
import test from 'node:test';
import { labelContent, labelTemplate } from '../src/scripts/label-template.mjs';
import { stockReads } from '../src/scripts/stock-reads.mjs';

test('label presets keep identity, ignore stale fields and never print mutable stock', () => {
  const material = { id: 'item', name: '玻璃瓶', category: '容器', spec: '20 mL', availableQuantity: 66 };
  const render = (template, unit = null) => labelContent(template, material, unit, '实验室', '扫码登记');
  const standard = { title: '玻璃瓶', brand: '实验室', instruction: '扫码登记', detail: '容器 · 20 mL', identifier: 'item' };
  assert.deepEqual(render(null), standard);
  assert.deepEqual(render({ mode: 'stale', custom: false }), standard);
  assert.deepEqual(render({ mode: 'compact' }), { title: '玻璃瓶', brand: '', instruction: '', detail: '20 mL', identifier: '' });
  const custom = labelTemplate({ mode: 'custom', custom: ['category', 'quantity', 'category', 'identifier'] });
  assert.deepEqual(custom.custom, ['category', 'identifier']);
  assert.deepEqual(render(custom), { title: '玻璃瓶', brand: '', instruction: '', detail: '容器', identifier: 'item' });
  const unit = { displayLabel: '一号箱', id: 'unit' };
  assert.deepEqual(render({ mode: 'custom', custom: [] }, unit),
    { title: '一号箱', brand: '', instruction: '', detail: '玻璃瓶', identifier: '' });
  assert.equal(render(custom, unit).identifier, 'unit');
});

test('only unchanged or improving shortages remain read, including after a partial refill', () => {
  const item = (availableQuantity, safetyStock = 5) => ({ id: 'b', availableQuantity, safetyStock });
  const read = stockReads([item(1)], null, true);
  assert.deepEqual(stockReads([item(1)], read), read);
  const replenished = stockReads([item(4)], read);
  assert.deepEqual(replenished, { b: [4, 5] });
  assert.deepEqual(stockReads([item(3)], replenished), {});
  assert.deepEqual(stockReads([item(1, 6)], read), {});
  assert.deepEqual(stockReads([item(0)], read), {});
  assert.deepEqual(stockReads([item(1)], stockReads([], read)), {});
  assert.deepEqual(stockReads([item(1)], { b: [null, 5] }), {});
});

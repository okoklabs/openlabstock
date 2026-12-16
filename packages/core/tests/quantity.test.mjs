import assert from 'node:assert/strict';
import test from 'node:test';
import { addQuantity, planQuantityMovement } from '../src/domain/inventory/quantity.mjs';

test('decimal balances preserve fractional stock across movements and scientific notation', () => {
  assert.equal(addQuantity(0.1, 0.2), 0.3);
  assert.equal(addQuantity(2.3, -0.9), 1.4);
  assert.equal(addQuantity(1e-7, -9e-8), 1e-8);
  assert.equal(addQuantity(1e-13, -1e-13), 0);
  assert.equal(addQuantity(1e21, 2e21), 3e21);
});

test('movements reject underflow, lost precision, overflow and changed units', () => {
  const material = { quantity: 1, unit: 'box' };
  assert.equal(planQuantityMovement(material, 'out', 1.0000000000000002).reason, 'insufficient');
  assert.equal(planQuantityMovement(material, 'in', 1e-20).reason, 'precision');
  assert.equal(planQuantityMovement(material, 'in', 1, 'piece').reason, 'unit');
  assert.equal(planQuantityMovement(material, 'out', 0).reason, 'invalid');
  assert.equal(addQuantity(Number.MAX_VALUE, Number.MAX_VALUE), null);
  assert.equal(addQuantity(1, Infinity), null);
  assert.equal(material.quantity, 1);
});

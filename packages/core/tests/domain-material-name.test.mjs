import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizedMaterialName } from '../src/domain/materials/name.mjs';

test('material identity comparison normalizes width, case, spacing and separators', () => {
  assert.equal(normalizedMaterialName('  １Ｍ  NaCl－Ａ  '), '1mnacla');
  assert.equal(normalizedMaterialName('Buffer (A) / Lot-2'), 'bufferalot2');
});

test('material identity comparison safely handles empty and non-string values', () => {
  assert.equal(normalizedMaterialName(null), '');
  assert.equal(normalizedMaterialName(undefined), '');
  assert.equal(normalizedMaterialName(123), '123');
});

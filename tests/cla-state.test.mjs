import assert from 'node:assert/strict';
import test from 'node:test';
import { checkClaState, CLA_STATUS_DOCUMENTS, validateClaSources } from '../scripts/cla-state.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function activeFixture() {
  const activationDate = '2026-09-03';
  return {
    claSource: `**Agreement version:** 1.0\n**Activation date:** ${activationDate}\n> **STATUS: ACTIVE as of ${activationDate}.**\n| Agreement status | Active; signatures accepted through CLA Assistant |\n`,
    metadata: Object.fromEntries([
      'legalName', 'contactEmail', 'legalCapacity', 'rightsAuthority', 'privacyNotice', 'internationalTransfer',
    ].map((field) => [field, { required: true }])),
    documents: Object.fromEntries(CLA_STATUS_DOCUMENTS.map((file) => [file, `CLA v1.0 active ${activationDate}\n`])),
  };
}

test('active CLA state stays consistent across public documentation', () => {
  const result = checkClaState(rootDir);
  assert.deepEqual(result.failures, []);
  assert.equal(result.version, '1.0');
  assert.equal(result.activationDate, '2026-09-03');
  assert.equal(result.metadataFields, 6);
});

test('CLA state validation rejects inactive wording and incomplete metadata', () => {
  const fixture = activeFixture();
  fixture.documents['README.md'] = 'The CLA is not active. 2026-09-03\n';
  delete fixture.metadata.internationalTransfer;
  const result = validateClaSources(fixture);
  assert.ok(result.failures.some((failure) => failure.includes('README.md')));
  assert.ok(result.failures.some((failure) => failure.includes('internationalTransfer')));
});

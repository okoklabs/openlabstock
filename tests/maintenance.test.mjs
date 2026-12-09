import test from 'node:test';
import assert from 'node:assert/strict';

import { parseHandoffArgs } from '../scripts/maintenance.mjs';

test('maintenance handoff options keep the combined backup entry point explicit', () => {
  assert.deepEqual(
    parseHandoffArgs(['--output', 'openlabstock-handoff-20260918T120000Z.tar.gz', '--no-untracked']),
    { output: 'openlabstock-handoff-20260918T120000Z.tar.gz', includeUntracked: false },
  );
});

test('maintenance handoff options reject unknown flags instead of guessing', () => {
  assert.throws(() => parseHandoffArgs(['--database']), /Unknown handoff option/);
});

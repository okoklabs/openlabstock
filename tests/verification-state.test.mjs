import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { documentationState } from '../scripts/verification-state.mjs';

test('documentation state ignores release, handoff and test artifact directories', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openlabstock-doc-state-'));
  try {
    await writeFile(path.join(root, 'README.md'), '# public\n');
    for (const directory of ['.release-old', 'handoffs', 'test-results']) {
      await mkdir(path.join(root, directory), { recursive: true });
      await writeFile(path.join(root, directory, 'generated.md'), '# generated\n');
    }
    const state = documentationState(root);
    assert.deepEqual(state.files, ['README.md']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

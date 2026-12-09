import assert from 'node:assert/strict';
import test from 'node:test';
import { openStorageBackend } from '../src/storage/open.mjs';

test('SQLite selection routes to the SQLite adapter without invoking PostgreSQL', async () => {
  const options = { dataDir: 'test-data' };
  const adapter = { capabilities: { backend: 'sqlite' } };
  let sqliteAdapterCalled = false;
  let postgresAdapterCalled = false;

  const result = await openStorageBackend(options, {
    openSqliteStorage: async (received) => {
      sqliteAdapterCalled = true;
      assert.equal(received, options);
      return adapter;
    },
    openPostgresStorage: async () => {
      postgresAdapterCalled = true;
      throw new Error('PostgreSQL adapter must not be selected for SQLite');
    },
  });

  assert.equal(result, adapter);
  assert.equal(sqliteAdapterCalled, true);
  assert.equal(postgresAdapterCalled, false);
});

test('PostgreSQL selection uses only the explicitly supplied adapter', async () => {
  const options = { backend: 'postgresql', connectionString: 'postgresql://test.invalid/openlabstock' };
  const adapter = { capabilities: { backend: 'postgres' } };
  let receivedOptions;

  const result = await openStorageBackend(options, {
    openPostgresStorage: async (received) => {
      receivedOptions = received;
      return adapter;
    },
  });

  assert.equal(result, adapter);
  assert.equal(receivedOptions, options);
});

test('PostgreSQL selection fails clearly when the optional adapter is not installed', async () => {
  await assert.rejects(
    openStorageBackend({ backend: 'postgresql' }),
    { code: 'STORAGE_BACKEND_ADAPTER_REQUIRED' },
  );
});

test('unsupported storage backends fail without loading a database adapter', async () => {
  await assert.rejects(
    openStorageBackend({ backend: 'mysql' }, {
      openPostgresStorage: () => assert.fail('Unexpected PostgreSQL adapter load'),
    }),
    { code: 'STORAGE_BACKEND_UNSUPPORTED' },
  );
});

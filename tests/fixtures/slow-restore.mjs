import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

// Keep the real database closed across at least one one-second scheduler tick.
const rename = fs.rename;
fs.rename = async (source, target) => {
  if (String(target).includes('.restore-rollback-')) {
    console.log('restore: storage closed');
    await delay(1300);
  }
  return rename(source, target);
};
syncBuiltinESMExports();

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPackageScript } from './package-manager.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
for (const [label, script] of [
  ['check:public', 'check:public'],
  ['astro', 'check'],
  ['build', 'build'],
]) {
  runPackageScript({ rootDir, label, script });
}
if (process.argv.includes('--workbench')) {
  runPackageScript({ rootDir, label: 'workbench', script: 'test:e2e', args: ['--grep', '@workbench', '--workers=3'] });
}
console.log('UI checks passed. Full release verification remains separate.');

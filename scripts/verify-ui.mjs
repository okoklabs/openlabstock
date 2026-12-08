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
console.log('\nUI verification passed. Use verify:quick for behavior changes and verify for high-risk or release changes.');

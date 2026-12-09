import { runPackageScript } from './package-manager.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function run(label, script, args = []) {
  runPackageScript({ rootDir, label, script, args });
}

// Fast local feedback for ordinary implementation work. It intentionally
// omits the production build, public-boundary scan, dependency audit and
// release packaging. verify:auto or verify remains required before release.
run('astro', 'check');
run('tests', 'test');

console.log('Development verification passed. Run verify:auto for risk-based checks or verify before release.');

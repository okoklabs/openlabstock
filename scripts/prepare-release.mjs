import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPackageScript } from './package-manager.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const rawArgs = process.argv.slice(2).filter((argument) => argument !== '--');
const nextVersion = rawArgs.includes('--next');
const releaseArgs = rawArgs.filter((argument) => argument !== '--next');
function run(label, args) {
  const [script, ...scriptArgs] = args.slice(1);
  return runPackageScript({ rootDir, label, script, args: scriptArgs });
}

function runNode(label, args) {
  console.log(`\n== ${label} ==`);
  const result = spawnSync(process.execPath, args, { cwd: rootDir, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status ?? 1}`);
}

const packagePath = path.join(rootDir, 'package.json');
const originalPackage = readFileSync(packagePath);
let versionWasBumped = false;

try {
  if (nextVersion) {
    runNode('version:next', ['scripts/next-version.mjs']);
    versionWasBumped = true;
  }
  run('verify:auto', ['run', 'verify:auto', '--', '--full', '--refresh-audit']);
  run('release', ['run', 'release', '--', ...releaseArgs]);
} catch (error) {
  if (versionWasBumped) {
    writeFileSync(packagePath, originalPackage);
    console.error('发布未完成，已恢复 package.json 的原版本；不会留下半成品升版。');
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextPackageReleaseVersion } from './release-version.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const packagePath = path.join(rootDir, 'package.json');
const metadata = JSON.parse(readFileSync(packagePath, 'utf8'));
const currentVersion = String(metadata.version ?? '');
const args = process.argv.slice(2).filter((argument) => argument !== '--');
const unknown = args.filter((argument) => argument !== '--dry-run');
if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]}`);
const dryRun = args.includes('--dry-run');
metadata.version = nextPackageReleaseVersion(currentVersion);
if (!dryRun) writeFileSync(packagePath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
console.log(`Version ${dryRun ? 'preview' : 'updated'}: ${currentVersion} -> ${metadata.version}`);

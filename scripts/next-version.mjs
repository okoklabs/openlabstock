import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadPages, updateDownloads, verifyDownloads } from './download-links.mjs';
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
const pages = new Map(downloadPages.map((file) => [
  file, updateDownloads(readFileSync(path.join(rootDir, file), 'utf8'), metadata.version),
]));
verifyDownloads(rootDir, metadata.version, (file) => pages.get(file));
if (!dryRun) {
  for (const [file, content] of pages) writeFileSync(path.join(rootDir, file), content);
  writeFileSync(packagePath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
}
console.log(`Version ${dryRun ? 'preview' : 'updated'}: ${currentVersion} -> ${metadata.version}`);

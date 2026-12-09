import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const websiteDir = join(rootDir, 'openlabstock-landing');
const defaultOutputDir = resolve(rootDir, '..', 'openlabstock-website-releases');
const requiredFiles = ['index.html', 'styles.css', 'script.js'];
const publicRootFiles = [...requiredFiles, 'flyer-a4.html'];

function usage() {
  console.log('Usage: corepack pnpm run website:package -- [--output path.tar.gz]');
  console.log('Default output: ../openlabstock-website-releases/openlabstock-website-YYYYMMDDTHHMMSSmmmZ.tar.gz');
}

function timestamp(date = new Date()) {
  const iso = date.toISOString();
  return iso.replace(/[-:.]/g, '');
}

function collectFiles(relativePath = '') {
  const absolutePath = join(websiteDir, relativePath);
  const stat = lstatSync(absolutePath);
  if (stat.isFile()) return [relativePath.replaceAll('\\', '/')];
  if (!stat.isDirectory()) throw new Error(`Unsupported website entry: ${relativePath}`);
  return readdirSync(absolutePath, { withFileTypes: true }).flatMap((entry) => {
    const child = relativePath ? `${relativePath}/${entry.name}` : entry.name;
    if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db') return [];
    if (entry.isDirectory()) return collectFiles(child);
    if (entry.isFile()) return [child.replaceAll('\\', '/')];
    throw new Error(`Unsupported website entry: ${child}`);
  });
}

function parseOutput() {
  const args = process.argv.slice(2).filter((value) => value !== '--');
  if (args.includes('--help') || args.includes('-h')) {
    usage();
    process.exit(0);
  }
  const outputIndex = args.indexOf('--output');
  if (outputIndex >= 0 && (!args[outputIndex + 1] || args[outputIndex + 1].startsWith('--'))) {
    throw new Error('--output requires a .tar.gz path');
  }
  const recognized = new Set(outputIndex >= 0 ? ['--output', args[outputIndex + 1]] : []);
  const unknown = args.filter((value) => !recognized.has(value));
  if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]}`);
  const now = timestamp();
  const defaultName = `openlabstock-website-${now}.tar.gz`;
  const outputValue = outputIndex >= 0 ? args[outputIndex + 1] : join(defaultOutputDir, defaultName);
  const outputPath = resolve(rootDir, outputValue);
  const outputName = basename(outputPath);
  if (!/^openlabstock-website-\d{8}T\d{9}Z\.tar\.gz$/.test(outputName)) {
    throw new Error(`官网包文件名必须是 openlabstock-website-YYYYMMDDTHHMMSSmmmZ.tar.gz：${outputName}`);
  }
  if (existsSync(outputPath)) throw new Error(`官网包已存在，请使用新的 UTC 时间戳：${outputPath}`);
  return { outputPath, outputName };
}

const { outputPath, outputName } = parseOutput();
for (const entry of requiredFiles) {
  if (!existsSync(join(websiteDir, entry))) throw new Error(`官网源码缺少必需文件：${entry}`);
}
if (!existsSync(join(websiteDir, 'assets'))) throw new Error('官网源码缺少必需目录：assets');

const files = [
  ...publicRootFiles.filter((entry) => existsSync(join(websiteDir, entry))),
  ...collectFiles('assets'),
].sort();
const listingInput = `${files.join('\n')}\n`;
mkdirSync(dirname(outputPath), { recursive: true });
const tar = spawnSync('tar', ['-czf', outputPath, '-C', websiteDir, '--files-from=-'], {
  input: listingInput,
  encoding: 'utf8',
  stdio: ['pipe', 'pipe', 'pipe'],
});
if (tar.error) throw tar.error;
if (tar.status !== 0) throw new Error(`tar failed (${tar.status}): ${String(tar.stderr).trim()}`);

const archiveSha256 = createHash('sha256').update(readFileSync(outputPath)).digest('hex').toUpperCase();
const indexSha256 = createHash('sha256').update(readFileSync(join(websiteDir, 'index.html'))).digest('hex').toUpperCase();
const manifestPath = join(dirname(outputPath), outputName.replace(/\.tar\.gz$/, '.manifest.txt'));
const manifest = [
  'package: openlabstock-website',
  `archive: ${outputName}`,
  `created-at: ${new Date().toISOString()}`,
  `sha256: ${archiveSha256}`,
  `index-sha256: ${indexSha256}`,
  `entries: ${files.length}`,
  '',
  ...files,
  '',
].join('\n');
writeFileSync(manifestPath, manifest, 'utf8');

const listing = spawnSync('tar', ['-tzf', outputPath], { encoding: 'utf8' });
if (listing.error) throw listing.error;
if (listing.status !== 0) throw new Error(`Unable to inspect website archive: ${String(listing.stderr).trim()}`);
for (const required of requiredFiles) {
  if (!String(listing.stdout).split(/\r?\n/).some((entry) => entry === required || entry === `./${required}`)) {
    throw new Error(`官网包缺少必需文件：${required}`);
  }
}

console.log(`Website archive: ${outputPath}`);
console.log(`Website manifest: ${manifestPath}`);
console.log(`SHA-256: ${archiveSha256}`);
console.log(`Index SHA-256: ${indexSha256}`);
console.log(`Entries: ${files.length}`);

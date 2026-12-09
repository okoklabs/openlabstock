import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkClaState } from './cla-state.mjs';
import { DOCUMENTATION_RECEIPT, documentationState } from './verification-state.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const ignoredDirectories = new Set(['.git', '.astro', 'node_modules', 'dist', 'data', 'backups']);
const storageSource = readFileSync(path.join(rootDir, 'storage.mjs'), 'utf8');
const schemaVersionMatch = /export const CURRENT_SCHEMA_VERSION\s*=\s*(\d+)\s*;/.exec(storageSource);
if (!schemaVersionMatch) throw new Error('无法从 storage.mjs 读取 CURRENT_SCHEMA_VERSION');
const currentSchemaVersion = Number(schemaVersionMatch[1]);

function collectMarkdownFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && (ignoredDirectories.has(entry.name) || entry.name.startsWith('.release-') || entry.name === 'handoffs' || entry.name === 'test-results')) continue;
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectMarkdownFiles(absolutePath));
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(absolutePath);
  }
  return files;
}

function localTarget(rawTarget) {
  let target = rawTarget.trim();
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
  if (!target || target.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith('//')) return '';
  target = target.split('#', 1)[0].split('?', 1)[0];
  try { return decodeURIComponent(target); } catch { return target; }
}

const failures = [];
const schemaFailures = [];
const markdownFiles = collectMarkdownFiles(rootDir).sort();
for (const filePath of markdownFiles) {
  const content = readFileSync(filePath, 'utf8');
  const relativeSource = path.relative(rootDir, filePath).replaceAll('\\', '/');
  for (const match of content.matchAll(/!?\[[^\]]*\]\((<[^>]+>|[^)\s]+)(?:\s+["'][^)]*["'])?\)/g)) {
    const target = localTarget(match[1]);
    if (!target) continue;
    const resolved = path.resolve(path.dirname(filePath), target);
    const relativeTarget = path.relative(rootDir, resolved);
    if (relativeTarget === '..' || relativeTarget.startsWith(`..${path.sep}`) || path.isAbsolute(relativeTarget)) {
      const line = content.slice(0, match.index).split('\n').length;
      failures.push(`${relativeSource}:${line} -> ${match[1]} (target escapes repository root)`);
      continue;
    }
    if (!existsSync(resolved)) {
      const line = content.slice(0, match.index).split('\n').length;
      failures.push(`${relativeSource}:${line} -> ${match[1]}`);
    }
  }
  for (const match of content.matchAll(/数据库结构版本(?:为|是)\s*(\d+)/g)) {
    const documentedVersion = Number(match[1]);
    if (documentedVersion !== currentSchemaVersion) {
      const line = content.slice(0, match.index).split('\n').length;
      schemaFailures.push(`${relativeSource}:${line} -> 文档写为 ${documentedVersion}，当前运行时为 ${currentSchemaVersion}`);
    }
  }
}

if (failures.length) {
  console.error('Markdown local link check failed:');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
if (schemaFailures.length) {
  console.error('数据库结构版本文档检查失败：');
  for (const failure of schemaFailures) console.error(`- ${failure}`);
  process.exit(1);
}

const claState = checkClaState(rootDir);
if (claState.failures.length) {
  console.error('CLA documentation state check failed:');
  for (const failure of claState.failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(`Markdown local links: ${markdownFiles.length} files checked`);
console.log(`CLA documentation: v${claState.version} active since ${claState.activationDate}; ${claState.metadataFields} required metadata fields`);
const state = documentationState(rootDir, markdownFiles);
writeFileSync(path.join(rootDir, DOCUMENTATION_RECEIPT), `${JSON.stringify({
  format: 1,
  fingerprint: state.fingerprint,
  files: state.files.length,
  entries: state.entries,
  verifiedAt: new Date().toISOString(),
}, null, 2)}\n`, 'utf8');
console.log(`Documentation receipt: ${DOCUMENTATION_RECEIPT}`);

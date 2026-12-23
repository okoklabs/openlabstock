import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTO_VERIFICATION_RECEIPT, assertStableInputs, gitHead, readAutoVerificationReceipt, repositoryState } from './verification-state.mjs';
import { selectVerificationGate } from './verification-gates.mjs';
import { runPackageScript } from './package-manager.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const metadata = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const argv = process.argv.slice(2);
const force = argv.includes('--force');
const refreshAudit = argv.includes('--refresh-audit');
const requireFull = refreshAudit || argv.includes('--full');

function gitList(args) {
  try { return execFileSync('git', [...args, '-z'], { cwd: rootDir, encoding: 'utf8' }).split('\0').filter(Boolean); } catch { return []; }
}
function changedPaths(receipt, currentState) {
  if (receipt?.entries) {
    const paths = new Set([...Object.keys(receipt.entries), ...Object.keys(currentState.entries)]);
    return [...paths].filter((entry) => receipt.entries[entry] !== currentState.entries[entry]).sort();
  }
  const paths = new Set([...gitList(['diff', '--name-only']), ...gitList(['diff', '--cached', '--name-only']), ...gitList(['ls-files', '--others', '--exclude-standard'])]);
  if (receipt?.gitHead) for (const entry of gitList(['diff', '--name-only', `${receipt.gitHead}..HEAD`])) paths.add(entry);
  return [...paths].map((entry) => entry.replaceAll('\\', '/')).sort();
}
function run(label, args) {
  const [script, ...scriptArgs] = args.slice(1);
  try {
    runPackageScript({ rootDir, label, script, args: scriptArgs });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const before = repositoryState(rootDir);
const existing = readAutoVerificationReceipt(rootDir);
if (!force && !requireFull && existing?.format === 1 && existing.fingerprint === before.fingerprint && existing.node === process.version) {
  console.log(`Automatic verification reused: ${existing.gate} (${existing.verifiedAt})`);
  console.log('No repository inputs changed, so no checks were repeated.');
  process.exit(0);
}
const paths = changedPaths(existing, before);
const gate = selectVerificationGate({ paths, existingGitHead: existing?.gitHead ?? '', force, requireFull });
console.log(`Changed paths: ${paths.length || 'unknown'}`);
console.log(`Selected gate: ${gate}`);
if (requireFull) console.log('Full gate requested; reusable verification evidence will still be honored.');
if (gate === 'check:docs' && metadata.scripts?.['check:public']) run('check:public', ['run', 'check:public']);
const verifyArgs = force ? ['--', '--force'] : refreshAudit ? ['--', '--refresh-audit'] : [];
run(gate, ['run', gate, ...verifyArgs]);
if (paths.some((entry) => entry.endsWith('.md')) && !['check:docs', 'verify'].includes(gate)) run('check:docs', ['run', 'check:docs']);
const after = repositoryState(rootDir);
assertStableInputs(before, after, { allowBuild: gate === 'verify' || gate === 'verify:ui' });
writeFileSync(path.join(rootDir, AUTO_VERIFICATION_RECEIPT), `${JSON.stringify({ format: 1, version: metadata.version, fingerprint: after.fingerprint, files: after.files.length, entries: after.entries, verifiedAt: new Date().toISOString(), node: process.version, gate, gitHead: gitHead(rootDir) }, null, 2)}\n`, 'utf8');
console.log(`Automatic verification receipt: ${AUTO_VERIFICATION_RECEIPT}`);

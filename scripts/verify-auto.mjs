import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTO_VERIFICATION_RECEIPT, assertStableInputs, gitHead, readAutoVerificationReceipt, repositoryState, verificationState } from './verification-state.mjs';
import { initialBaseline, selectVerificationGate } from './verification-gates.mjs';
import { runPackageScript } from './package-manager.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const metadata = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const argv = process.argv.slice(2);
const force = argv.includes('--force');
const refreshAudit = argv.includes('--refresh-audit');
const requireFull = refreshAudit || argv.includes('--full');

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
const compatible = existing?.format === 1 && existing.node === process.version && existing.entries && existing.gitHead;
const built = () => existsSync(path.join(rootDir,'dist')) && verificationState(rootDir).fingerprint;
if (!force && !requireFull && compatible && existing.fingerprint === before.fingerprint
    && (['check:docs','verify:quick'].includes(existing.gate)
      || (existing.gate === 'verify:ui' && existing.build && existing.build === built()))) {
  console.log(`Automatic verification reused: ${existing.gate} (${existing.verifiedAt})`);
  console.log('No repository inputs changed, so no checks were repeated.');
  process.exit(0);
}
const baseline = !existing && !force && !requireFull ? initialBaseline(rootDir) : null;
const paths = compatible
  ? [...new Set([...Object.keys(existing.entries), ...Object.keys(before.entries)])]
      .filter(entry => existing.entries[entry] !== before.entries[entry]).sort()
  : baseline?.paths ?? [];
const gate = selectVerificationGate({ paths, existingGitHead: compatible || baseline?.head, force, requireFull });
console.log(`Changed paths: ${paths.length || 'unknown'}`);
console.log(`Selected gate: ${gate}`);
if (requireFull) console.log('Full gate requested; reusable verification evidence will still be honored.');
if (gate === 'check:docs' && metadata.scripts?.['check:public']) run('check:public', ['run', 'check:public']);
const verifyArgs = force ? ['--', '--force'] : refreshAudit ? ['--', '--refresh-audit'] : [];
run(gate, ['run', gate, ...verifyArgs]);
if (paths.some((entry) => entry.endsWith('.md')) && !['check:docs', 'verify'].includes(gate)) run('check:docs', ['run', 'check:docs']);
const after = repositoryState(rootDir);
assertStableInputs(before, after, { allowBuild: gate === 'verify' || gate === 'verify:ui' });
const receipt = { format: 1, version: metadata.version, fingerprint: after.fingerprint, files: after.files.length,
  entries: after.entries, verifiedAt: new Date().toISOString(), node: process.version, gate,
  build: gate === 'verify:ui' ? built() : undefined, gitHead: gitHead(rootDir) };
writeFileSync(path.join(rootDir, AUTO_VERIFICATION_RECEIPT), JSON.stringify(receipt, null, 2)+'\n', 'utf8');
console.log(`Automatic verification receipt: ${AUTO_VERIFICATION_RECEIPT}`);

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPackageCommand } from './package-manager.mjs';
import {
  AUDIT_MAX_AGE_MS,
  assertStableInputs,
  dependencyState,
  documentationState,
  evidenceIsFresh,
  licenseState,
  readDocumentationReceipt,
  readPublicBoundaryReceipt,
  readVerificationReceipt,
  repositoryState,
  VERIFICATION_RECEIPT,
  verificationState,
} from './verification-state.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const force = process.argv.slice(2).includes('--force');
const metadata = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

function run(label, args) {
  try {
    runPackageCommand({ rootDir, label, args });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

const existing = readVerificationReceipt(rootDir);
const currentRuntime = verificationState(rootDir);
const currentDependencies = dependencyState(rootDir);
const currentLicenses = licenseState(rootDir);
const currentDocs = documentationState(rootDir);
const currentPublic = repositoryState(rootDir);
const runtimeFresh = !force && existing
  && [1, 2].includes(existing.format)
  && existing.version === metadata.version
  && existsSync(path.join(rootDir, 'dist'))
  && existing.fingerprint === currentRuntime.fingerprint
  && existing.node === process.version;
const docsReceipt = readDocumentationReceipt(rootDir);
const publicReceipt = readPublicBoundaryReceipt(rootDir);
const docsFresh = !force && docsReceipt?.format === 1 && docsReceipt.fingerprint === currentDocs.fingerprint;
const publicFresh = !force && publicReceipt?.format === 1 && publicReceipt.fingerprint === currentPublic.fingerprint;
const licensesFresh = !force && evidenceIsFresh(existing?.licenses, currentLicenses);
const auditFresh = !force && !process.argv.includes('--refresh-audit')
  && evidenceIsFresh(existing?.audit, currentDependencies, { maxAgeMs: AUDIT_MAX_AGE_MS, node: process.version });

run('check:naming', ['run', 'check:naming']);
if (!publicFresh) run('check:public', ['run', 'check:public']);
if (!docsFresh) run('check:docs', ['run', 'check:docs']);
// Fail on registry or policy errors before the more expensive build and regression.
if (!licensesFresh) run('check:licenses', ['run', 'check:licenses']);
if (!auditFresh) run('production-audit', ['audit', '--prod']);
const auditTime = new Date().toISOString();
let testedRuntime = currentRuntime;
if (!runtimeFresh) {
  run('astro', ['run', 'check']);
  run('build', ['run', 'build']);
  testedRuntime = verificationState(rootDir);
  assertStableInputs(currentRuntime, testedRuntime, { allowBuild: true });
  run('tests', ['test']);
}

const verifiedState = verificationState(rootDir);
assertStableInputs(testedRuntime, verifiedState);
assertStableInputs(currentPublic, repositoryState(rootDir), { allowBuild: !runtimeFresh });
const verifiedDependencies = dependencyState(rootDir);
const verifiedLicenses = licenseState(rootDir);
const receipt = {
  format: 2,
  version: metadata.version,
  fingerprint: verifiedState.fingerprint,
  files: verifiedState.files.length,
  verifiedAt: new Date().toISOString(),
  node: process.version,
  checks: ['naming', 'public-boundary', 'docs', 'licenses', 'astro', 'build', 'tests', 'production-audit'],
  licenses: licensesFresh ? existing.licenses : { fingerprint: verifiedLicenses.fingerprint, verifiedAt: new Date().toISOString() },
  audit: auditFresh ? existing.audit : { fingerprint: verifiedDependencies.fingerprint, verifiedAt: auditTime, node: process.version },
};
writeFileSync(path.join(rootDir, VERIFICATION_RECEIPT), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
console.log(`Verification receipt: ${VERIFICATION_RECEIPT}`);
console.log(`Verification fingerprint: ${receipt.fingerprint}`);

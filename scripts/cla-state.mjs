import { readFileSync } from 'node:fs';
import path from 'node:path';

export const CLA_STATUS_DOCUMENTS = [
  'AGENTS.md',
  'CONTRIBUTING.md',
  'README.md',
  'README.en.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'docs/CLA_ASSISTANT_SETUP.md',
  'docs/REPOSITORY_GOVERNANCE.md',
  'docs/legal/CLA_GUIDE.zh-CN.md',
  'docs/legal/CLA_PRIVACY_NOTICE.md',
];

const inactivePattern = /\bNOT ACTIVE\b|PREPARED FOR ACTIVATION|\bnot active\b|尚未启用|仍处于未启用|待启用|不接受 CLA 签署/iu;
const requiredMetadataFields = [
  'legalName',
  'contactEmail',
  'legalCapacity',
  'rightsAuthority',
  'privacyNotice',
  'internationalTransfer',
];

export function validateClaSources({ claSource, metadata, documents }) {
  const failures = [];
  const version = /\*\*Agreement version:\*\*\s*([^\r\n]+)/.exec(claSource)?.[1]?.trim() ?? '';
  const activationDate = /\*\*Activation date:\*\*\s*(\d{4}-\d{2}-\d{2})/.exec(claSource)?.[1] ?? '';
  if (!version) failures.push('CLA.md is missing Agreement version');
  if (!activationDate) failures.push('CLA.md is missing an ISO activation date');
  if (activationDate && !claSource.includes(`STATUS: ACTIVE as of ${activationDate}`)) {
    failures.push('CLA.md active status does not match its activation date');
  }
  if (!claSource.includes('| Agreement status | Active; signatures accepted through CLA Assistant |')) {
    failures.push('CLA.md Activation Record is not active');
  }
  if (inactivePattern.test(claSource)) failures.push('CLA.md still contains an inactive-status marker');

  for (const field of requiredMetadataFields) {
    if (!metadata?.[field] || metadata[field].required !== true) {
      failures.push(`CLA metadata field ${field} is missing or not required`);
    }
  }

  for (const [documentPath, source] of Object.entries(documents)) {
    if (inactivePattern.test(source)) failures.push(`${documentPath} contradicts the active CLA state`);
    if (activationDate && !source.includes(activationDate)) {
      failures.push(`${documentPath} does not identify the active CLA date ${activationDate}`);
    }
  }
  return { failures, version, activationDate, metadataFields: requiredMetadataFields.length };
}

export function checkClaState(rootDir) {
  const documents = Object.fromEntries(CLA_STATUS_DOCUMENTS.map((relativePath) => [
    relativePath,
    readFileSync(path.join(rootDir, relativePath), 'utf8'),
  ]));
  return validateClaSources({
    claSource: readFileSync(path.join(rootDir, 'CLA.md'), 'utf8'),
    metadata: JSON.parse(readFileSync(path.join(rootDir, '.github', 'cla', 'metadata.json'), 'utf8')),
    documents,
  });
}

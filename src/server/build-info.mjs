import { readFileSync } from 'node:fs';

const sourceCommitPattern = /^[0-9a-f]{7,64}$/i;

const text = (value, fallback = '') => {
  const result = String(value ?? '').trim();
  return result || fallback;
};

const safeSourceCommit = (value) => {
  const result = text(value);
  return result && sourceCommitPattern.test(result) ? result.toLowerCase() : '';
};

function packagedSourceCommit() {
  try {
    const provenance = JSON.parse(readFileSync(new URL('./release-provenance.json', import.meta.url), 'utf8'));
    return safeSourceCommit(provenance.sourceCommit);
  } catch {
    return '';
  }
}

const bool = (value) => Boolean(value);

/**
 * Build provenance and capability information that is safe to expose from
 * health/bootstrap endpoints. It intentionally contains no hostnames,
 * credentials, tenant identifiers, or deployment secrets.
 *
 * The hosted OKK composition root may consume the same shape while keeping
 * its identity, tenant, billing, and database adapters outside this public
 * repository. The public application only assembles the self-hosted profile.
 */
export function createBuildInfo({
  appVersion = 'dev',
  sourceCommit = '',
  coreVersion = 'unknown',
  contractsVersion = 'unknown',
  deploymentMode = 'self-hosted',
  authMode = 'local',
  storageMode = 'sqlite',
  capabilities = {},
} = {}) {
  return Object.freeze({
    format: 1,
    product: 'openlabstock',
    appVersion: text(appVersion, 'dev'),
    sourceCommit: safeSourceCommit(sourceCommit) || packagedSourceCommit(),
    packages: Object.freeze({
      core: text(coreVersion, 'unknown'),
      contracts: text(contractsVersion, 'unknown'),
    }),
    deployment: Object.freeze({
      mode: text(deploymentMode, 'self-hosted'),
      auth: text(authMode, 'local'),
      storage: text(storageMode, 'sqlite'),
    }),
    capabilities: Object.freeze({
      manualInventory: capabilities.manualInventory !== false,
      qrIdentification: capabilities.qrIdentification !== false,
      warehouseTerminal: bool(capabilities.warehouseTerminal),
      warehouseSync: bool(capabilities.warehouseSync),
      backupRestore: capabilities.backupRestore !== false,
    }),
  });
}

export function withBuildCapabilities(buildInfo, capabilities = {}) {
  if (!buildInfo || typeof buildInfo !== 'object') throw new TypeError('buildInfo is required');
  return createBuildInfo({
    appVersion: buildInfo.appVersion,
    sourceCommit: buildInfo.sourceCommit,
    coreVersion: buildInfo.packages?.core,
    contractsVersion: buildInfo.packages?.contracts,
    deploymentMode: buildInfo.deployment?.mode,
    authMode: buildInfo.deployment?.auth,
    storageMode: buildInfo.deployment?.storage,
    capabilities: { ...buildInfo.capabilities, ...capabilities },
  });
}

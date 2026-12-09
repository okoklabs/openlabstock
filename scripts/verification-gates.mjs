const FULL_RISK_FILE = /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|Dockerfile|compose\.yaml|astro\.config\.mjs|server\.mjs|storage\.mjs|password\.mjs|LICENSE|NOTICE|THIRD_PARTY_NOTICES\.md)$/i;
// Repository scripts can create releases, publish public branches, operate on
// backups, or decide which checks run. A change to any of them invalidates the
// full verification fingerprint, so selecting a lower gate would leave status
// in a repeat-verification loop.
const HIGH_RISK_SCRIPT = /^scripts\/.+\.mjs$/i;
const INSTANCE_HEALTH = /^src\/server\/instance-health\.mjs$/i;

export function isFullRiskPath(entry) {
  const normalized = String(entry).replaceAll('\\', '/');
  return FULL_RISK_FILE.test(normalized)
    || normalized.startsWith('deploy/')
    || normalized.startsWith('.github/workflows/')
    || normalized === 'public/sw.js'
    || HIGH_RISK_SCRIPT.test(normalized)
    || INSTANCE_HEALTH.test(normalized);
}

export function classifyPaths(paths) {
  const normalized = paths.map((entry) => String(entry).replaceAll('\\', '/'));
  return {
    docsOnly: normalized.length > 0 && normalized.every((entry) => entry.endsWith('.md')),
    uiOnly: normalized.length > 0 && normalized.every((entry) => entry.endsWith('.md')
      || entry.startsWith('openlabstock-landing/')
      || /^(?:src|public)\/.+\.(?:astro|css|scss|png|jpe?g|gif|webp|ico|svg)$/i.test(entry)),
    fullRisk: normalized.some(isFullRiskPath),
  };
}

export function selectVerificationGate({ paths, existingGitHead = '', force = false, requireFull = false }) {
  if (force || requireFull || !existingGitHead || paths.length === 0) return 'verify';
  const { docsOnly, uiOnly, fullRisk } = classifyPaths(paths);
  if (fullRisk) return 'verify';
  if (docsOnly) return 'check:docs';
  if (uiOnly) return 'verify:ui';
  return 'verify:quick';
}

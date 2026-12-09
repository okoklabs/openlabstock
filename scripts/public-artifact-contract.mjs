import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const hostedDependencyNames = /^(?:pg|supabase|@supabase\/)/i;
const hostedOnlyPathPatterns = [
  /^deploy\/postgres\//i,
  /^docs\/INSTANCE_MANAGEMENT_AND_SCALE\.md$/i,
  /^scripts\/(?:benchmark-multitenant|migrate-sqlite-to-postgres)\.mjs$/i,
  /^src\/server\/(?:postgres-|shared-postgres-|supabase-)/i,
  /^src\/storage\/postgres(?:-[^/]+)?\.mjs$/i,
  /^tests\/(?:benchmark-multitenant|fine-oauth|migrate-sqlite-to-postgres|postgres-.*|shared-postgres-.*|supabase-.*|runtime-composition)\.test\.mjs$/i,
];

export const PUBLIC_SELF_HOSTED_RUNTIME = `// PUBLIC_SELF_HOSTED_RUNTIME: this artifact intentionally has no OKK hosted adapters.
function assertSelfHostedOnly(environment = process.env) {
  const enabled = new Set(['1', 'true', 'yes']);
  const hostedMode = String(environment?.SHARED_POSTGRES_API ?? '').trim().toLowerCase();
  if (enabled.has(hostedMode)) {
    throw new Error('This OpenLabStock build supports self-hosted SQLite only; OKK hosted runtime is not included.');
  }
}

export function hostedRuntimeEnabled(environment = process.env) {
  assertSelfHostedOnly(environment);
  return false;
}

export function hostedAuthEnabled(environment = process.env) {
  assertSelfHostedOnly(environment);
  return false;
}

export function fineAuthConfiguration(environment = process.env) {
  assertSelfHostedOnly(environment);
  return Object.freeze({
    clientId: '',
    origin: (String(environment?.FINE_OAUTH_ORIGIN ?? '').trim() || 'https://id.okkfine.com').replace(/\\/$/u, ''),
    internalUrl: '',
    centralStart: '',
    directEnabled: false,
    enabled: false,
  });
}

export async function loadSupabaseContext(environment = process.env) {
  assertSelfHostedOnly(environment);
  return null;
}

export async function openHostedRuntime({ environment = process.env } = {}) {
  assertSelfHostedOnly(environment);
  return null;
}
`;

export function createSelfHostedPackageJson(packageText) {
  const metadata = JSON.parse(String(packageText));
  const removed = [];
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const dependencies = metadata[section];
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) continue;
    for (const name of Object.keys(dependencies)) {
      if (!hostedDependencyNames.test(name)) continue;
      delete dependencies[name];
      removed.push(name);
    }
    if (Object.keys(dependencies).length === 0) delete metadata[section];
  }
  return { packageText: `${JSON.stringify(metadata, null, 2)}\n`, removed: [...new Set(removed)].sort() };
}

export function publicArtifactFindings({ packageText, lockText, runtimeText, paths = [] }) {
  const findings = [];
  let packageMetadata = null;
  try {
    packageMetadata = JSON.parse(String(packageText));
  } catch {
    findings.push('public package.json is not valid JSON');
  }

  if (packageMetadata) {
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(packageMetadata[section] ?? {})) {
        if (hostedDependencyNames.test(name)) findings.push(`hosted dependency remains in package.json: ${name}`);
      }
    }
  }

  const lockfile = String(lockText ?? '');
  if (/^ {6}(?:pg|supabase|@supabase\/[^:]+):\s*$/mu.test(lockfile)
    || /^ {2}(?:pg|supabase|@supabase\/[^:]+)@[^\n]*:\s*$/mu.test(lockfile)) {
    findings.push('pnpm-lock.yaml still contains a hosted database/auth dependency');
  }

  const runtime = String(runtimeText ?? '');
  if (!runtime.includes('PUBLIC_SELF_HOSTED_RUNTIME')) findings.push('public runtime composition is not the self-hosted-only entry');
  if (/shared-postgres-runtime|supabase-context|supabase-team-access/u.test(runtime)) {
    findings.push('public runtime composition references a hosted adapter');
  }

  for (const entry of paths) {
    const normalized = String(entry).replaceAll('\\', '/').replace(/^\.\//u, '');
    if (hostedOnlyPathPatterns.some((pattern) => pattern.test(normalized))) {
      findings.push(`hosted-only file remains in public artifact: ${normalized}`);
    }
  }

  return findings;
}

export function assertPublicArtifact({ packageText, lockText, runtimeText, paths = [] }) {
  const findings = publicArtifactFindings({ packageText, lockText, runtimeText, paths });
  if (findings.length) throw new Error(`Public self-hosted artifact contract failed:\n${findings.map((entry) => `- ${entry}`).join('\n')}`);
  return { hostedDependenciesRemoved: true, hostedRuntimeExcluded: true, publicFiles: paths.length };
}

export function inspectPublicArtifact(rootDir, paths = []) {
  const read = (relative) => {
    const absolute = path.join(rootDir, relative);
    return existsSync(absolute) ? readFileSync(absolute, 'utf8') : '';
  };
  const result = assertPublicArtifact({
    packageText: read('package.json'),
    lockText: read('pnpm-lock.yaml'),
    runtimeText: read('src/server/composition/runtime.mjs'),
    paths,
  });
  const pathSet = new Set(paths.map((entry) => String(entry).replaceAll('\\', '/').replace(/^\.\//u, '')));
  const linkFindings = [];
  for (const sourcePath of pathSet) {
    if (!/\.md$/iu.test(sourcePath)) continue;
    const absolutePath = path.join(rootDir, sourcePath);
    if (!existsSync(absolutePath)) continue;
    const content = readFileSync(absolutePath, 'utf8');
    for (const match of content.matchAll(/!?\[[^\]]*\]\((<[^>]+>|[^)\s]+)(?:\s+["'][^)]*["'])?\)/gu)) {
      let target = match[1].trim();
      if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
      if (!target || target.startsWith('#') || /^[a-z][a-z\d+.-]*:/iu.test(target) || target.startsWith('//')) continue;
      target = target.split('#', 1)[0].split('?', 1)[0];
      try { target = decodeURIComponent(target); } catch { /* Preserve malformed targets for a useful finding. */ }
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath), target));
      const escapedRoot = resolved === '..' || resolved.startsWith('../') || path.posix.isAbsolute(resolved);
      const included = pathSet.has(resolved) || [...pathSet].some((entry) => entry.startsWith(`${resolved.replace(/\/$/u, '')}/`));
      if (escapedRoot || !included) {
        const line = content.slice(0, match.index).split('\n').length;
        linkFindings.push(`broken public Markdown link: ${sourcePath}:${line} -> ${match[1]}`);
      }
    }
  }
  if (linkFindings.length) {
    throw new Error(`Public self-hosted artifact documentation failed:\n${linkFindings.map((entry) => `- ${entry}`).join('\n')}`);
  }
  return result;
}

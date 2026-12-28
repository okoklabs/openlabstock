import { verifyDownloads } from './download-links.mjs';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPackageReleaseVersion, releaseArtifactNames, releaseTuple } from './release-version.mjs';

const canonicalRepository = 'git+https://github.com/okoklabs/openlabstock.git';
const canonicalIconFiles = [
  'openlabstock-32-v2.png',
  'openlabstock-180-v2.png',
  'openlabstock-192-v2.png',
  'openlabstock-512-v2.png',
  'openlabstock-maskable-512-v2.png',
];
const manifestIconContract = [
  ['/icons/openlabstock-192-v2.png', '192x192', 'any'],
  ['/icons/openlabstock-512-v2.png', '512x512', 'any'],
  ['/icons/openlabstock-maskable-512-v2.png', '512x512', 'maskable'],
];

function calendarDay(parts) {
  return Math.floor(Date.UTC(parts[0], parts[1] - 1, parts[2]) / 86_400_000);
}

export function validateApplicationVersion(version, now = new Date()) {
  if (!isPackageReleaseVersion(version)) throw new Error(`package.json version must match YYYY.M.D-rN: ${version || '(empty)'}`);
  if (!(now instanceof Date) || Number.isNaN(now.valueOf())) throw new Error('Naming check date is invalid');
  const tuple = releaseTuple(version);
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()];
  if (calendarDay(tuple) > calendarDay(today) + 1) {
    throw new Error(`package.json version date ${tuple.slice(0, 3).join('.')} is more than one calendar day later than local date ${today.join('.')}`);
  }
  return releaseArtifactNames(version);
}

export function validatePwaNaming({ manifest, workerSource, pageSource, readmeSources, generatorSource, iconFiles }) {
  const failures = [];
  const cacheName = /const CACHE_NAME = '([^']+)';/.exec(workerSource)?.[1] ?? '';
  if (!/^openlabstock-pwa-assets-v[1-9]\d*$/.test(cacheName)) {
    failures.push('Service Worker CACHE_NAME must use openlabstock-pwa-assets-vN and must not use an application release number');
  }

  const manifestIcons = Array.isArray(manifest?.icons) ? manifest.icons : [];
  for (const [src, sizes, purpose] of manifestIconContract) {
    if (!manifestIcons.some((icon) => icon?.src === src && icon?.sizes === sizes && icon?.purpose === purpose)) {
      failures.push(`manifest.webmanifest is missing canonical icon ${src} (${sizes}, ${purpose})`);
    }
  }

  for (const icon of canonicalIconFiles) {
    if (!iconFiles.includes(icon)) failures.push(`public/icons is missing ${icon}`);
    if (!workerSource.includes(`/icons/${icon}`)) failures.push(`Service Worker does not install /icons/${icon}`);
    if (!generatorSource.includes(`"${icon}"`)) failures.push(`PWA icon generator does not produce ${icon}`);
  }
  if (!pageSource.includes('/icons/openlabstock-180-v2.png') || !pageSource.includes('/icons/openlabstock-512-v2.png')) {
    failures.push('Application page does not use the canonical OpenLabStock touch/default icons');
  }
  if (!readmeSources.every((source) => source.includes('openlabstock-'))) {
    failures.push('README icon references must use the openlabstock-* resource name');
  }

  const visibleSources = [JSON.stringify(manifest), workerSource, pageSource, ...readmeSources, generatorSource].join('\n');
  if (/(?:\/icons\/|public\/icons\/|["'])labstock-(?:180|192|512|maskable)/i.test(visibleSources)) {
    failures.push('Public PWA or documentation source still references a legacy labstock-* icon');
  }
  const legacyFiles = iconFiles.filter((file) => /^labstock-(?:180|192|512|maskable)/i.test(file));
  if (legacyFiles.length) failures.push(`public/icons still contains legacy file(s): ${legacyFiles.join(', ')}`);
  return { failures, cacheName, icons: canonicalIconFiles };
}

export function validateOutputNamespaces({ releaseSource, handoffSource, publicPublishSource, websitePackageSource = '', namingDocSource }) {
  const failures = [];
  const contracts = [
    [releaseSource, "'openlabstock-releases'", 'release output must use openlabstock-releases'],
    [handoffSource, "const DEFAULT_OUTPUT_DIR = 'openlabstock-handoffs'", 'handoff output must use openlabstock-handoffs'],
    [publicPublishSource, "'openlabstock-public-snapshots'", 'public source snapshots must use openlabstock-public-snapshots'],
    [websitePackageSource, 'openlabstock-website-releases', 'website package output must use openlabstock-website-releases'],
  ];
  for (const [source, marker, message] of contracts) {
    if (!source.includes(marker)) failures.push(message);
  }
  if (handoffSource.includes('openlabstock-backups') || publicPublishSource.includes('openlabstock-backups')) {
    failures.push('new handoff or public snapshot output must not use the ambiguous openlabstock-backups directory');
  }
  for (const directory of ['openlabstock-releases/', 'openlabstock-handoffs/', 'openlabstock-public-snapshots/', 'openlabstock-website-releases/']) {
    if (!namingDocSource.includes(directory)) failures.push(`RELEASE_NAMING.md is missing output namespace ${directory}`);
  }
  return { failures, directories: 4 };
}

export function checkRepositoryNaming(rootDir, { now = new Date() } = {}) {
  const metadata = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const failures = [];
  let artifacts = null;
  try {
    artifacts = validateApplicationVersion(String(metadata.version ?? ''), now);
    verifyDownloads(rootDir, metadata.version);
  } catch (error) {
    failures.push(error.message);
  }
  if (metadata.name !== 'openlabstock') failures.push(`package.json name must be openlabstock: ${metadata.name ?? '(missing)'}`);
  if (metadata.repository?.url !== canonicalRepository) failures.push(`package.json repository must be ${canonicalRepository}`);

  const iconDir = path.join(rootDir, 'public', 'icons');
  const iconFiles = existsSync(iconDir) ? readdirSync(iconDir) : [];
  const pwa = validatePwaNaming({
    manifest: JSON.parse(readFileSync(path.join(rootDir, 'public', 'manifest.webmanifest'), 'utf8')),
    workerSource: readFileSync(path.join(rootDir, 'public', 'sw.js'), 'utf8'),
    pageSource: readFileSync(path.join(rootDir, 'src', 'pages', 'index.astro'), 'utf8'),
    readmeSources: [
      readFileSync(path.join(rootDir, 'README.md'), 'utf8'),
      readFileSync(path.join(rootDir, 'README.en.md'), 'utf8'),
      readFileSync(path.join(rootDir, 'openlabstock-landing', 'README.md'), 'utf8'),
    ],
    generatorSource: readFileSync(path.join(rootDir, 'scripts', 'generate-pwa-icons.mjs'), 'utf8'),
    iconFiles,
  });
  failures.push(...pwa.failures);

  const outputs = validateOutputNamespaces({
    releaseSource: readFileSync(path.join(rootDir, 'scripts', 'release-version.mjs'), 'utf8'),
    handoffSource: readFileSync(path.join(rootDir, 'scripts', 'handoff.mjs'), 'utf8'),
    publicPublishSource: readFileSync(path.join(rootDir, 'scripts', 'public-publish.mjs'), 'utf8'),
    websitePackageSource: readFileSync(path.join(rootDir, 'scripts', 'package-website.mjs'), 'utf8'),
    namingDocSource: readFileSync(path.join(rootDir, 'docs', 'RELEASE_NAMING.md'), 'utf8'),
  });
  failures.push(...outputs.failures);

  if (failures.length) throw new Error(`OpenLabStock naming check failed:\n- ${failures.join('\n- ')}`);
  return { version: metadata.version, ...artifacts, cacheName: pwa.cacheName, iconFiles: pwa.icons.length, outputNamespaces: outputs.directories };
}

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkRepositoryNaming(rootDir);
  console.log(`Naming contract: ${result.version} -> ${result.releaseTag}`);
  console.log(`Release assets: ${result.archiveName}; ${result.manifestName}`);
  console.log(`PWA assets: ${result.iconFiles} canonical icons; cache ${result.cacheName}`);
  console.log(`External outputs: ${result.outputNamespaces} purpose-specific directories`);
}

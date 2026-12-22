import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compareReleaseVersions, releaseArtifactNames } from './release-version.mjs';

function isCanonicalTag(tag) {
  return typeof tag === 'string' && releaseArtifactNames(tag)?.releaseTag === tag;
}

export function windowsUpgradeBaseline(pages, candidate, requested = '') {
  if (!isCanonicalTag(candidate)) throw new Error('Candidate must be a canonical release tag (YYYYMMDD-rN).');
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error('Invalid GitHub release list.');
  if (requested && (!isCanonicalTag(requested) || compareReleaseVersions(requested, candidate) !== -1)) {
    throw new Error('Specify a published OpenLabStock release tag older than the candidate (YYYYMMDD-rN).');
  }

  const releases = pages.flat().filter((release) => release?.draft === false && release.published_at
    && isCanonicalTag(release.tag_name) && compareReleaseVersions(release.tag_name, candidate) === -1);
  const matching = requested ? releases.filter(({ tag_name }) => tag_name === requested) : releases;
  if (requested && !matching.length) throw new Error(`No published release found for ${requested}.`);
  matching.sort((a, b) => compareReleaseVersions(b.tag_name, a.tag_name));
  for (const release of matching) {
    const tag = release.tag_name;
    const installer = `OpenLabStock-Setup-windows-x64-${tag}.exe`;
    if (!Array.isArray(release.assets)) throw new Error(`Missing release asset list for ${tag}.`);
    const assets = [installer, `${installer}.sha256`].map((name) => release.assets.find((asset) => asset?.name === name));
    if (!requested && assets.every((asset) => !asset)) continue; // A release may predate Windows installers.
    if (!assets.every((asset) => asset?.state === 'uploaded')) {
      throw new Error(`Published Windows installer or checksum is missing for ${tag}.`);
    }
    return tag;
  }
  return '';
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const previous = windowsUpgradeBaseline(JSON.parse(readFileSync(0, 'utf8')), process.argv[2], process.env.PREVIOUS_WINDOWS_RELEASE);
    if (previous) process.stdout.write(previous + '\n');
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Could not parse the GitHub release list.' : error.message);
    process.exitCode = 1;
  }
}

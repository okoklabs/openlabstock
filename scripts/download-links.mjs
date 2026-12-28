import { readFileSync } from 'node:fs';
import path from 'node:path';
import { releaseArtifactNames, windowsExecutableNames } from './release-version.mjs';

const landingPage = 'openlabstock-landing/index.html';
export const downloadPages = ['README.md', 'README.en.md', landingPage];
const releases = 'https://github.com/okoklabs/openlabstock/releases/';

// Only the current preview links and captions are managed here. Leave historical notes alone.
export function updateDownloads(source, version) {
  const { releaseTag } = releaseArtifactNames(version);
  return source.replace(/https:\/\/github\.com\/okoklabs\/openlabstock\/releases\/(?:download|tag)\/[^"\s)<>]+|(?:公开预览|Public preview) \d{8}-r\d+/g,
    (link) => link.replace(/\d{8}-r\d+/g, releaseTag));
}

export function verifyDownloads(root, version, read = (file) => readFileSync(path.join(root, file), 'utf8')) {
  const { releaseTag } = releaseArtifactNames(version);
  const files = windowsExecutableNames(releaseTag).map((name) => releases + 'download/' + releaseTag + '/' + name);
  for (const page of downloadPages) {
    const source = read(page);
    const required = [releases + 'tag/' + releaseTag, files[0]];
    if (page !== landingPage) required.push(files[1], ...files.map((url) => url + '.sha256'));
    const links = new Set(Array.from(source.matchAll(/(?:href="|\]\()([^"\s)]+)["\)]/g), (match) => match[1]));
    if (source !== updateDownloads(source, version) || required.some((url) => !links.has(url))
      || [...links].some((url) => url.startsWith(releases + 'download/') && !required.includes(url))) {
      throw new Error(page + ' download links must match ' + releaseTag);
    }
  }
}

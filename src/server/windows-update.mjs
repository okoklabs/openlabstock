import { compareReleaseVersions, releaseArtifactNames } from '../../scripts/release-version.mjs';

const feed = 'https://api.github.com/repos/okoklabs/openlabstock/releases?per_page=20';

// Public previews are distributed as pre-releases. The "latest" endpoint omits them.
export function availableWindowsRelease(releases, current) {
  if (!releaseArtifactNames(current) || !Array.isArray(releases)) throw new Error('Invalid release metadata');
  let latest;
  for (const release of releases) {
    const tag = release?.tag_name;
    if (release?.draft !== false || !release.published_at || typeof tag !== 'string' ||
        releaseArtifactNames(tag)?.releaseTag !== tag) continue;
    if (!latest || compareReleaseVersions(tag, latest.tag_name) > 0) latest = release;
  }
  if (!latest) throw new Error('Missing published release');
  const tag = latest.tag_name;
  const portable = compareReleaseVersions(tag, '20261227-r2') >= 0
    ? `OpenLabStock-Portable-windows-x64-${tag}.exe`
    : `OpenLabStock-windows-x64-portable-${tag}.zip`;
  const files = [`OpenLabStock-Setup-windows-x64-${tag}.exe`, portable];
  const uploaded = new Set(latest.assets?.filter(a => a?.state === 'uploaded' && a.size > 0).map(a => a.name));
  if (!files.every(name => uploaded.has(name) && uploaded.has(name + '.sha256'))) {
    throw new Error('Incomplete Windows release');
  }
  return { tag, available: compareReleaseVersions(tag, current) > 0, preview: latest.prerelease === true };
}

export function windowsUpdateChecker(current, request = fetch, now = Date.now) {
  let pending;
  let last;
  return async () => {
    if (last && now() >= last.at && now() - last.at < 300_000) return last.result;
    pending ??= (async () => {
      const response = await request(feed, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenLabStock' },
        redirect: 'error', signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) throw new Error('Release check failed');
      const result = availableWindowsRelease(await response.json(), current);
      last = { at: now(), result };
      return result;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}

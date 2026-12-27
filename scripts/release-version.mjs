import { spawnSync } from 'node:child_process';
import path from 'node:path';

const PUBLIC_REPOSITORY = 'okoklabs/openlabstock';

export function releaseTuple(value) {
  const raw = String(value ?? '');
  const dotted = /^(\d{4})\.(\d{1,2})\.(\d{1,2})-r([1-9]\d*)$/.exec(raw);
  const compact = /^(\d{4})(\d{2})(\d{2})-r([1-9]\d*)$/.exec(raw);
  const match = dotted ?? compact;
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const revision = Number(match[4]);
  if (!Number.isSafeInteger(revision) || revision < 1 || month < 1 || month > 12 || day < 1) return null;
  const daysInMonth = month === 2
    ? (year % 400 === 0 || (year % 4 === 0 && year % 100 !== 0) ? 29 : 28)
    : [4, 6, 9, 11].includes(month) ? 30 : 31;
  if (day > daysInMonth) return null;
  return [year, month, day, revision];
}

export function isPackageReleaseVersion(value) {
  return /^\d{4}\.\d{1,2}\.\d{1,2}-r[1-9]\d*$/.test(String(value ?? '')) && Boolean(releaseTuple(value));
}

export function compareReleaseVersions(left, right) {
  const a = releaseTuple(left);
  const b = releaseTuple(right);
  if (!a || !b) return null;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

export function releaseArtifactNames(version) {
  const tuple = releaseTuple(version);
  if (!tuple) return null;
  const [year, month, day, revision] = tuple;
  const releaseTag = `${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}-r${revision}`;
  return {
    releaseTag,
    archiveName: `OpenLabStock-production-${releaseTag}.tar.gz`,
    manifestName: `OpenLabStock-production-${releaseTag}.manifest.txt`,
  };
}

export function windowsExecutableNames(releaseTag) {
  return [
    `OpenLabStock-Portable-windows-x64-${releaseTag}.exe`,
    `OpenLabStock-Setup-windows-x64-${releaseTag}.exe`,
  ];
}

export function defaultReleasePaths(rootDir, version) {
  const names = releaseArtifactNames(version);
  if (!names) return null;
  const directory = path.resolve(rootDir, '..', 'openlabstock-releases');
  return {
    directory,
    archivePath: path.join(directory, names.archiveName),
    manifestPath: path.join(directory, names.manifestName),
    ...names,
  };
}

export function nextPackageReleaseVersion(version, now = new Date()) {
  const tuple = releaseTuple(version);
  if (!tuple || !isPackageReleaseVersion(version)) throw new Error(`package.json version is invalid: ${version || '(empty)'}`);
  if (!(now instanceof Date) || Number.isNaN(now.valueOf())) throw new Error('Release date is invalid');
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()];
  const currentDate = tuple[0] * 10_000 + tuple[1] * 100 + tuple[2];
  const todayDate = today[0] * 10_000 + today[1] * 100 + today[2];
  if (currentDate > todayDate) {
    throw new Error(`Current version date ${tuple.slice(0, 3).join('.')} is later than local date ${today.join('.')}`);
  }
  const revision = currentDate === todayDate ? tuple[3] + 1 : 1;
  return `${today[0]}.${today[1]}.${today[2]}-r${revision}`;
}

function gitText(rootDir, args) {
  const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
  return result.status === 0 ? String(result.stdout).trim() : '';
}

function isCanonicalPublicRemote(value) {
  const raw = String(value ?? '').trim();
  const ssh = raw.includes('://') ? null : /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(raw);
  let host = '';
  let repository = '';
  if (ssh) {
    host = ssh[1].toLowerCase();
    repository = ssh[2];
  } else {
    try {
      const url = new URL(raw);
      host = url.hostname.toLowerCase();
      repository = url.pathname.replace(/^\/+/, '');
    } catch {
      return false;
    }
  }
  repository = repository.replace(/\.git\/?$/, '').replace(/\/+$/, '');
  return host === 'github.com' && repository === PUBLIC_REPOSITORY;
}

export function publicBaseRef(rootDir) {
  const listed = gitText(rootDir, ['remote']).split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  const candidates = [...new Set(['upstream', 'origin', ...listed])];
  for (const remote of candidates) {
    const fetchUrl = gitText(rootDir, ['remote', 'get-url', remote]);
    const pushUrl = gitText(rootDir, ['remote', 'get-url', '--push', remote]);
    if (!isCanonicalPublicRemote(fetchUrl) || !isCanonicalPublicRemote(pushUrl)) continue;
    const ref = `refs/remotes/${remote}/main`;
    if (gitText(rootDir, ['rev-parse', '--verify', ref])) return `${remote}/main`;
  }
  return '';
}

export function packageVersionAt(rootDir, ref) {
  const raw = gitText(rootDir, ['show', `${ref}:package.json`]);
  if (!raw) return '';
  try { return String(JSON.parse(raw).version ?? ''); } catch { return ''; }
}

function compactTag(tuple) {
  return tuple ? `${tuple[0]}.${tuple[1]}.${tuple[2]}-r${tuple[3]}` : '';
}

export function releaseBaseState(rootDir, version) {
  const issues = [];
  const publicRef = publicBaseRef(rootDir);
  const upstreamVersion = publicRef ? packageVersionAt(rootDir, publicRef) : '';
  if (upstreamVersion && compareReleaseVersions(version, upstreamVersion) === -1) {
    issues.push(`当前 package.json 版本 ${version} 早于 ${publicRef} 的 ${upstreamVersion}。请先安全同步公开主线并重新验证，禁止发布旧版本。`);
  }
  const tags = gitText(rootDir, ['tag', '--list']).split(/\r?\n/).map((tag) => tag.trim()).filter(Boolean);
  const newestTagTuple = tags.map(releaseTuple).filter(Boolean).sort((left, right) => {
    for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return right[index] - left[index];
    return 0;
  })[0] ?? null;
  const newestTagVersion = compactTag(newestTagTuple);
  if (newestTagVersion && compareReleaseVersions(version, newestTagVersion) === -1) {
    issues.push(`当前 package.json 版本 ${version} 早于本地已有发布标签 ${newestTagVersion}。请先升版，禁止覆盖旧发布线。`);
  }
  return { issues, upstreamVersion, publicRef, newestTagVersion };
}

export function releaseTagState(rootDir, version, containingRef = '') {
  const artifacts = releaseArtifactNames(version);
  if (!artifacts) return { releaseTag: '', exists: false, version: '', matchesVersion: false, reachable: null };
  const tagRef = `refs/tags/${artifacts.releaseTag}`;
  const tagCommit = gitText(rootDir, ['rev-parse', '--verify', `${tagRef}^{commit}`]);
  if (!tagCommit) {
    return { releaseTag: artifacts.releaseTag, exists: false, version: '', matchesVersion: false, reachable: null };
  }
  const tagVersion = packageVersionAt(rootDir, tagRef);
  let reachable = null;
  if (containingRef) {
    const result = spawnSync('git', ['merge-base', '--is-ancestor', tagCommit, containingRef], { cwd: rootDir, encoding: 'utf8' });
    reachable = result.status === 0;
  }
  return {
    releaseTag: artifacts.releaseTag,
    exists: true,
    version: tagVersion,
    matchesVersion: tagVersion === version,
    reachable,
  };
}

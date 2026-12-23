import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseArtifactNames } from './release-version.mjs';
import { gitHead, repositoryState } from './verification-state.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function verifyDownloads({ version, commit, source }, download = fetch) {
  const names = releaseArtifactNames(version);
  if (!names || !/^[a-f0-9]{40}$/.test(commit) || !/^[A-F0-9]{64}$/.test(source)) {
    throw new Error('Expected the tagged checkout and its source fingerprint');
  }
  const { releaseTag, archiveName, manifestName } = names;
  const get = async (name) => {
    const url = 'https://github.com/okoklabs/openlabstock/releases/download/' + releaseTag + '/' + name;
    const response = await download(url, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) throw new Error(name + ': HTTP ' + response.status);
    return response;
  };
  const manifest = await (await get(manifestName)).text();
  const [header, ...entries] = manifest.trimEnd().split(/\r?\n\r?\n/);
  const fields = header.split(/\r?\n/);
  const count = entries[0]?.split(/\r?\n/).length;
  const expected = ['package: openlabstock', 'version: ' + version, 'release: ' + releaseTag,
    'archive: ' + archiveName, 'source-sha256: ' + source, 'source-commit: ' + commit, 'entries: ' + count];
  const hash = fields.find(line => /^sha256: [a-fA-F0-9]{64}$/.test(line));
  if (entries.length !== 1 || !count || fields.length !== expected.length + 1 || !hash ||
      !expected.every(line => fields.includes(line))) throw new Error('Manifest does not match the tagged checkout');

  const results = [];
  for (const name of [archiveName, 'OpenLabStock-windows-x64-portable-' + releaseTag + '.zip',
    'OpenLabStock-Setup-windows-x64-' + releaseTag + '.exe']) {
    let digest = hash.slice(8);
    if (name !== archiveName) {
      const checksum = (await (await get(name + '.sha256')).text()).trim();
      digest = checksum.slice(0, 64);
      if (!/^[a-fA-F0-9]{64}$/.test(digest) || checksum !== digest + '  ' + name) {
        throw new Error('Invalid checksum file for ' + name);
      }
    }
    const sha = createHash('sha256');
    let bytes = 0;
    for await (const chunk of (await get(name)).body) {
      sha.update(chunk);
      bytes += chunk.byteLength;
    }
    if (!bytes || sha.digest('hex') !== digest.toLowerCase()) throw new Error('Invalid download: ' + name);
    results.push({ name, bytes, sha256: digest });
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const verified = await verifyDownloads({ version, commit: gitHead(root), source: repositoryState(root).fingerprint });
  for (const { name, bytes, sha256 } of verified) console.log(name, bytes, sha256);
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const publisher = readFileSync(path.join(rootDir, 'openlabstock-landing', 'publish-website.ps1'), 'utf8');
const packager = readFileSync(path.join(rootDir, 'scripts', 'package-website.mjs'), 'utf8');

test('website publisher verifies the explicitly selected public URL', () => {
  assert.match(publisher, /\[string\]\$PublicUrl/);
  assert.match(publisher, /PublicUrl must be an absolute/);
  assert.match(publisher, /PUBLIC_URL=__PUBLIC_URL__/);
  assert.match(publisher, /\[switch\]\$ValidateOnly/);
  assert.match(publisher, /if \(\$ValidateOnly\) \{ return \}/);
  assert.match(publisher, /PublicUrl is required for a remote publish/);
  assert.match(publisher, /function Get-PublicIndexHash/);
  assert.match(publisher, /Public website already matches this package; no remote update is needed/);
  assert.doesNotMatch(publisher, /curl[^\r\n]*openlabstock\.com/);
});

test('website package and publisher expose only runtime static files', () => {
  assert.match(packager, /publicRootFiles/);
  assert.match(packager, /collectFiles\('assets'\)/);
  assert.doesNotMatch(packager, /collectFiles\(\)\.sort/);
  assert.match(publisher, /unsafe path/);
  assert.match(publisher, /duplicate entry/);
  assert.match(publisher, /symbolic or hard links/);
  assert.match(publisher, /non-public file/);
});

test('website publisher reuses one temporary SSH connection for upload and publish', () => {
  assert.match(publisher, /ControlMaster=auto/);
  assert.match(publisher, /ControlPersist=300/);
  assert.match(publisher, /ControlPath=/);
  assert.match(publisher, /-O exit/);
  assert.match(publisher, /password is usually requested once/);
  assert.match(publisher, /OPENLABSTOCK_ENABLE_SSH_MULTIPLEX/);
  assert.match(publisher, /Windows OpenSSH multiplexing is disabled by default/);
});

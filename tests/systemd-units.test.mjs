import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const servicePath = path.join(rootDir, 'deploy', 'systemd', 'openlabstock-backup.service');
const timerPath = path.join(rootDir, 'deploy', 'systemd', 'openlabstock-backup.timer');
const installPath = path.join(rootDir, 'deploy', 'systemd', 'install-openlabstock.sh');
const dockerPath = path.join(rootDir, 'deploy', 'docker', 'openlabstock.sh');
const releasePath = path.join(rootDir, 'scripts', 'release.mjs');
const entrypointPath = path.join(rootDir, 'deploy', 'openlabstock.sh');

test('systemd install checks the archived ESM entry point before extracting it', () => {
  const installer = readFileSync(installPath, 'utf8');
  const check = installer.match(/server\.mjs \| "\$NODE_BIN" ([^\r\n]+?) >\/dev\/null/);
  assert.ok(check, 'installer must syntax-check the archived server entry point');
  const args = check[1].split(/\s+/);
  const valid = spawnSync(process.execPath, args, {
    input: 'import { createServer } from "node:http";\nexport { createServer };',
    encoding: 'utf8',
  });
  assert.equal(valid.status, 0, valid.stderr);
  const invalid = spawnSync(process.execPath, args, { input: 'export const =', encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /SyntaxError/);
});

test('systemd backup units stay standard-layout, least-privilege and opt-in', () => {
  const service = readFileSync(servicePath, 'utf8');
  const timer = readFileSync(timerPath, 'utf8');

  assert.match(service, /^\[Unit\]/m);
  assert.match(service, /^Requires=openlabstock\.service$/m);
  assert.match(service, /^User=openlabstock$/m);
  assert.match(service, /^Group=openlabstock$/m);
  assert.match(service, /^EnvironmentFile=-\/etc\/openlabstock\/openlabstock\.env$/m);
  assert.match(service, /^ExecStart=\/usr\/bin\/node \/opt\/openlabstock\/scripts\/backup\.mjs$/m);
  assert.match(service, /^ProtectSystem=strict$/m);
  assert.match(service, /^ReadWritePaths=\/var\/lib\/openlabstock$/m);
  assert.doesNotMatch(service, /docker|compose|down -v/i);

  assert.match(timer, /^\[Timer\]/m);
  assert.match(timer, /^OnCalendar=\*-\*-\* 03:15:00$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^RandomizedDelaySec=15m$/m);
  assert.match(timer, /^Unit=openlabstock-backup\.service$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
});

test('first-install paths preserve a stable unique instance identifier', () => {
  const install = readFileSync(installPath, 'utf8');
  const docker = readFileSync(dockerPath, 'utf8');

  assert.match(install, /--instance-id/);
  assert.match(install, /INSTANCE_ID="\$\{OPENLABSTOCK_INSTANCE_ID:-\}"/);
  assert.match(install, /INSTANCE_ID="openlabstock-\$\(/);
  assert.doesNotMatch(install, /INSTANCE_ID=example-lab-prod/);
  assert.match(docker, /OPENLABSTOCK_INSTANCE_ID/);
  assert.match(docker, /replace_env INSTANCE_ID "\$instance_id"/);
});

test('production package contract includes the opt-in systemd backup units', () => {
  const release = readFileSync(releasePath, 'utf8');
  const entrypoint = readFileSync(entrypointPath, 'utf8');
  const install = readFileSync(installPath, 'utf8');
  for (const source of [release, entrypoint, install]) {
    assert.match(source, /deploy\/systemd\/openlabstock-backup\.service/);
    assert.match(source, /deploy\/systemd\/openlabstock-backup\.timer/);
  }
  assert.match(readFileSync(path.join(rootDir, 'deploy', 'systemd', 'update-openlabstock.sh'), 'utf8'), /scripts\/instance-agent\.mjs/);
  for (const source of [entrypoint, install, readFileSync(path.join(rootDir, 'deploy', 'systemd', 'update-openlabstock.sh'), 'utf8')]) {
    assert.match(source, /manifest.*release/);
    assert.match(source, /expected_release/);
  }
});

test('first install uses the shared release-health check before reporting success', () => {
  const install = readFileSync(installPath, 'utf8');
  assert.match(install, /if ! OPENLABSTOCK_HEALTH_URL="\$HEALTH_URL" OPENLABSTOCK_PUBLIC_HEALTH_URL="\$PUBLIC_HEALTH_URL"[^]*?bash "\$UPDATE_SCRIPT" check-health; then[^]*?fi\s+log "安装完成/);
});

test('generic Linux entrypoint can discover a non-standard systemd instance', () => {
  const entrypoint = readFileSync(entrypointPath, 'utf8');
  assert.match(entrypoint, /discover_systemd_layout\(\)/);
  assert.match(entrypoint, /systemctl show -p ExecStart --value/);
  assert.match(entrypoint, /systemctl show -p WorkingDirectory --value/);
  assert.match(entrypoint, /configured_data_dir/);
  assert.match(entrypoint, /configured_backup_dir/);
  assert.match(entrypoint, /自动发现已有 systemd 实例/);
});

test('systemd installer isolates configurable instances', () => {
  const install = readFileSync(installPath, 'utf8');
  const entrypoint = readFileSync(entrypointPath, 'utf8');
  const update = readFileSync(path.join(rootDir, 'deploy', 'systemd', 'update-openlabstock.sh'), 'utf8');
  const readme = readFileSync(path.join(rootDir, 'deploy', 'systemd', 'README.md'), 'utf8');
  for (const option of ['--app-dir', '--data-dir', '--env-file', '--backup-dir', '--service-name', '--port', '--lock-file', '--update-script']) {
    assert.match(install, new RegExp(option.replaceAll('-', '\\-')));
  }
  const backupDefault = 'BACKUP_DIR="${BACKUP_DIR:-$DATA_DIR/backups}"';
  for (const script of [install, entrypoint]) {
    assert.ok(script.indexOf(backupDefault) > script.indexOf('--data-dir=*)'));
    assert.doesNotMatch(script, /BACKUP_DIR=.*:-\/var\/lib\/openlabstock\/backups/);
  }
  assert.match(install, /BACKUP_SERVICE_NAME="\$\{SERVICE_NAME\}-backup"/);
  assert.match(install, /OPENLABSTOCK_LOCK_FILE=\$LOCK_FILE/);
  assert.match(entrypoint, /export OPENLABSTOCK_UPDATE_SCRIPT="\$UPDATE_SCRIPT"/);
  assert.match(install, /HEALTH_URL="http:\/\/127\.0\.0\.1:\$\{PORT\}\/api\/health"/);
  assert.match(update, /OPENLABSTOCK_LOCK_FILE:-\/run\/lock\/\$\{SERVICE_NAME\}-update\.lock/);
  assert.match(readme, /同一 VPS 的多个独立实例/);
  assert.match(readme, /openlabstock-a-backup\.timer/);
});

test('docker update backs up a project-scoped image and can recover without a build or pull', () => {
  const docker = readFileSync(dockerPath, 'utf8');
  const compose = readFileSync(path.join(rootDir, 'compose.yaml'), 'utf8');
  const dockerExample = readFileSync(path.join(rootDir, '.env.docker.example'), 'utf8');
  assert.match(docker, /rollback_tag\(\)[\s\S]*?compose config[\s\S]*?sha256sum/);
  assert.match(docker, /save_rollback_image "\$image_id" "\$previous_tag"[\s\S]*?build_image; then/);
  assert.match(docker, /if rollback_install; then/);
  assert.match(docker, /sha256sum --check --status "\$archive\.sha256" < "\$archive"[\s\S]*?docker image load --input "\$archive"/);
  assert.match(docker, /compose up -d --force-recreate --no-build --pull never --wait \|\| return 1/);
  assert.match(docker, /release_tag\(\)/);
  assert.match(docker, /replace_env OPENLABSTOCK_IMAGE_VERSION "\$\(package_version\)" OPENLABSTOCK_IMAGE_TAG "\$\(release_tag\)"/);
  assert.doesNotMatch(docker, /openlabstock:rollback(?:\s|["'])/);
  assert.match(docker, /自动恢复更新前镜像/);
  assert.match(compose, /OPENLABSTOCK_IMAGE_TAG:-local/);
  assert.match(dockerExample, /OPENLABSTOCK_IMAGE_TAG=local/);
  assert.doesNotMatch(dockerExample, /OPENLABSTOCK_IMAGE_TAG=latest/);
});

test('deployment entry points reject impossible release dates', () => {
  const install = readFileSync(installPath, 'utf8');
  const update = readFileSync(path.join(rootDir, 'deploy', 'systemd', 'update-openlabstock.sh'), 'utf8');
  const entrypoint = readFileSync(entrypointPath, 'utf8');
  const docker = readFileSync(dockerPath, 'utf8');
  for (const source of [install, update, entrypoint, docker]) {
    assert.match(source, /date -u -d/);
    assert.match(source, /revision/);
  }
});

test('deployment entry points reject archive links before extraction', () => {
  const update = readFileSync(path.join(rootDir, 'deploy', 'systemd', 'update-openlabstock.sh'), 'utf8');
  const install = readFileSync(installPath, 'utf8');
  const entrypoint = readFileSync(entrypointPath, 'utf8');
  for (const source of [update, install, entrypoint]) {
    assert.match(source, /tar -tvzf/);
    assert.match(source, /只能包含普通文件和目录，不能包含链接或特殊文件/);
    assert.match(source, /substr\(\$0, 1, 1\) != "-"/);
    assert.match(source, /substr\(\$0, 1, 1\) != "d"/);
  }
});

test('systemd updates tolerate slow service startup before declaring failure', () => {
  const update = readFileSync(path.join(rootDir, 'deploy', 'systemd', 'update-openlabstock.sh'), 'utf8');
  assert.match(update, /max_attempts="\$\{OPENLABSTOCK_HEALTH_RETRIES:-60\}"/);
  assert.match(update, /健康检查通过（延迟确认）/);
  assert.match(update, /健康检查超时/);
});

test('systemd health retries do not surface transient curl errors immediately', () => {
  const update = readFileSync(path.join(rootDir, 'deploy', 'systemd', 'update-openlabstock.sh'), 'utf8');
  assert.match(update, /curl --silent --fail --max-time 5/);
  assert.match(update, /2>\/dev\/null/);
  assert.match(update, /等待服务就绪（\$\{attempt\}\/\$\{max_attempts\}）/);
});

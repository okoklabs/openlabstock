import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const operationsPath = path.join(rootDir, 'deploy', 'windows', 'OpenLabStock-Operations.ps1');
const launcherPaths = [
  path.join(rootDir, 'OpenLabStock-Operations.cmd'),
  path.join(rootDir, 'deploy', 'windows', 'OpenLabStock-Operations.cmd'),
];

test('Windows command launchers stay ASCII with CRLF line endings', () => {
  for (const launcherPath of launcherPaths) {
    const bytes = readFileSync(launcherPath);
    assert.equal(bytes.some((value) => value > 0x7f), false, launcherPath);
    const source = bytes.toString('ascii');
    assert.equal(/(^|[^\r])\n/.test(source), false, launcherPath);
    assert.match(source, /\r\n/);
  }
});

test('Windows PowerShell entry uses a UTF-8 BOM for Chinese compatibility', () => {
  const bytes = readFileSync(operationsPath);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});

test('Windows release wizard bootstraps locked dependencies before building', () => {
  const script = readFileSync(operationsPath, 'utf8');
  assert.match(script, /function Ensure-PnpmDependencies/);
  assert.ok(script.includes("node_modules\\.pnpm\\lock.yaml"));
  assert.match(script, /Invoke-Pnpm @\('install', '--frozen-lockfile'\)/);
  assert.match(script, /Ensure-PnpmDependencies\s*\r?\n\s*Write-Host .*正在递增版本、执行发布验证并生成生产包/s);
  assert.match(script, /Invoke-Pnpm @\('run', 'release:prepare', '--', '--next'\)/);
  assert.match(script, /openlabstock-releases/);
  assert.doesNotMatch(script, /Invoke-Pnpm @\('run', 'version:next'\)/);
  assert.doesNotMatch(script, /next-version\.mjs.*--dry-run/);
  assert.doesNotMatch(script, /Get-ChildItem .*OpenLabStock-production-\*\.tar\.gz.*Sort-Object LastWriteTime/s);
});

test('Windows update wizard reuses the latest local release unless BUILD is explicit', () => {
  const script = readFileSync(operationsPath, 'utf8');
  assert.match(script, /function Find-LatestRelease/);
  assert.match(script, /生产包路径（直接回车=使用本机最新版本；输入 BUILD=升版并重新构建）/);
  assert.match(script, /ToUpperInvariant\(\) -eq 'BUILD'/);
  assert.match(script, /Find-LatestRelease/);
  assert.ok(script.includes("$_.Name -replace '\\.tar\\.gz$', '.manifest.txt'"));
  assert.match(script, /SourcePriority/);
});

test('Windows operations wizard reads every saved setting and preserves the remote helper variable', () => {
  const script = readFileSync(operationsPath, 'utf8');
  assert.match(script, /foreach \(\$key in @\(\$defaults\.Keys\)\)/);
  assert.match(script, /"`\$NEXT_UPDATE_SCRIPT" update/);
  assert.match(script, /"`\$NEXT_UPDATE_SCRIPT" status/);
  assert.doesNotMatch(script, /Quote-Bash \$NEXT_UPDATE_SCRIPT/);
});

test('Windows operations wizard stops on unreadable saved configuration instead of guessing defaults', () => {
  const script = readFileSync(operationsPath, 'utf8');
  assert.match(script, /configReadError/);
  assert.match(script, /为避免把更新发送到错误服务器/);
  assert.match(script, /连接配置文件无法读取：\$configPath/);
  assert.match(script, /请选择“修改连接配置”重新保存后再执行操作/);
  assert.match(script, /Select-Object target, port, appDir, serviceName, dataDir, envFile, backupDir, updateScript, publicHealthUrl, websitePublicUrl/);
});

test('Windows operations wizard explains every action in Chinese', () => {
  const script = readFileSync(operationsPath, 'utf8');
  for (const text of [
    '更新 VPS 应用',
    '在服务器生成一致性 SQLite 快照',
    '生成代码交接包',
    '完整维护快照',
    '只发布静态宣传页',
    '不回滚或覆盖数据库',
    '查看服务、当前版本、健康状态和可回滚版本',
    '只读检查目录、服务、Node.js、健康状态和最近备份',
    '设置 SSH、程序目录、数据目录、服务名和健康地址',
    '不删除数据库和备份',
  ]) assert.match(script, new RegExp(text));
  assert.match(script, /请选择操作编号/);
  assert.match(script, /ValidateSet\([^\n]*'exit'/);
  assert.doesNotMatch(script, /OpenLabStock operations|Choose an action|Press Enter to close/);
});

test('Windows operations wizard exposes a dedicated website publish path', () => {
  const script = readFileSync(operationsPath, 'utf8');
  assert.match(script, /ValidateSet\([^\n]*'website'/);
  assert.match(script, /function Find-LatestWebsitePackage/);
  assert.match(script, /publish-website\.ps1/);
  assert.match(script, /官网包路径（直接回车=使用本机最新官网包；输入 BUILD=重新生成）/);
  assert.match(script, /'website' \{ Invoke-WebsiteUpdate \$config \}/);
});

test('Windows application updates reuse a temporary SSH connection without storing passwords', () => {
  const script = readFileSync(operationsPath, 'utf8');
  assert.match(script, /function New-SshSession/);
  assert.match(script, /ControlMaster=auto/);
  assert.match(script, /ControlPersist=300/);
  assert.match(script, /function Close-SshSession/);
  assert.match(script, /-not \$Session\.MultiplexHealthy/);
  assert.match(script, /当前使用标准 SSH\/SCP 连接/);
  assert.match(script, /\$Script = \(\[string\]\$Script\) -replace/);
  assert.match(script, /WriteAllText\(\$tempScript, \$Script/);
  assert.match(script, /cmd\.exe \/d \/c/);
  assert.match(script, /远程临时更新目录已清理/);
  assert.match(script, /\$remoteDirectoryReady = \$false/);
  assert.match(script, /OPENLABSTOCK_ENABLE_SSH_MULTIPLEX/);
  assert.match(script, /复用同一 SSH 连接，通常只需输入一次密码/);
  assert.match(script, /scpArguments = @\('-P'/);
  assert.match(script, /SSH 连接复用不可用，改用普通连接继续/);
  assert.match(script, /SCP 连接复用不可用，改用普通连接继续/);
  assert.doesNotMatch(script, /password\s*=|密码.*保存|ConvertTo-SecureString/);
});

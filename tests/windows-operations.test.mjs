import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const operationsPath = path.join(rootDir, 'deploy', 'windows', 'OpenLabStock-Operations.ps1');
const launcherPaths = [
  path.join(rootDir, 'OpenLabStock-Operations.cmd'),
  path.join(rootDir, 'deploy', 'windows', 'OpenLabStock-Operations.cmd'),
  path.join(rootDir, 'deploy', 'windows', 'portable', 'Reset Password.cmd'),
];
const installerDirectory = path.join(rootDir, 'deploy', 'windows', 'installer');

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

test('Windows installer runs per-user and keeps inventory data outside the uninstall tree', () => {
  const script = readFileSync(path.join(installerDirectory, 'OpenLabStock.nsi'), 'utf8');
  assert.match(script, /RequestExecutionLevel user/);
  assert.match(script, /InstallDir "\$LOCALAPPDATA\\Programs\\OpenLabStock"/);
  assert.match(script, /File \/r "\$\{PayloadDir\}\\\*"/);
  assert.doesNotMatch(script, /ExistingUninstaller|RMDir\s+\/r\b/i);
  assert.match(script, /Function ReplaceExistingInstall[\s\S]*Call StopCurrentInstall/);
  assert.match(script, /Call un\.StopCurrentInstall[\s\S]*!include "\$\{RemoveList\}"[\s\S]*RMDir "\$INSTDIR"/);
  assert.equal(script.match(/!insertmacro GuardInstallPaths/g).length, 2);
  const build = readFileSync(path.join(installerDirectory, 'build.ps1'), 'utf8');
  assert.match(build, /Get-ChildItem -LiteralPath \$payload.FullName -Force -Recurse/);
  assert.match(build, /'RMDir'\s*\}\s*else\s*\{\s*'Delete'/);
  assert.match(script, /stop_failed:\s+SetErrorLevel 1\s+MessageBox [^\n]+\/SD IDOK\s+Abort/);
  assert.doesNotMatch(script, /RMDir \/r "\$LOCALAPPDATA/);
  assert.match(script, /WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OpenLabStock"/);
  assert.match(script, /MUI_PAGE_COMPONENTS/);
  const onInit = script.slice(script.indexOf('Function .onInit'), script.indexOf('FunctionEnd', script.indexOf('Function .onInit')));
  assert.doesNotMatch(onInit, /ExecWait|Uninstall/i);
  assert.match(script, /Section "OpenLabStock" MainSection[\s\S]*Call ReplaceExistingInstall/);
});

test('optional signing checks the signer and timestamp before hashing and publishing setup', () => {
  const build = readFileSync(path.join(installerDirectory, 'build.ps1'), 'utf8');
  assert.match(build, /\$sign = \$RequireSignature -or/);
  assert.match(build, /-CodeSigningCert[\s\S]+HasPrivateKey/);
  assert.match(build, /sign \/sha1 \$SigningThumbprint \/fd SHA256 \/tr \$TimestampUrl \/td SHA256/);
  assert.match(build, /verify \/pa \/all \/tw[\s\S]+TimeStamperCertificate[\s\S]+SignerCertificate.Thumbprint[\s\S]+Get-FileHash -LiteralPath \$stagedInstaller[\s\S]+Copy\(\$stagedInstaller/);
});

test('Windows Setup EXE smoke covers install, upgrade, restart and preserved data', () => {
  const smoke = readFileSync(path.join(installerDirectory, 'smoke.ps1'), 'utf8');
  assert.match(smoke, /OpenLabStock 安装路径 with spaces/);
  assert.match(smoke, /Install-OpenLabStock/);
  assert.match(smoke, /Start-OpenLabStock/);
  assert.match(smoke, /\[string\]\$PreviousInstaller/);
  assert.match(smoke, /cross-version upgrade/);
  assert.match(smoke, /Assert-Uninstalled -KeepUserFiles\s+Assert-UserFiles/);
  assert.match(smoke, /refuse fresh installation in a folder containing user files/);
  assert.match(smoke, /service version/);
  assert.match(smoke, /Stop-OpenLabStock/);
  assert.match(smoke, /uninstall removed local data or backups/i);
  assert.match(smoke, /transactionTotal -ne 1/);
  assert.match(smoke, /Set-ItemProperty -LiteralPath 'HKCU:\\Software\\OpenLabStock' -Name InstallDir -Value \$installPath/);
  assert.match(smoke, /Start-Process -FilePath \$Setup\.FullName -ArgumentList '\/S'/);
  assert.match(smoke, /-ArgumentList "\/S _\?=\$installPath"/);
  assert.match(smoke, /Wait-SmokeProcess \$process 45000 'NSIS uninstaller'/);
  assert.match(smoke, /\(Invoke-Uninstaller\) -ne 1/);
  assert.match(smoke, /Uninstaller left the program directory behind/);
  assert.doesNotMatch(smoke, /VERYSILENT|SUPPRESSMSGBOXES|NORESTART|\/LOG=/);
  const workflow = readFileSync(path.join(rootDir, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflow, /Install pinned NSIS compiler/);
  assert.match(workflow, /Test clean install, upgrade and data-safe uninstall/);
  assert.match(workflow, /windows-installer/);
});

test('Windows upgrade workflow can test a published older installer without publishing the candidate', () => {
  const workflow = readFileSync(path.join(rootDir, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflow, /workflow_dispatch:\s+inputs:\s+previous_windows_release:/);
  const download = workflow.split('id: previous-windows')[1].split('- name: Test clean install')[0];
  assert.doesNotMatch(download, /\bif:\s*github\.event_name/);
  assert.match(download, /gh api --paginate --slurp/);
  assert.match(download, /if \(\$LASTEXITCODE -ne 0\) \{ throw 'Could not list/);
  assert.match(download, /node .\/scripts\/windows-upgrade-baseline\.mjs \$env:RELEASE_TAG/);
  assert.match(workflow, /gh release download \$previous --repo \$env:GITHUB_REPOSITORY[^\n]*--pattern "\$filename\.sha256"/);
  assert.match(workflow, /PREVIOUS_WINDOWS_INSTALLER: \$\{\{ steps\.previous-windows\.outputs\.installer \}\}/);
  assert.match(workflow, /\$smoke\.PreviousInstaller = \$env:PREVIOUS_WINDOWS_INSTALLER/);
  assert.match(workflow, /publish:\s+if: github\.event_name == 'push'/);
});

test('Windows installer requires a completed graceful-shutdown acknowledgement', () => {
  const launcher = readFileSync(path.join(rootDir, 'deploy', 'windows', 'portable', 'launcher.mjs'), 'utf8');
  const stop = readFileSync(path.join(installerDirectory, 'Stop OpenLabStock.ps1'), 'utf8');
  const server = readFileSync(path.join(rootDir, 'server.mjs'), 'utf8');
  assert.match(launcher, /stopCompleteFile/);
  assert.match(launcher, /stopServer\('installer'\)\.then/);
  assert.match(launcher, /writeFileSync\(stopCompleteFile, String\(process\.pid\)/);
  assert.match(stop, /if \(\$Quiet\) \{\s+\[Console\]::Error\.WriteLine\(\$Message\)/);
  assert.match(stop, /\$matchesExecutable = \[string\]::Equals/);
  assert.match(stop, /\$matchesLauncher = \$appProcess\.CommandLine\.IndexOf/);
  assert.match(stop, /\$matchesInstallation = \$matchesExecutable -and \$matchesLauncher/);
  assert.match(stop, /completedPid -ne \$text/);
  assert.match(server, /let shutdownPromise/);
  assert.match(server, /return shutdownPromise/);
  assert.match(server, /server\.close\(\(error\) =>/);
});

test('Windows installer build accepts an explicitly marked local pilot artifact', () => {
  const build = readFileSync(path.join(installerDirectory, 'build.ps1'), 'utf8');
  const smoke = readFileSync(path.join(installerDirectory, 'smoke.ps1'), 'utf8');
  const nsi = readFileSync(path.join(installerDirectory, 'OpenLabStock.nsi'), 'utf8');
  assert.match(build, /portable-\(\\d\{8\}-r\[1-9\]\\d\*\)\(-pilot\)\?/);
  assert.match(build, /\$releaseTag\$artifactSuffix\.exe/);
  assert.match(build, /"\/DArtifactSuffix=\$artifactSuffix"/);
  assert.match(nsi, /!ifndef ArtifactSuffix[\s\S]*!define ArtifactSuffix ""/);
  assert.match(nsi, /OpenLabStock-Setup-windows-x64-\$\{ReleaseTag\}\$\{ArtifactSuffix\}\.exe/);
  assert.match(smoke, /windows-x64-\(\\d\{8\}-r\[1-9\]\\d\*\)\(-pilot\)\?/);
});

test('Windows portable release binds runtime provenance to package version and tag commit', () => {
  const build = readFileSync(path.join(rootDir, 'deploy', 'windows', 'portable', 'build.ps1'), 'utf8');
  const smoke = readFileSync(path.join(rootDir, 'deploy', 'windows', 'portable', 'smoke.ps1'), 'utf8');
  assert.match(build, /src\/server\/release-provenance\.json/);
  assert.match(build, /\$releaseProvenance\.appVersion -ne \$packageMetadata\.version/);
  assert.match(build, /ParameterSetName -eq 'Release'[\s\S]*?\$releaseProvenance\.sourceCommit -ne \$SourceCommit/);
  assert.match(smoke, /\$health\.build\.appVersion -ne \$releaseProvenance\.appVersion/);
  assert.match(smoke, /\$health\.build\.sourceCommit -ne \$releaseProvenance\.sourceCommit/);
});

test('Windows installer smoke isolates its service port while keeping the normal default', () => {
  const launcher = readFileSync(path.join(rootDir, 'deploy', 'windows', 'portable', 'launcher.mjs'), 'utf8');
  const start = readFileSync(path.join(installerDirectory, 'Start OpenLabStock.ps1'), 'utf8');
  const smoke = readFileSync(path.join(installerDirectory, 'smoke.ps1'), 'utf8');
  const portableSmoke = readFileSync(path.join(rootDir, 'deploy', 'windows', 'portable', 'smoke.ps1'), 'utf8');
  assert.match(launcher, /process\.env\.OPENLABSTOCK_PORTABLE_PORT \?\? 4388/);
  assert.match(start, /\$port = 4388/);
  assert.match(start, /OPENLABSTOCK_PORTABLE_PORT/);
  assert.match(smoke, /TcpListener\]::new\(\[Net\.IPAddress\]::Loopback, 0\)/);
  assert.match(smoke, /OPENLABSTOCK_PORTABLE_PORT = \[string\]\$testPort/);
  assert.match(smoke, /WaitForExit\(120000\)/);
  assert.match(portableSmoke, /TcpListener\]::new\(\[Net\.IPAddress\]::Loopback, 0\)/);
  assert.match(portableSmoke, /OPENLABSTOCK_PORTABLE_PORT = \[string\]\$testPort/);
  assert.match(portableSmoke, /OPENLABSTOCK_PORTABLE_PORT = \$previousPort/);
});

test('Windows installer delegates first-start browser opening to the launcher only', () => {
  const start = readFileSync(path.join(installerDirectory, 'Start OpenLabStock.ps1'), 'utf8');
  const launcher = readFileSync(path.join(rootDir, 'deploy', 'windows', 'portable', 'launcher.mjs'), 'utf8');
  const smoke = readFileSync(path.join(installerDirectory, 'smoke.ps1'), 'utf8');
  const nsi = readFileSync(path.join(installerDirectory, 'OpenLabStock.nsi'), 'utf8');
  const newProcessPath = start.slice(start.indexOf('$appProcess = Start-Process'), start.indexOf('} catch {'));

  assert.match(start, /Test-InstalledServiceReady/);
  assert.match(start, /if \(\$healthy\) \{ Start-Process -FilePath \(\$url \+ 'launch'\) \}/);
  assert.doesNotMatch(newProcessPath, /Start-Process -FilePath \$url/);
  assert.match(start, /param\(\[switch\]\$NoBrowser\)/);
  assert.match(start, /\$suppressBrowser = \$NoBrowser -or \$env:OPENLABSTOCK_NO_BROWSER -eq '1'/);
  assert.match(start, /if \(\$suppressBrowser\) \{ \$launcherArguments \+= ' --no-browser' \}/);
  assert.match(launcher, /const noBrowser = process\.argv\.includes\('--no-browser'\) \|\| process\.env\.OPENLABSTOCK_NO_BROWSER === '1'/);
  assert.match(launcher, /if \(!noBrowser\) openBrowser\(`\$\{url\}setup#\$\{token\}`\)/);
  assert.match(launcher, /if \(!browserIsSettingUp && !noBrowser\) openBrowser\(openUrl\)/);
  assert.match(smoke, /same launcher process remained active after a second start/);
  assert.match(smoke, /-File "' \+ \$scriptPath \+ '" -NoBrowser/);
  assert.match(smoke, /Assert-NoEdgeProfile 'the completed installer smoke test'/);
  assert.match(nsi, /!define MUI_FINISHPAGE_RUN_NOTCHECKED/);
  assert.match(nsi, /Function StartOpenLabStock\s+;[^\r\n]*\r?\n\s*IfSilent start_done\s+ExecShell[^\r\n]*\r?\n\s*start_done:/);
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

test('Windows updater rejects a bad local archive and checks both uploaded files before extraction', (t) => {
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File',
    path.join(rootDir, 'tests', 'fixtures', 'windows-update-archive.ps1'), '-OperationsPath', operationsPath],
  { encoding: 'utf8', timeout: 20_000 });
  if (result.error?.code === 'ENOENT') return t.skip('PowerShell is not installed');
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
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

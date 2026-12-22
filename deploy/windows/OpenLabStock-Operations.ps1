[CmdletBinding()]
param(
  [ValidateSet('menu', 'configure', 'update', 'website', 'backup', 'handoff', 'snapshot', 'rollback', 'status', 'doctor', 'prune', 'exit')]
  [string]$Action = 'menu'
)

$ErrorActionPreference = 'Stop'
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
$scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$repositoryRoot = (Resolve-Path (Join-Path $scriptRoot '..\..')).Path
$releaseDirectory = Join-Path (Split-Path -Parent $repositoryRoot) 'openlabstock-releases'
$configDirectory = Join-Path $env:LOCALAPPDATA 'OpenLabStock'
$configPath = Join-Path $configDirectory 'operations.json'

function Stop-WithMessage([string]$Message) {
  Write-Host "`n错误：$Message" -ForegroundColor Red
  if ($Host.Name -notmatch 'ServerHost') { Read-Host '按回车键关闭窗口' | Out-Null }
  exit 1
}

function Require-Command([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    Stop-WithMessage "未找到必需命令：$Name。请安装 Windows OpenSSH Client。"
  }
}

function Get-Config {
  $defaults = [ordered]@{
    target = ''
    port = 22
    appDir = '/opt/openlabstock'
    serviceName = 'openlabstock'
    dataDir = '/var/lib/openlabstock'
    envFile = '/etc/openlabstock/openlabstock.env'
    backupDir = '/var/lib/openlabstock/backups'
    updateScript = '/usr/local/sbin/openlabstock-update'
    publicHealthUrl = ''
    websitePublicUrl = ''
  }
  $configReadError = $null
  if (Test-Path -LiteralPath $configPath -PathType Leaf) {
    try {
      $saved = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
      foreach ($key in @($defaults.Keys)) {
        $property = $saved.PSObject.Properties[$key]
        if ($null -ne $property -and $null -ne $property.Value) { $defaults[$key] = $property.Value }
      }
    } catch {
      $configReadError = $_.Exception.Message
      Write-Host "已保存的连接配置无法读取；为避免把更新发送到错误服务器，已停止使用该配置。请选择“修改连接配置”并重新保存。" -ForegroundColor Yellow
    }
  }
  $config = [pscustomobject]$defaults
  $config | Add-Member -NotePropertyName ConfigReadError -NotePropertyValue $configReadError
  return $config
}

function Save-Config($Config) {
  New-Item -ItemType Directory -Path $configDirectory -Force | Out-Null
  $Config | Select-Object target, port, appDir, serviceName, dataDir, envFile, backupDir, updateScript, publicHealthUrl, websitePublicUrl | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $configPath -Encoding UTF8
}

function Read-Value([string]$Label, [string]$Current, [bool]$Required = $true) {
  $suffix = if ($Current) { " [$Current]" } else { '' }
  $value = Read-Host "$Label$suffix"
  if ([string]::IsNullOrWhiteSpace($value)) { $value = $Current }
  if ($Required -and [string]::IsNullOrWhiteSpace($value)) { Stop-WithMessage "$Label 为必填项。" }
  return $value.Trim()
}

function Assert-SafeTarget([string]$Value) {
  if ($Value -notmatch '^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9._:-]*$') { Stop-WithMessage 'SSH 目标应为 user@host，且不能包含 Shell 特殊字符。' }
}

function Assert-SafeRemotePath([string]$Value, [string]$Label) {
  if ($Value -notmatch '^/[A-Za-z0-9._/@-]+$') { Stop-WithMessage "$Label 必须是不含 Shell 特殊字符的绝对路径。" }
}

function Get-RemoteConfig([switch]$Edit) {
  $config = Get-Config
  $hasSavedConfig = Test-Path -LiteralPath $configPath -PathType Leaf
  if ($hasSavedConfig -and -not $Edit) {
    if ($config.ConfigReadError) {
      Stop-WithMessage "连接配置文件无法读取：$configPath。请选择“修改连接配置”重新保存后再执行操作。"
    }
    Assert-SafeTarget ([string]$config.target)
    $port = 0
    if (-not ([int]::TryParse([string]$config.port, [ref]$port))) { Stop-WithMessage '已保存的 SSH 端口无效，请选择“修改连接配置”。' }
    if ($port -lt 1 -or $port -gt 65535) { Stop-WithMessage '已保存的 SSH 端口不在 1-65535 范围内，请选择“修改连接配置”。' }
    foreach ($entry in @(
      @{ Key = 'appDir'; Label = '程序目录' },
      @{ Key = 'dataDir'; Label = '数据目录' },
      @{ Key = 'envFile'; Label = '环境变量文件' },
      @{ Key = 'backupDir'; Label = '数据库备份目录' },
      @{ Key = 'updateScript'; Label = '服务器更新脚本路径' }
    )) { Assert-SafeRemotePath ([string]$config.($entry.Key)) $entry.Label }
    if ([string]$config.serviceName -notmatch '^[A-Za-z0-9_.@-]+$') { Stop-WithMessage '已保存的 systemd 服务名无效，请选择“修改连接配置”。' }
    if (-not [string]::IsNullOrWhiteSpace([string]$config.websitePublicUrl)) {
      Assert-SafeHttpsUrl ([string]$config.websitePublicUrl) '公开官网地址'
    }
    return $config
  }
  $config.target = Read-Value 'SSH 目标（user@host）' ([string]$config.target)
  if ($config.target -notmatch '@') {
    if ($config.target -notmatch '^[A-Za-z0-9][A-Za-z0-9._:-]*$') { Stop-WithMessage '主机名或 IP 包含不安全字符。' }
    $config.target = "root@$($config.target)"
    Write-Host "未填写 SSH 用户，将使用 root@$($config.target.Split('@')[-1])。" -ForegroundColor Yellow
  }
  Assert-SafeTarget $config.target
  $portText = Read-Value 'SSH 端口' ([string]$config.port)
  $port = 0
  if (-not [int]::TryParse($portText, [ref]$port) -or $port -lt 1 -or $port -gt 65535) { Stop-WithMessage 'SSH 端口必须在 1-65535 范围内。' }
  $config.port = $port
  $standardLayout = Read-Host '是否使用 OpenLabStock 标准目录和服务名？直接回车=是，输入 n=自定义 [Y/n]'
  if ([string]::IsNullOrWhiteSpace($standardLayout) -or $standardLayout.Trim().ToLowerInvariant() -eq 'y') {
    Save-Config $config
    return $config
  }
  foreach ($entry in @(
    @{ Key = 'appDir'; Label = '程序目录' },
    @{ Key = 'serviceName'; Label = 'systemd 服务名' },
    @{ Key = 'dataDir'; Label = '数据目录' },
    @{ Key = 'envFile'; Label = '环境变量文件' },
    @{ Key = 'backupDir'; Label = '数据库备份目录' },
    @{ Key = 'updateScript'; Label = '服务器更新脚本路径' }
  )) {
    $value = Read-Value $entry.Label ([string]$config.($entry.Key))
    if ($entry.Key -eq 'serviceName') {
      if ($value -notmatch '^[A-Za-z0-9_.@-]+$') { Stop-WithMessage 'systemd 服务名包含不安全字符。' }
    } else { Assert-SafeRemotePath $value $entry.Label }
    $config.($entry.Key) = $value
  }
  $config.publicHealthUrl = Read-Value '公网健康检查地址（选填，例如 https://example.org/api/health）' ([string]$config.publicHealthUrl) $false
  if ($config.publicHealthUrl -and $config.publicHealthUrl -notmatch '^https://[A-Za-z0-9._:/-]+$') { Stop-WithMessage '公网健康检查地址必须是无 Shell 特殊字符的 HTTPS URL。' }
  Save-Config $config
  return $config
}

function Assert-SafeHttpsUrl([string]$Value, [string]$Label) {
  $uri = $null
  if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -ne 'https' -or [string]::IsNullOrWhiteSpace($uri.Host) -or $Value -match '[\r\n]') {
    Stop-WithMessage "$Label 必须是无 Shell 控制字符的完整 HTTPS URL。"
  }
}

function New-SshSession([int]$Port) {
  $id = [Guid]::NewGuid().ToString('N')
  $controlPath = Join-Path ([IO.Path]::GetTempPath()) "openlabstock-ssh-$id"
  Remove-Item -LiteralPath $controlPath -Force -ErrorAction SilentlyContinue
  # Windows OpenSSH builds vary in ControlMaster support; opt in only after local verification.
  $multiplexEnabled = $env:OPENLABSTOCK_ENABLE_SSH_MULTIPLEX -eq '1'
  return [pscustomobject]@{ Port = $Port; ControlPath = $controlPath; MultiplexHealthy = $multiplexEnabled }
}

function Get-SshSessionOptions($Session) {
  if ($null -eq $Session -or -not $Session.MultiplexHealthy) { return @() }
  return @('-o', 'ControlMaster=auto', '-o', 'ControlPersist=300', '-o', "ControlPath=$($Session.ControlPath)")
}

function Test-SshMultiplexFailure([string]$Output) {
  return $Output -match '(?i)(getsockname failed|not a socket|control socket|mux_(client|server)|mux_.*failed|ControlPath)'
}

function Close-SshSession([string]$Target, $Session) {
  if ($null -eq $Session -or -not $Session.MultiplexHealthy) {
    if ($null -ne $Session) { Remove-Item -LiteralPath $Session.ControlPath -Force -ErrorAction SilentlyContinue }
    return
  }
  $arguments = @('-O', 'exit', '-p', [string]$Session.Port, '-o', "ControlPath=$($Session.ControlPath)", $Target)
  & ssh @arguments 2>$null | Out-Null
  Remove-Item -LiteralPath $Session.ControlPath -Force -ErrorAction SilentlyContinue
}

function Invoke-Ssh([string]$Target, [int]$Port, [string]$Script, $Session = $null) {
  # Send a real UTF-8-without-BOM byte stream; PowerShell's native pipeline can add a BOM.
  $Script = ([string]$Script) -replace '^[\uFEFF\u200B]+', ''
  $tempScript = Join-Path ([IO.Path]::GetTempPath()) ("openlabstock-ssh-script-" + [Guid]::NewGuid().ToString('N') + '.sh')
  [IO.File]::WriteAllText($tempScript, $Script, [Text.UTF8Encoding]::new($false))
  $arguments = @('-p', [string]$Port) + (Get-SshSessionOptions $Session) + @($Target, 'bash', '-s')
  try {
    $sshCommand = ('ssh ' + (($arguments | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ' '))
    $output = @(& cmd.exe /d /c "type `"$tempScript`" | $sshCommand" 2>&1)
    $exitCode = $LASTEXITCODE
  } finally {
    Remove-Item -LiteralPath $tempScript -Force -ErrorAction SilentlyContinue
  }
  $output | ForEach-Object { Write-Output $_ }
  $outputText = $output | Out-String
  if ($exitCode -ne 0 -and $null -ne $Session -and $Session.MultiplexHealthy -and (Test-SshMultiplexFailure $outputText)) {
    Write-Host 'SSH 连接复用不可用，改用普通连接继续；可能再次要求输入密码。' -ForegroundColor Yellow
    $Session.MultiplexHealthy = $false
    $fallbackOutput = @($Script | & ssh -p $Port $Target bash -s 2>&1)
    $exitCode = $LASTEXITCODE
    $fallbackOutput | ForEach-Object { Write-Output $_ }
  }
  if ($exitCode -ne 0) { throw "远程操作失败，退出代码：$exitCode。" }
}

function Quote-Bash([string]$Value) {
  # All values passed here have already passed the strict path/name validators.
  return "'" + $Value + "'"
}

function Invoke-RemoteAction($Config, [ValidateSet('backup', 'rollback', 'status', 'doctor', 'prune')][string]$RemoteAction) {
  $script = @"
set -euo pipefail
export OPENLABSTOCK_APP_DIR=$(Quote-Bash $Config.appDir)
export OPENLABSTOCK_SERVICE_NAME=$(Quote-Bash $Config.serviceName)
export OPENLABSTOCK_DATA_DIR=$(Quote-Bash $Config.dataDir)
export OPENLABSTOCK_ENV_FILE=$(Quote-Bash $Config.envFile)
export OPENLABSTOCK_BACKUP_DIR=$(Quote-Bash $Config.backupDir)
$(if ($Config.publicHealthUrl) { "export OPENLABSTOCK_PUBLIC_HEALTH_URL=$(Quote-Bash $Config.publicHealthUrl)" } else { '' })
if [ $(Quote-Bash $RemoteAction) = 'backup' ] && ! grep -q 'backup_install()' $(Quote-Bash $Config.updateScript) 2>/dev/null; then
  SERVICE_USER="`$(systemctl show -p User --value $(Quote-Bash $Config.serviceName) 2>/dev/null || true)"
  SERVICE_GROUP="`$(systemctl show -p Group --value $(Quote-Bash $Config.serviceName) 2>/dev/null || true)"
  [ -n "`$SERVICE_USER" ] && [ "`$SERVICE_USER" != '-' ] || SERVICE_USER=root
  [ -n "`$SERVICE_GROUP" ] && [ "`$SERVICE_GROUP" != '-' ] || SERVICE_GROUP="`$SERVICE_USER"
  install -d -o "`$SERVICE_USER" -g "`$SERVICE_GROUP" -m 700 $(Quote-Bash $Config.backupDir)
  NODE_BIN=`$(command -v node || true)
  [ -n "`$NODE_BIN" ] || { echo '服务器未找到 node 命令。' >&2; exit 1; }
  if [ "`$SERVICE_USER" = root ]; then
    env DATA_DIR=$(Quote-Bash $Config.dataDir) BACKUP_DIR=$(Quote-Bash $Config.backupDir) "`$NODE_BIN" $(Quote-Bash "$Config.appDir/scripts/backup.mjs")
  else
    runuser -u "`$SERVICE_USER" -- env DATA_DIR=$(Quote-Bash $Config.dataDir) BACKUP_DIR=$(Quote-Bash $Config.backupDir) "`$NODE_BIN" $(Quote-Bash "$Config.appDir/scripts/backup.mjs")
  fi
elif [ $(Quote-Bash $RemoteAction) = 'doctor' ] && ! grep -q 'doctor_install()' $(Quote-Bash $Config.updateScript) 2>/dev/null; then
  echo '服务器辅助脚本版本较旧，暂不支持完整就绪检查，将改为显示运行状态。'
  $(Quote-Bash $Config.updateScript) status
else
  $(Quote-Bash $Config.updateScript) $(Quote-Bash $RemoteAction)$(if ($RemoteAction -eq 'prune') { ' 30 --yes' } else { '' })
fi
"@
  $actionLabels = @{ backup = '备份数据库'; rollback = '回滚应用'; status = '查看状态'; doctor = '检查部署是否就绪'; prune = '清理旧程序目录' }
  Write-Host "`n正在执行：$($actionLabels[$RemoteAction])" -ForegroundColor Cyan
  Invoke-Ssh $Config.target ([int]$Config.port) $script
}

function Resolve-PnpmCommand {
  if (Get-Command corepack -ErrorAction SilentlyContinue) {
    Write-Host '正在通过 Corepack 使用仓库锁定的 pnpm 版本。' -ForegroundColor Yellow
    return @('corepack', 'pnpm')
  }
  if (Get-Command pnpm -ErrorAction SilentlyContinue) { return @('pnpm') }
  Stop-WithMessage '未找到 pnpm。请先安装 Node.js，然后运行：corepack enable pnpm'
}

function Invoke-Pnpm([string[]]$Arguments) {
  $command = Resolve-PnpmCommand
  if ($command.Count -eq 1) {
    & $command[0] @Arguments
  } else {
    & $command[0] $command[1] @Arguments
  }
  if ($LASTEXITCODE -ne 0) { throw "pnpm 命令失败，退出代码：$LASTEXITCODE。" }
}

$script:DependenciesReady = $false

function Ensure-PnpmDependencies {
  if ($script:DependenciesReady) { return }
  $lockMarker = Join-Path $repositoryRoot 'node_modules\.pnpm\lock.yaml'
  if (Test-Path -LiteralPath $lockMarker -PathType Leaf) {
    $script:DependenciesReady = $true
    return
  }
  Write-Host "`n本机依赖尚未安装，正在按锁文件安装仓库指定版本……" -ForegroundColor Yellow
  Invoke-Pnpm @('install', '--frozen-lockfile')
  $script:DependenciesReady = $true
}

function Invoke-Handoff {
  Write-Host "`n正在仓库外生成代码交接包……" -ForegroundColor Cyan
  Invoke-Pnpm @('run', 'handoff')
  Write-Host "`n代码交接包包含源码、Git 历史、文档、当前未提交改动和校验值。`n它不会包含数据库、.env、日志、node_modules 或凭据。" -ForegroundColor Green
}

function Find-LatestWebsitePackage {
  $websiteReleaseDirectory = Join-Path (Split-Path -Parent $repositoryRoot) 'openlabstock-website-releases'
  $candidates = Get-ChildItem -LiteralPath $websiteReleaseDirectory -Filter 'openlabstock-website-*.tar.gz' -File -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.Name -match '^openlabstock-website-\d{8}T\d{9}Z\.tar\.gz$') {
      $manifest = Join-Path $_.DirectoryName ($_.Name -replace '\.tar\.gz$', '.manifest.txt')
      if (Test-Path -LiteralPath $manifest -PathType Leaf) { $_ }
    }
  }
  return $candidates | Sort-Object Name -Descending | Select-Object -First 1
}

function Invoke-WebsiteUpdate($Config) {
  $publisher = Join-Path $repositoryRoot 'openlabstock-landing\publish-website.ps1'
  if (-not (Test-Path -LiteralPath $publisher -PathType Leaf)) { Stop-WithMessage "找不到官网发布器：$publisher" }
  if ([string]::IsNullOrWhiteSpace([string]$Config.websitePublicUrl)) {
    $Config.websitePublicUrl = Read-Value '公开官网地址' 'https://openlabstock.com/'
    Assert-SafeHttpsUrl ([string]$Config.websitePublicUrl) '公开官网地址'
    Save-Config $Config
  }
  $archiveInput = Read-Host '官网包路径（直接回车=使用本机最新官网包；输入 BUILD=重新生成）'
  if ($archiveInput.Trim().ToUpperInvariant() -eq 'BUILD') {
    Require-Command 'node'
    Invoke-Pnpm @('run', 'website:package')
    $archive = Find-LatestWebsitePackage
  } elseif ([string]::IsNullOrWhiteSpace($archiveInput)) {
    $archive = Find-LatestWebsitePackage
  } else {
    $archivePath = (Resolve-Path -LiteralPath $archiveInput.Trim() -ErrorAction Stop).Path
    $archive = Get-Item -LiteralPath $archivePath
  }
  if ($null -eq $archive) { Stop-WithMessage '没有找到官网包，请输入 BUILD 生成。' }
  if ($archive.Name -notmatch '^openlabstock-website-\d{8}T\d{9}Z\.tar\.gz$') { Stop-WithMessage '官网包名称必须符合 openlabstock-website-YYYYMMDDTHHMMSSmmmZ.tar.gz。' }
  Write-Host "`n正在发布官网包：$($archive.FullName)" -ForegroundColor Cyan
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $publisher -SshTarget ([string]$Config.target) -Port ([int]$Config.port) -Archive $archive.FullName -PublicUrl ([string]$Config.websitePublicUrl)
  if ($LASTEXITCODE -ne 0) { throw "官网发布失败，退出代码：$LASTEXITCODE。" }
}

function Invoke-FullSnapshot($Config) {
  Write-Host "`n第 1/2 步：在服务器生成 SQLite 一致性备份……" -ForegroundColor Cyan
  Invoke-RemoteAction $Config 'backup'
  Write-Host "`n第 2/2 步：在本机生成代码交接包……" -ForegroundColor Cyan
  Require-Command 'node'
  Invoke-Handoff
  Write-Host "`n服务器数据库备份与本机代码交接包已分别保存，不会混入同一文件。" -ForegroundColor Green
}

function Build-Release {
  $packagePath = Join-Path $repositoryRoot 'package.json'
  Ensure-PnpmDependencies
  Write-Host "`n正在递增版本、执行发布验证并生成生产包，可能需要几分钟……" -ForegroundColor Cyan
  Invoke-Pnpm @('run', 'release:prepare', '--', '--next')
  $version = (Get-Content $packagePath -Raw | ConvertFrom-Json).version
  if ($version -notmatch '^(\d{4})\.(\d{1,2})\.(\d{1,2})-r([1-9]\d*)$') { throw "生成的版本格式无效：$version" }
  $releaseTag = '{0}{1:00}{2:00}-r{3}' -f [int]$Matches[1], [int]$Matches[2], [int]$Matches[3], [int]$Matches[4]
  $manifest = Join-Path $releaseDirectory "OpenLabStock-production-$releaseTag.manifest.txt"
  $archive = Join-Path $releaseDirectory "OpenLabStock-production-$releaseTag.tar.gz"
  if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) { throw "发布命令已结束，但没有找到预期生产包：$archive" }
  if (-not (Test-Path -LiteralPath $manifest -PathType Leaf)) { throw "发布命令已结束，但没有找到预期清单：$manifest" }
  return [pscustomobject]@{ Archive = (Resolve-Path -LiteralPath $archive).Path; Manifest = (Resolve-Path -LiteralPath $manifest).Path; Version = $version }
}

function Find-LatestRelease {
  $candidates = @(
    @{ Path = $releaseDirectory; Priority = 1 },
    @{ Path = $repositoryRoot; Priority = 0 }
  ) | ForEach-Object {
    $source = $_
    Get-ChildItem -LiteralPath $source.Path -Filter 'OpenLabStock-production-*.tar.gz' -File -ErrorAction SilentlyContinue | ForEach-Object {
      if ($_.Name -match '^OpenLabStock-production-(\d{8})-r([1-9]\d*)\.tar\.gz$') {
        $manifest = Join-Path $_.DirectoryName ($_.Name -replace '\.tar\.gz$', '.manifest.txt')
        if (Test-Path -LiteralPath $manifest -PathType Leaf) {
          [pscustomobject]@{
            Archive = $_.FullName
            Manifest = (Resolve-Path -LiteralPath $manifest).Path
            ReleaseDate = [int64]$Matches[1]
            Revision = [int64]$Matches[2]
            SourcePriority = $source.Priority
          }
        }
      }
    }
  }
  return $candidates | Sort-Object ReleaseDate, Revision, SourcePriority -Descending | Select-Object -First 1
}

function Get-VerifiedUpdateArchive([string]$ArchivePath, [string]$ManifestPath) {
  $archiveName = Split-Path -Leaf $ArchivePath
  $manifestName = Split-Path -Leaf $ManifestPath
  if ($archiveName -cnotmatch '^OpenLabStock-production-\d{8}-r[1-9]\d*\.tar\.gz$') {
    throw '生产包名称必须符合 OpenLabStock-production-YYYYMMDD-rN.tar.gz。'
  }
  if ($manifestName -cne ($archiveName -replace '\.tar\.gz$', '.manifest.txt')) {
    throw '发布清单名称必须与生产包版本一致。'
  }
  # Read the same manifest bytes for validation and the upload digest.
  $manifestBytes = [IO.File]::ReadAllBytes($ManifestPath)
  $manifestLines = [Text.Encoding]::UTF8.GetString($manifestBytes).TrimStart([char]0xfeff) -split '\r?\n'
  $archiveLines = @($manifestLines | Where-Object { $_ -clike 'archive:*' })
  $shaLines = @($manifestLines | Where-Object { $_ -clike 'sha256:*' })
  if ($archiveLines.Count -ne 1 -or $archiveLines[0] -cne "archive: $archiveName") {
    throw '发布清单的 archive 必须唯一且与生产包文件名一致。'
  }
  if ($shaLines.Count -ne 1 -or $shaLines[0] -cnotmatch '^sha256: ([a-fA-F0-9]{64})$') {
    throw '发布清单必须包含唯一且有效的 sha256。'
  }
  $expectedSha256 = $shaLines[0].Substring('sha256: '.Length)
  $archiveSha256 = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash
  if ($archiveSha256 -ne $expectedSha256) {
    throw '本机生产包的 SHA-256 与发布清单不一致，未上传。'
  }
  $sha256 = [Security.Cryptography.SHA256]::Create()
  try {
    $manifestSha256 = [BitConverter]::ToString($sha256.ComputeHash($manifestBytes)).Replace('-', '')
  } finally {
    $sha256.Dispose()
  }
  return @{ ArchiveName = $archiveName; ManifestName = $manifestName;
    ArchiveSha256 = $archiveSha256.ToLowerInvariant(); ManifestSha256 = $manifestSha256.ToLowerInvariant() }
}

function Invoke-Update($Config) {
  $archiveInput = Read-Host '生产包路径（直接回车=使用本机最新版本；输入 BUILD=升版并重新构建）'
  $manifestInput = ''
  if ($archiveInput.Trim().ToUpperInvariant() -eq 'BUILD') {
    $release = Build-Release
    $archiveInput = $release.Archive
    $manifestInput = $release.Manifest
  } elseif ([string]::IsNullOrWhiteSpace($archiveInput)) {
    $latest = Find-LatestRelease
    if ($null -ne $latest) {
      $archiveInput = $latest.Archive
      $manifestInput = $latest.Manifest
      Write-Host "正在使用本机最新生产包：$archiveInput" -ForegroundColor Green
    } else {
      Write-Host '没有找到本机生产包，将生成新版本。' -ForegroundColor Yellow
      $release = Build-Release
      $archiveInput = $release.Archive
      $manifestInput = $release.Manifest
    }
  } else {
    $archiveInput = (Resolve-Path -LiteralPath $archiveInput.Trim() -ErrorAction Stop).Path
    $archiveDirectory = Split-Path -Parent $archiveInput
    $archiveLeaf = Split-Path -Leaf $archiveInput
    $candidateManifest = Join-Path $archiveDirectory ($archiveLeaf -replace '\.tar\.gz$', '.manifest.txt')
    if (Test-Path -LiteralPath $candidateManifest -PathType Leaf) {
      $manifestInput = (Resolve-Path -LiteralPath $candidateManifest).Path
      Write-Host "已找到对应发布清单：$manifestInput" -ForegroundColor Green
    } else {
      $manifestInput = Read-Value '发布清单路径' ''
      $manifestInput = (Resolve-Path -LiteralPath $manifestInput -ErrorAction Stop).Path
    }
  }
  $verified = Get-VerifiedUpdateArchive $archiveInput $manifestInput
  $archiveName = $verified.ArchiveName
  $manifestName = $verified.ManifestName
  $id = [Guid]::NewGuid().ToString('N')
  $remoteDirectory = "/tmp/openlabstock-update-$id"
  $sshSession = New-SshSession ([int]$Config.port)
  $remoteDirectoryReady = $false
  Write-Host "`n正在服务器创建受保护的临时更新目录……" -ForegroundColor Cyan
  try {
    Invoke-Ssh $Config.target ([int]$Config.port) "set -euo pipefail; install -d -m 700 $(Quote-Bash $remoteDirectory)" $sshSession
    $remoteDirectoryReady = $true
    if ($sshSession.MultiplexHealthy) {
      Write-Host '正在上传生产包和发布清单；将复用同一 SSH 连接，通常只需输入一次密码。' -ForegroundColor Cyan
    } else {
      Write-Host '正在上传生产包和发布清单；当前使用标准 SSH/SCP 连接，可能按步骤再次要求输入密码。' -ForegroundColor Cyan
    }
    $scpArguments = @('-P', [string]$Config.port) + (Get-SshSessionOptions $sshSession) + @('--', $archiveInput, $manifestInput, "$($Config.target):$remoteDirectory/")
    $scpOutput = @(& scp @scpArguments 2>&1)
    $scpExitCode = $LASTEXITCODE
    $scpOutput | ForEach-Object { Write-Output $_ }
    $scpText = $scpOutput | Out-String
    if ($scpExitCode -ne 0 -and $sshSession.MultiplexHealthy -and (Test-SshMultiplexFailure $scpText)) {
      Write-Host 'SCP 连接复用不可用，改用普通连接继续；可能再次要求输入密码。' -ForegroundColor Yellow
      $sshSession.MultiplexHealthy = $false
      $fallbackScpOutput = @(& scp -P ([int]$Config.port) -- $archiveInput $manifestInput "$($Config.target):$remoteDirectory/" 2>&1)
      $scpExitCode = $LASTEXITCODE
      $fallbackScpOutput | ForEach-Object { Write-Output $_ }
    }
    if ($scpExitCode -ne 0) { throw "SCP 上传失败，退出代码：$scpExitCode。" }
    $script = @"
set -euo pipefail
test "`$(id -u)" -eq 0 || { echo '服务器更新必须由 root 执行。' >&2; exit 1; }
printf '%s  %s\n' $(Quote-Bash $verified.ArchiveSha256) $(Quote-Bash "$remoteDirectory/$archiveName") \
  $(Quote-Bash $verified.ManifestSha256) $(Quote-Bash "$remoteDirectory/$manifestName") \
  | sha256sum --check --status || { echo '服务器收到的生产包或清单摘要不符，未开始更新。' >&2; exit 1; }
export OPENLABSTOCK_APP_DIR=$(Quote-Bash $Config.appDir)
export OPENLABSTOCK_SERVICE_NAME=$(Quote-Bash $Config.serviceName)
export OPENLABSTOCK_DATA_DIR=$(Quote-Bash $Config.dataDir)
export OPENLABSTOCK_ENV_FILE=$(Quote-Bash $Config.envFile)
export OPENLABSTOCK_BACKUP_DIR=$(Quote-Bash $Config.backupDir)
$(if ($Config.publicHealthUrl) { "export OPENLABSTOCK_PUBLIC_HEALTH_URL=$(Quote-Bash $Config.publicHealthUrl)" } else { '' })
NEXT_UPDATE_SCRIPT=$(Quote-Bash "$remoteDirectory/update-openlabstock.sh")
tar -xOzf $(Quote-Bash "$remoteDirectory/$archiveName") deploy/systemd/update-openlabstock.sh > "`$NEXT_UPDATE_SCRIPT"
chmod 755 "`$NEXT_UPDATE_SCRIPT"
    "`$NEXT_UPDATE_SCRIPT" update $(Quote-Bash "$remoteDirectory/$archiveName") --manifest $(Quote-Bash "$remoteDirectory/$manifestName")
    "`$NEXT_UPDATE_SCRIPT" status
install -o root -g root -m 755 "`$NEXT_UPDATE_SCRIPT" $(Quote-Bash $Config.updateScript)
echo '已从通过校验的生产包安装更新与备份辅助脚本。'
rm -rf -- $(Quote-Bash $remoteDirectory)
echo '远程临时更新目录已清理。'
"@
    Write-Host '服务器将先备份 SQLite，再原子切换程序目录并执行健康检查。' -ForegroundColor Cyan
    Invoke-Ssh $Config.target ([int]$Config.port) $script $sshSession
    $remoteDirectoryReady = $false
  } finally {
    if ($remoteDirectoryReady) {
      try { Invoke-Ssh $Config.target ([int]$Config.port) "rm -rf -- $(Quote-Bash $remoteDirectory)" $sshSession } catch { Write-Host '服务器临时目录未能自动清理，可稍后安全删除。' -ForegroundColor Yellow }
    }
    Close-SshSession $Config.target $sshSession
  }
}

function Show-Menu {
  Write-Host "`nOpenLabStock 运维工具" -ForegroundColor Green
  Write-Host '用于维护 VPS 应用、数据库备份和公开官网；不会自动推送 GitHub。'
  Write-Host ''
  Write-Host '1. 更新 VPS 应用       - 选择或生成生产包，先备份数据库，再安全切换并检查健康'
  Write-Host '2. 备份数据库          - 在服务器生成一致性 SQLite 快照，不下载数据库到本机'
  Write-Host '3. 生成代码交接包      - 在本机备份源码、Git 历史和文档，不包含业务数据库'
  Write-Host '4. 完整维护快照        - 执行远程数据库备份，并另行生成本机代码交接包'
  Write-Host '5. 更新公开官网        - 只发布静态宣传页，不修改库存应用或业务数据库'
  Write-Host '6. 回滚应用程序        - 切换到上一程序目录，不回滚或覆盖数据库'
  Write-Host '7. 查看运行状态        - 查看服务、当前版本、健康状态和可回滚版本'
  Write-Host '8. 检查部署是否就绪    - 只读检查目录、服务、Node.js、健康状态和最近备份'
  Write-Host '9. 修改连接配置        - 设置 SSH、程序目录、数据目录、服务名和健康地址'
  Write-Host '10. 清理旧程序目录     - 删除超过 30 天的旧程序副本，不删除数据库和备份'
  Write-Host '0. 退出'
  switch (Read-Host '请选择操作编号') {
    '1' { return 'update' }
    '2' { return 'backup' }
    '3' { return 'handoff' }
    '4' { return 'snapshot' }
    '5' { return 'website' }
    '6' { return 'rollback' }
    '7' { return 'status' }
    '8' { return 'doctor' }
    '9' { return 'configure' }
    '10' { return 'prune' }
    default { return 'exit' }
  }
}

try {
  if ($Action -eq 'menu') { $Action = Show-Menu }
  if ($Action -eq 'exit') { exit 0 }
  if ($Action -eq 'configure') {
    Get-RemoteConfig -Edit | Out-Null
    Write-Host "`n连接配置已保存到：$configPath" -ForegroundColor Green
    exit 0
  }
  if ($Action -eq 'handoff') {
    Require-Command 'node'
    Invoke-Handoff
    exit 0
  }
  Require-Command 'ssh'
  Require-Command 'scp'
  $config = Get-RemoteConfig
  switch ($Action) {
    'update' { Invoke-Update $config }
    'website' { Invoke-WebsiteUpdate $config }
    'backup' { Invoke-RemoteAction $config 'backup' }
    'snapshot' { Invoke-FullSnapshot $config }
    'rollback' {
      if ((Read-Host '确认切换到最近一个旧程序版本吗？输入 ROLLBACK 继续') -ne 'ROLLBACK') { Stop-WithMessage '已取消回滚。' }
      Invoke-RemoteAction $config 'rollback'
    }
    'status' { Invoke-RemoteAction $config 'status' }
    'doctor' { Invoke-RemoteAction $config 'doctor' }
    'prune' {
      if ((Read-Host '确认删除超过 30 天的旧程序目录吗？输入 DELETE 继续') -ne 'DELETE') { Stop-WithMessage '已取消清理。' }
      Invoke-RemoteAction $config 'prune'
    }
  }
  Write-Host "`n操作已完成。" -ForegroundColor Green
} catch {
  Stop-WithMessage $_.Exception.Message
}

if ($Host.Name -notmatch 'ServerHost') { Read-Host '按回车键关闭窗口' | Out-Null }

[CmdletBinding()]
param([Parameter(Mandatory)][string]$Installer)

$ErrorActionPreference = 'Stop'
$setup = Get-Item -LiteralPath $Installer
$expectedHashPath = "$($setup.FullName).sha256"
if (!(Test-Path -LiteralPath $expectedHashPath -PathType Leaf)) { throw 'Installer SHA-256 file is missing.' }
$expectedHash = ((Get-Content -LiteralPath $expectedHashPath -Raw).Trim() -split '\s+')[0]
if ($expectedHash -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $setup.FullName).Hash -ne $expectedHash) {
    throw 'Installer SHA-256 mismatch.'
}
if ($setup.Name -notmatch '^OpenLabStock-Setup-windows-x64-(\d{8}-r[1-9]\d*)\.exe$') {
    throw 'Expected a versioned OpenLabStock Windows x64 installer.'
}

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
$scratch = New-Item -ItemType Directory -Path (Join-Path $tempRoot ('OpenLabStock-setup-smoke-' + [guid]::NewGuid().ToString('N')))
$installPath = Join-Path $scratch.FullName 'OpenLabStock 安装路径 with spaces'
$profile = Join-Path $scratch.FullName 'test local app data'
$previousLocalAppData = $env:LOCALAPPDATA
$previousInitialPassword = $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD
$previousNoErrorDialog = $env:OPENLABSTOCK_NO_ERROR_DIALOG
$previousPortablePort = $env:OPENLABSTOCK_PORTABLE_PORT
$env:LOCALAPPDATA = $profile
$env:OPENLABSTOCK_NO_ERROR_DIALOG = '1'
$portProbe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$portProbe.Start()
$testPort = $portProbe.LocalEndpoint.Port
$portProbe.Stop()
$env:OPENLABSTOCK_PORTABLE_PORT = [string]$testPort
$baseUrl = "http://127.0.0.1:$testPort"
$password = [guid]::NewGuid().ToString('N')
$success = $false
$windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Install-OpenLabStock {
    $process = Start-Process -FilePath $setup.FullName -ArgumentList @(
        '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', "/LOG=$($scratch.FullName)\installer.log", "/D=$installPath"
    ) -PassThru -WindowStyle Hidden
    if (!$process.WaitForExit(120000)) {
        $process.Refresh()
        if (!$process.HasExited) { Stop-Process -Id $process.Id -Force }
        $log = if (Test-Path -LiteralPath (Join-Path $scratch.FullName 'installer.log')) {
            Get-Content -LiteralPath (Join-Path $scratch.FullName 'installer.log') -Tail 30 | Out-String
        } else { 'No NSIS install log was created.' }
        throw "Installer did not finish within two minutes. $log"
    }
    $process.Refresh()
    if ($process.ExitCode -ne 0) { throw "Installer exited with code $($process.ExitCode)." }
}

function Start-OpenLabStock([switch]$FirstStart) {
    $scriptPath = Join-Path $installPath 'Start OpenLabStock.ps1'
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $scriptPath + '"'
    $process = Start-Process -FilePath $windowsPowerShell -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden
    if ($process.ExitCode -ne 0) { throw "Start shortcut script exited with code $($process.ExitCode). See $profile\OpenLabStock\Warehouse\logs." }
    if ($FirstStart) { $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $null }
    for ($attempt = 0; $attempt -lt 80; $attempt++) {
        try {
            $health = Invoke-RestMethod -Uri "$baseUrl/api/health" -Proxy $null -TimeoutSec 2
            if ($health.ok) { return }
        } catch {}
        Start-Sleep -Milliseconds 250
    }
    throw 'The installed OpenLabStock service did not become healthy.'
}

function Stop-OpenLabStock {
    $scriptPath = Join-Path $installPath 'Stop OpenLabStock.ps1'
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $scriptPath + '" -Quiet'
    $process = Start-Process -FilePath $windowsPowerShell -ArgumentList $arguments -Wait -PassThru -WindowStyle Hidden
    if ($process.ExitCode -ne 0) { throw "Stop script exited with code $($process.ExitCode)." }
}

function Invoke-AdminLogin {
    $script:session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
    $body = @{ username = 'warehouse-admin'; password = $password } | ConvertTo-Json -Compress
    $login = Invoke-RestMethod -Uri "$baseUrl/api/login" -Proxy $null -Method Post -ContentType 'application/json' `
        -Headers @{ Origin = $baseUrl } -Body $body -WebSession $session
    if ($login.user.username -ne 'warehouse-admin') { throw 'Local administrator login failed.' }
}

function Invoke-InventoryCommand([string]$Route, [hashtable]$Body) {
    return Invoke-RestMethod -Uri "$baseUrl/api/$Route" -Proxy $null -Method Post -ContentType 'application/json' `
        -Headers @{ Origin = $baseUrl } -Body ($Body | ConvertTo-Json -Depth 10 -Compress) -WebSession $session
}

try {
    Install-OpenLabStock
    $shortcuts = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\OpenLabStock'
    foreach ($shortcut in @('OpenLabStock.lnk', 'Stop OpenLabStock.lnk', 'Backup OpenLabStock.lnk')) {
        if (!(Test-Path -LiteralPath (Join-Path $shortcuts $shortcut) -PathType Leaf)) { throw "Missing Start menu shortcut: $shortcut." }
    }
    $uninstaller = Join-Path $installPath 'Uninstall.exe'
    if (!(Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'The installer did not create its uninstaller.' }

    $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $password
    Start-OpenLabStock -FirstStart
    Invoke-AdminLogin
    $material = (Invoke-InventoryCommand 'materials' @{
        name = 'Installer smoke fixture'; unit = 'box'; category = 'Test'; trackingMode = 'quantity'
    }).material
    Invoke-InventoryCommand 'transactions' @{
        type = 'in'; materialId = $material.id; quantity = 9; counterparty = 'Installer smoke supplier'
    } | Out-Null
    Stop-OpenLabStock

    Start-OpenLabStock
    Invoke-AdminLogin
    $snapshot = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -Proxy $null -WebSession $session
    if ($snapshot.transactionTotal -ne 1 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 9) {
        throw 'The installed database did not persist across service restart.'
    }
    Stop-OpenLabStock

    Install-OpenLabStock
    Start-OpenLabStock
    Invoke-AdminLogin
    $snapshot = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -Proxy $null -WebSession $session
    if ($snapshot.transactionTotal -ne 1 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 9) {
        throw 'Reinstall/upgrade did not preserve the local inventory database.'
    }
    Stop-OpenLabStock

    $backupLauncher = Join-Path $installPath 'launcher.mjs'
    & (Join-Path $installPath 'runtime\node.exe') $backupLauncher --backup
    if ($LASTEXITCODE -ne 0) { throw 'The installed backup command failed.' }
    $database = Join-Path $profile 'OpenLabStock\Warehouse\data\labstock.sqlite'
    $backupDirectory = Join-Path $profile 'OpenLabStock\Warehouse\backups'
    if (!(Test-Path -LiteralPath $database -PathType Leaf) -or !(Get-ChildItem -LiteralPath $backupDirectory -Filter '*.sqlite' -File)) {
        throw 'Expected local database and backup files before uninstall.'
    }

    $process = Start-Process -FilePath $uninstaller -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART') -Wait -PassThru -WindowStyle Hidden
    if ($process.ExitCode -ne 0) { throw "Uninstaller exited with code $($process.ExitCode)." }
    if (!(Test-Path -LiteralPath $database -PathType Leaf) -or !(Get-ChildItem -LiteralPath $backupDirectory -Filter '*.sqlite' -File)) {
        throw 'Uninstall removed local data or backups.'
    }

    Install-OpenLabStock
    Start-OpenLabStock
    Invoke-AdminLogin
    $snapshot = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -Proxy $null -WebSession $session
    if ($snapshot.transactionTotal -ne 1 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 9) {
        throw 'Reinstall after uninstall did not find the retained database.'
    }
    Stop-OpenLabStock
    $process = Start-Process -FilePath (Join-Path $installPath 'Uninstall.exe') `
        -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART') -Wait -PassThru -WindowStyle Hidden
    if ($process.ExitCode -ne 0) { throw "Final uninstall exited with code $($process.ExitCode)." }

    $success = $true
    Write-Output 'Verified Windows Setup.exe: per-user install, Start menu shortcuts, spaced install path, local service start/stop, inventory write, restart and reinstall persistence, backup, and data-safe uninstall.'
} finally {
    $env:LOCALAPPDATA = $profile
    if (Test-Path -LiteralPath (Join-Path $installPath 'Stop OpenLabStock.ps1')) {
        try { Stop-OpenLabStock } catch {}
    }
    $env:LOCALAPPDATA = $previousLocalAppData
    $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $previousInitialPassword
    $env:OPENLABSTOCK_NO_ERROR_DIALOG = $previousNoErrorDialog
    $env:OPENLABSTOCK_PORTABLE_PORT = $previousPortablePort
    $resolved = (Resolve-Path -LiteralPath $scratch.FullName).ProviderPath
    if ($success -and $resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolved) -like 'OpenLabStock-setup-smoke-*') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    } else {
        Write-Output "Installer smoke files retained for investigation: $resolved"
    }
}

[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Installer,
    [string]$PreviousInstaller
)

$ErrorActionPreference = 'Stop'
$setup = Get-Item -LiteralPath $Installer
$expectedHashPath = "$($setup.FullName).sha256"
if (!(Test-Path -LiteralPath $expectedHashPath -PathType Leaf)) { throw 'Installer SHA-256 file is missing.' }
$expectedHash = ((Get-Content -LiteralPath $expectedHashPath -Raw).Trim() -split '\s+')[0]
if ($expectedHash -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $setup.FullName).Hash -ne $expectedHash) {
    throw 'Installer SHA-256 mismatch.'
}
$setupNameMatch = [regex]::Match($setup.Name, '^OpenLabStock-Setup-windows-x64-(\d{8}-r[1-9]\d*)(-pilot)?\.exe$')
if (!$setupNameMatch.Success) {
    throw 'Expected a versioned OpenLabStock Windows x64 installer.'
}
$candidate = $setup
$candidateVersion = [version]$candidate.VersionInfo.ProductVersionRaw
$previous = $null
if ($PreviousInstaller) {
    $previous = Get-Item -LiteralPath $PreviousInstaller
    $previousHash = ((Get-Content -LiteralPath "$($previous.FullName).sha256" -Raw).Trim() -split '\s+')[0]
    if ($previous.Name -notmatch '^OpenLabStock-Setup-windows-x64-\d{8}-r[1-9]\d*(-pilot)?\.exe$' -or
        $previousHash -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $previous.FullName).Hash -ne $previousHash -or
        [version]$previous.VersionInfo.ProductVersionRaw -ge $candidateVersion) {
        throw 'Expected an older, checksum-verified OpenLabStock installer.'
    }
}

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
$scratch = New-Item -ItemType Directory -Path (Join-Path $tempRoot ('OpenLabStock-setup-smoke-' + [guid]::NewGuid().ToString('N')))
$installPath = Join-Path $scratch.FullName 'OpenLabStock 安装路径 with spaces'
$profile = Join-Path $scratch.FullName 'test local app data'
$previousLocalAppData = $env:LOCALAPPDATA
$previousInitialPassword = $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD
$previousNoErrorDialog = $env:OPENLABSTOCK_NO_ERROR_DIALOG
$previousPortablePort = $env:OPENLABSTOCK_PORTABLE_PORT
$previousNoBrowser = $env:OPENLABSTOCK_NO_BROWSER
$proxyVariables = @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy')
$previousProxyValues = @{}
foreach ($name in $proxyVariables) { $previousProxyValues[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
$registryPaths = @(
    'HKCU:\Software\OpenLabStock',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenLabStock'
)
$registrySnapshots = foreach ($path in $registryPaths) {
    if (!(Test-Path -LiteralPath $path)) {
        [pscustomobject]@{ Path = $path; Existed = $false; Values = @{} }
        continue
    }
    $key = Get-Item -LiteralPath $path
    $values = @{}
    foreach ($name in $key.GetValueNames()) {
        $values[$name] = [pscustomobject]@{
            Value = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            Kind = $key.GetValueKind($name).ToString()
        }
    }
    [pscustomobject]@{ Path = $path; Existed = $true; Values = $values }
}
$programsPath = [Environment]::GetFolderPath([Environment+SpecialFolder]::Programs)
$desktopPath = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
$shortcutPaths = @(
    (Join-Path $programsPath 'OpenLabStock\OpenLabStock.lnk'),
    (Join-Path $programsPath 'OpenLabStock\Stop OpenLabStock.lnk'),
    (Join-Path $programsPath 'OpenLabStock\Backup OpenLabStock.lnk'),
    (Join-Path $programsPath 'OpenLabStock\重置本机管理员密码.lnk'),
    (Join-Path $desktopPath 'OpenLabStock.lnk')
)
$shortcutBackupDirectory = New-Item -ItemType Directory -Path (Join-Path $scratch.FullName 'original-shortcuts')
$shortcutSnapshots = foreach ($path in $shortcutPaths) {
    $backup = Join-Path $shortcutBackupDirectory.FullName ([guid]::NewGuid().ToString('N') + '.lnk')
    $existed = Test-Path -LiteralPath $path -PathType Leaf
    if ($existed) { Copy-Item -LiteralPath $path -Destination $backup }
    [pscustomobject]@{ Path = $path; Existed = $existed; Backup = $backup }
}
$env:LOCALAPPDATA = $profile
$env:OPENLABSTOCK_NO_ERROR_DIALOG = '1'
$env:OPENLABSTOCK_NO_BROWSER = '1'
foreach ($name in $proxyVariables) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
$portProbe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$portProbe.Start()
$testPort = $portProbe.LocalEndpoint.Port
$portProbe.Stop()
$env:OPENLABSTOCK_PORTABLE_PORT = [string]$testPort
$baseUrl = "http://127.0.0.1:$testPort"
$password = [guid]::NewGuid().ToString('N')
$success = $false
$windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

function Assert-NoEdgeProfile([string]$Phase) {
    if (Test-Path -LiteralPath (Join-Path $profile 'Microsoft\Edge\User Data')) {
        throw "Edge opened during $Phase and created a profile in the smoke-test directory."
    }
}

function Wait-SmokeProcess($Process, [int]$TimeoutMs, [string]$Step) {
    if (!$Process.WaitForExit($TimeoutMs)) {
        $Process.Refresh()
        if (!$Process.HasExited) { Stop-Process -InputObject $Process -Force }
        throw "$Step did not finish within $($TimeoutMs / 1000) seconds."
    }
    return $Process.ExitCode
}

function Install-OpenLabStock {
    param($Setup = $candidate, [switch]$Upgrade)
    Write-Output "[smoke] launching installer $($Setup.Name)"
    if (!$Upgrade) {
        New-Item -Path 'HKCU:\Software\OpenLabStock' -Force | Out-Null
        Set-ItemProperty -LiteralPath 'HKCU:\Software\OpenLabStock' -Name InstallDir -Value $installPath
    }
    $registered = (Get-ItemProperty -LiteralPath 'HKCU:\Software\OpenLabStock' -Name InstallDir).InstallDir
    $scratchPrefix = (Resolve-Path -LiteralPath $scratch.FullName).ProviderPath.TrimEnd('\') + '\'
    if ($registered -ne $installPath -or ![IO.Path]::GetFullPath($registered).StartsWith($scratchPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Installer smoke refused to modify an installation outside its temporary directory.'
    }
    if ((Test-Path -LiteralPath $registered) -and ((Get-Item -LiteralPath $registered).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Installer smoke refused to modify a linked installation directory.'
    }
    $process = Start-Process -FilePath $Setup.FullName -ArgumentList '/S' -PassThru -WindowStyle Hidden
    if (!$process.WaitForExit(120000)) {
        $process.Refresh()
        if (!$process.HasExited) { Stop-Process -Id $process.Id -Force }
        throw 'NSIS installer did not finish within two minutes; the isolated smoke-test process was stopped.'
    }
    $process.Refresh()
    if ($process.ExitCode -ne 0) { throw "Installer exited with code $($process.ExitCode)." }
    $version = [version]$Setup.VersionInfo.ProductVersionRaw
    $expectedPackageVersion = '{0}.{1}.{2}-r{3}' -f $version.Major, $version.Minor, $version.Build, $version.Revision
    $packageVersion = (Get-Content -LiteralPath (Join-Path $installPath 'app\package.json') -Raw | ConvertFrom-Json).version
    if ($packageVersion -ne $expectedPackageVersion) { throw "Installer exited successfully but installed $packageVersion instead of $expectedPackageVersion." }
    if ($Setup.FullName -eq $candidate.FullName) {
        $icon = Join-Path $installPath 'OpenLabStock-v2.ico'
        $webIcon = Join-Path $installPath 'app\dist\favicon.ico'
        if ((Get-FileHash -LiteralPath $icon).Hash -ne (Get-FileHash -LiteralPath $webIcon).Hash) {
            throw 'Installed shortcut icon does not match the application.'
        }
        # MUI can override a plain NSIS Icon directive with its own artwork.
        Add-Type -AssemblyName System.Drawing
        foreach ($binary in @($Setup.FullName, (Join-Path $installPath 'Uninstall.exe'))) {
            $actual = [Drawing.Icon]::ExtractAssociatedIcon($binary)
            $expected = [Drawing.Icon]::new($icon, $actual.Size)
            $left = $actual.ToBitmap()
            $right = $expected.ToBitmap()
            try {
                for ($y = 0; $y -lt $right.Height; $y++) {
                    for ($x = 0; $x -lt $right.Width; $x++) {
                        if ($left.GetPixel($x, $y).ToArgb() -ne $right.GetPixel($x, $y).ToArgb()) {
                            throw "Unexpected executable icon: $binary"
                        }
                    }
                }
            } finally {
                $left.Dispose(); $right.Dispose(); $actual.Dispose(); $expected.Dispose()
            }
        }
        foreach ($shortcut in $shortcutPaths) {
            # Read Unicode StringData directly, including localized paths and arguments.
            $bytes = [IO.File]::ReadAllBytes($shortcut)
            if ([Text.Encoding]::Unicode.GetString($bytes) -notlike '*OpenLabStock-v2.ico*' -and
                [Text.Encoding]::Unicode.GetString($bytes, 1, $bytes.Length - 1) -notlike '*OpenLabStock-v2.ico*') {
                throw "Stale shortcut icon after installation: $shortcut"
            }
        }
    }
    Assert-NoEdgeProfile "silent installation of $expectedPackageVersion"
    Write-Output "[smoke] installer installed $packageVersion"
}

function Start-OpenLabStock([switch]$FirstStart, $ExpectedSetup = $candidate) {
    $legacyStart = $previous -and $ExpectedSetup.FullName -eq $previous.FullName
    if ($legacyStart) {
        # The previous wrapper may not forward --no-browser to its bundled launcher.
        $launcher = Join-Path $installPath 'launcher.mjs'
        Write-Output '[smoke] invoking the previous version launcher with --no-browser'
        $process = Start-Process -FilePath (Join-Path $installPath 'runtime\node.exe') `
            -ArgumentList ('"' + $launcher + '" --no-browser') -WorkingDirectory $installPath -PassThru -WindowStyle Hidden
    } else {
        $scriptPath = Join-Path $installPath 'Start OpenLabStock.ps1'
        $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $scriptPath + '" -NoBrowser'
        Write-Output '[smoke] invoking installed launcher script'
        $process = Start-Process -FilePath $windowsPowerShell -ArgumentList $arguments -PassThru -WindowStyle Hidden
        if (!$process.WaitForExit(30000)) {
            $process.Refresh()
            if (!$process.HasExited) { Stop-Process -Id $process.Id -Force }
            throw 'The installed launcher script did not return within 30 seconds.'
        }
        $process.Refresh()
        if ($process.ExitCode -ne 0) { throw "Start shortcut script exited with code $($process.ExitCode). See $profile\OpenLabStock\Warehouse\logs." }
        Write-Output '[smoke] launcher script returned'
    }
    if ($FirstStart) { $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $null }
    for ($attempt = 0; $attempt -lt 80; $attempt++) {
        if ($legacyStart -and $process.HasExited) { throw "Previous version launcher exited with code $($process.ExitCode)." }
        $health = $null
        try { $health = Invoke-RestMethod -Uri "$baseUrl/api/health" -NoProxy -ConnectionTimeoutSeconds 2 -OperationTimeoutSeconds 5 } catch {}
        if ($health.ok) {
            $version = [version]$ExpectedSetup.VersionInfo.ProductVersionRaw
            $expectedVersion = '{0}.{1}.{2}-r{3}' -f $version.Major, $version.Minor, $version.Build, $version.Revision
            if ($health.version -ne $expectedVersion) { throw "Expected service version $expectedVersion, found $($health.version)." }
            $provenancePath = Join-Path $installPath 'app\src\server\release-provenance.json'
            if (!$legacyStart) {
                if (!(Test-Path -LiteralPath $provenancePath -PathType Leaf)) { throw 'Installed app is missing its release provenance file.' }
                $provenance = Get-Content -LiteralPath $provenancePath -Raw | ConvertFrom-Json
                if ($health.build.appVersion -ne $provenance.appVersion -or $health.build.sourceCommit -ne $provenance.sourceCommit) {
                    throw 'Installed runtime build provenance does not match its embedded release metadata.'
                }
            }
            Assert-NoEdgeProfile "service startup of $expectedVersion"
            Write-Output "[smoke] service health check passed ($expectedVersion)"
            return
        }
        Start-Sleep -Milliseconds 250
    }
    throw 'The installed OpenLabStock service did not become healthy.'
}

function Stop-OpenLabStock {
    $scriptPath = Join-Path $installPath 'Stop OpenLabStock.ps1'
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $scriptPath + '" -Quiet'
    Write-Output '[smoke] requesting graceful service stop'
    $process = Start-Process -FilePath $windowsPowerShell -ArgumentList $arguments -PassThru -WindowStyle Hidden
    $exitCode = Wait-SmokeProcess $process 45000 'Stop script'
    if ($exitCode -ne 0) { throw "Stop script exited with code $exitCode." }
    Write-Output '[smoke] service stopped'
}

function Invoke-Uninstaller {
    # Like setup's upgrade path, run a copy outside the installed program tree.
    $target = Get-Item -LiteralPath $installPath
    if ($target.Parent.FullName -ne $scratch.FullName -or ($target.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Installer smoke refused to uninstall outside its temporary directory.'
    }
    $uninstallCopy = Join-Path $scratch.FullName 'smoke-uninstall.exe'
    Copy-Item -LiteralPath (Join-Path $installPath 'Uninstall.exe') -Destination $uninstallCopy
    try {
        # NSIS requires _?= last, with no quotes around the directory.
        $process = Start-Process -FilePath $uninstallCopy -ArgumentList "/S _?=$installPath" `
            -WorkingDirectory $scratch.FullName -PassThru -WindowStyle Hidden
        return (Wait-SmokeProcess $process 45000 'NSIS uninstaller')
    } finally {
        Remove-Item -LiteralPath $uninstallCopy -Force
    }
}

function Assert-Uninstalled([switch]$KeepUserFiles) {
    $exitCode = Invoke-Uninstaller
    if ($exitCode -ne 0) { throw "Uninstaller exited with code $exitCode." }
    foreach ($owned in @('Uninstall.exe', 'launcher.mjs', 'runtime\node.exe', 'app\server.mjs')) {
        if (Test-Path -LiteralPath (Join-Path $installPath $owned)) { throw "Uninstaller left $owned behind." }
    }
    if (!$KeepUserFiles -and (Test-Path -LiteralPath $installPath)) { throw 'Uninstaller left the program directory behind.' }
}

function Assert-UserFiles {
    foreach ($file in $userFiles) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf) -or [IO.File]::ReadAllText($file) -ne $sentinel) {
            throw 'Setup changed a file outside its own package.'
        }
    }
    Write-Output '[smoke] user files in the program directory and a nested folder are intact'
}

function Invoke-AdminLogin {
    Write-Output '[smoke] authenticating as local warehouse administrator'
    $script:session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
    $body = @{ username = 'warehouse-admin'; password = $password } | ConvertTo-Json -Compress
    $login = Invoke-RestMethod -Uri "$baseUrl/api/login" -NoProxy -Method Post -ContentType 'application/json' `
        -Headers @{ Origin = $baseUrl } -Body $body -WebSession $session -ConnectionTimeoutSeconds 3 -OperationTimeoutSeconds 15
    if ($login.user.username -ne 'warehouse-admin') { throw 'Local administrator login failed.' }
}

function Invoke-InventoryCommand([string]$Route, [hashtable]$Body) {
    return Invoke-RestMethod -Uri "$baseUrl/api/$Route" -NoProxy -Method Post -ContentType 'application/json' `
        -Headers @{ Origin = $baseUrl } -Body ($Body | ConvertTo-Json -Depth 10 -Compress) -WebSession $session `
        -ConnectionTimeoutSeconds 3 -OperationTimeoutSeconds 15
}

function Read-RecoveryShortcut([string]$Path) {
    # WScript.Shell may lose both the localized .lnk filename and Unicode arguments
    # on a Windows host with a different ANSI code page. Use the native wide interface.
    if (!('OpenLabStockSmoke.ShellLink' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace OpenLabStockSmoke {
    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkW {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length, IntPtr findData, uint flags);
        void GetIDList(out IntPtr idList);
        void SetIDList(IntPtr idList);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int length);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int length);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string path);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder arguments, int length);
    }

    public static class ShellLink {
        public static string[] Read(string path) {
            var link = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046")));
            try {
                ((IPersistFile)link).Load(path, 0);
                var native = (IShellLinkW)link;
                var target = new StringBuilder(260);
                var args = new StringBuilder(32768);
                native.GetPath(target, target.Capacity, IntPtr.Zero, 4);
                native.GetArguments(args, args.Capacity);
                return new[] { target.ToString(), args.ToString() };
            } finally {
                Marshal.ReleaseComObject(link);
            }
        }
    }
}
'@
    }
    return [OpenLabStockSmoke.ShellLink]::Read($Path)
}

try {
    $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $password
    $initialInstaller = if ($previous) { $previous } else { $candidate }
    Write-Output '[smoke] clean per-user install'
    Install-OpenLabStock -Setup $initialInstaller
    $shortcuts = Join-Path $programsPath 'OpenLabStock'
    foreach ($shortcut in @('OpenLabStock.lnk', 'Stop OpenLabStock.lnk', 'Backup OpenLabStock.lnk')) {
        if (!(Test-Path -LiteralPath (Join-Path $shortcuts $shortcut) -PathType Leaf)) { throw "Missing Start menu shortcut: $shortcut." }
    }
    $uninstaller = Join-Path $installPath 'Uninstall.exe'
    if (!(Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'The installer did not create its uninstaller.' }

    Write-Output '[smoke] first service startup'
    Start-OpenLabStock -FirstStart -ExpectedSetup $initialInstaller
    Invoke-AdminLogin
    Write-Output '[smoke] create stock and issue a transaction'
    $material = (Invoke-InventoryCommand 'materials' @{
        name = 'Installer smoke fixture'; unit = 'box'; category = 'Test'; trackingMode = 'quantity'
    }).material
    Invoke-InventoryCommand 'transactions' @{
        type = 'in'; materialId = $material.id; quantity = 9; counterparty = 'Installer smoke supplier'
    } | Out-Null
    Write-Output '[smoke] stop the initial service before candidate upgrade'
    Stop-OpenLabStock
    $sentinel = [guid]::NewGuid().ToString('N')
    $userFiles = @((Join-Path $installPath '个人备份.sqlite'), (Join-Path $installPath 'app\库存清单.csv'))
    foreach ($file in $userFiles) { [IO.File]::WriteAllText($file, $sentinel) }

    if ($previous) {
        Write-Output "[smoke] cross-version upgrade $($initialInstaller.Name) to $($candidate.Name)"
        Install-OpenLabStock -Setup $candidate -Upgrade
        Assert-UserFiles
        Start-OpenLabStock -ExpectedSetup $candidate
        Invoke-AdminLogin
        $snapshot = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $session -ConnectionTimeoutSeconds 3 -OperationTimeoutSeconds 15
        if ($snapshot.transactionTotal -ne 1 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 9) {
            throw 'Cross-version installer upgrade did not preserve the local inventory.'
        }
        Stop-OpenLabStock
    } else {
        Write-Output '[smoke] restart service after clean install'
        Start-OpenLabStock -ExpectedSetup $initialInstaller
        Invoke-AdminLogin
        $snapshot = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $session -ConnectionTimeoutSeconds 3 -OperationTimeoutSeconds 15
        if ($snapshot.transactionTotal -ne 1 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 9) {
            throw 'The installed database did not persist across service restart.'
        }
        Stop-OpenLabStock
    }

    Write-Output '[smoke] candidate reinstall while retaining SQLite data'
    Install-OpenLabStock -Setup $candidate -Upgrade
    Assert-UserFiles
    foreach ($shortcut in @('OpenLabStock.lnk', 'Stop OpenLabStock.lnk', 'Backup OpenLabStock.lnk')) {
        if (!(Test-Path -LiteralPath (Join-Path $shortcuts $shortcut) -PathType Leaf)) { throw "Missing shortcut after upgrade: $shortcut." }
    }
    $recoveryShortcut = Join-Path $shortcuts '重置本机管理员密码.lnk'
    if (!(Test-Path -LiteralPath $recoveryShortcut -PathType Leaf)) { throw 'Missing owner recovery Start menu shortcut.' }
    $recoveryTarget, $recoveryArguments = Read-RecoveryShortcut $recoveryShortcut
    $recoveryCommand = Join-Path $installPath 'Reset Password.cmd'
    $recoveryTarget = [Environment]::ExpandEnvironmentVariables($recoveryTarget)
    $windowsPath = [Environment]::GetFolderPath([Environment+SpecialFolder]::Windows).TrimEnd('\') + '\'
    $expectedRecoveryArguments = '/d /c ""{0}""' -f $recoveryCommand
    if (!$recoveryTarget -or !$recoveryTarget.StartsWith($windowsPath, [StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($recoveryTarget) -ne 'cmd.exe' -or $recoveryArguments -ne $expectedRecoveryArguments -or
        !(Test-Path -LiteralPath $recoveryTarget -PathType Leaf) -or
        !(Test-Path -LiteralPath $recoveryCommand -PathType Leaf)) {
        throw "Invalid recovery shortcut: target='$recoveryTarget', arguments='$recoveryArguments'."
    }
    Start-OpenLabStock -ExpectedSetup $candidate
    $launcherPidPath = Join-Path $profile 'OpenLabStock\Warehouse\launcher.pid'
    $firstLauncherPid = (Get-Content -LiteralPath $launcherPidPath -Raw).Trim()
    Write-Output '[smoke] start shortcut again while service is healthy'
    Start-OpenLabStock -ExpectedSetup $candidate
    if ((Get-Content -LiteralPath $launcherPidPath -Raw).Trim() -ne $firstLauncherPid) {
        throw 'A second start replaced the healthy launcher process instead of reusing it.'
    }
    Write-Output '[smoke] same launcher process remained active after a second start'
    Invoke-AdminLogin
    $snapshot = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $session -ConnectionTimeoutSeconds 3 -OperationTimeoutSeconds 15
    if ($snapshot.transactionTotal -ne 1 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 9) {
        throw 'Reinstall/upgrade did not preserve the local inventory database.'
    }
    Stop-OpenLabStock

    Write-Output '[smoke] create and verify a database backup'
    $backupLauncher = Join-Path $installPath 'launcher.mjs'
    & (Join-Path $installPath 'runtime\node.exe') $backupLauncher --backup
    if ($LASTEXITCODE -ne 0) { throw 'The installed backup command failed.' }
    $database = Join-Path $profile 'OpenLabStock\Warehouse\data\labstock.sqlite'
    $backupDirectory = Join-Path $profile 'OpenLabStock\Warehouse\backups'
    if (!(Test-Path -LiteralPath $database -PathType Leaf) -or !(Get-ChildItem -LiteralPath $backupDirectory -Filter '*.sqlite' -File)) {
        throw 'Expected local database and backup files before uninstall.'
    }

    Write-Output '[smoke] recover the local owner through the installed recovery command'
    $priorSession = $session
    # Execute the command line from the actual .lnk without re-quoting it in PowerShell.
    $resetCommand = [Diagnostics.ProcessStartInfo]::new($recoveryTarget, $recoveryArguments)
    $resetCommand.WorkingDirectory = $installPath
    $resetCommand.UseShellExecute = $false
    $resetCommand.CreateNoWindow = $true
    $resetCommand.RedirectStandardInput = $true
    $resetCommand.RedirectStandardOutput = $true
    $resetCommand.RedirectStandardError = $true
    $resetCommand.StandardOutputEncoding = [Text.Encoding]::UTF8
    $resetProcess = [Diagnostics.Process]::Start($resetCommand)
    try {
        $resetOutput = $resetProcess.StandardOutput.ReadToEndAsync()
        $resetError = $resetProcess.StandardError.ReadToEndAsync()
        $resetProcess.StandardInput.WriteLine('Y')
        $resetProcess.StandardInput.Close()
        $resetExit = Wait-SmokeProcess $resetProcess 45000 'Owner password recovery shortcut'
        $reset = $resetOutput.GetAwaiter().GetResult()
        $null = $resetError.GetAwaiter().GetResult()
    } finally {
        $resetProcess.Dispose()
    }
    $temporaryPassword = [regex]::Match($reset, '临时密码：([A-Za-z0-9]+)').Groups[1].Value
    if ($resetExit -ne 0 -or !$temporaryPassword) { throw 'Installed recovery did not produce a temporary password.' }
    if (@(Get-ChildItem -LiteralPath $backupDirectory -Filter '*.sqlite' -File).Count -lt 2) { throw 'Installed recovery did not preserve the previous backup and create a fresh one.' }
    Start-OpenLabStock -ExpectedSetup $candidate
    $stale = Invoke-WebRequest -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $priorSession -SkipHttpErrorCheck
    $oldLogin = Invoke-WebRequest -Uri "$baseUrl/api/login" -NoProxy -Method Post -ContentType 'application/json' -Headers @{ Origin = $baseUrl } -Body (@{username = 'warehouse-admin'; password = $password} | ConvertTo-Json) -SkipHttpErrorCheck
    if ($stale.StatusCode -ne 401 -or $oldLogin.StatusCode -ne 401) { throw 'Installed recovery left the old password or session usable.' }
    $password = $temporaryPassword
    Invoke-AdminLogin
    $snapshot = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $session -ConnectionTimeoutSeconds 3 -OperationTimeoutSeconds 15
    if ($snapshot.transactionTotal -ne 1 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 9) {
        throw 'Installed recovery changed inventory or history.'
    }
    Stop-OpenLabStock

    Write-Output '[smoke] verify silent uninstall refuses to stop an unrelated process'
    if (Test-Path -LiteralPath $launcherPidPath) { throw 'Expected the launcher to be stopped before testing refusal.' }
    Set-Content -LiteralPath $launcherPidPath -Value $PID
    try {
        if ((Invoke-Uninstaller) -ne 1) { throw 'Silent uninstall did not report the failed safe stop.' }
        if (!(Test-Path -LiteralPath $uninstaller -PathType Leaf) -or
            (Get-ItemProperty -LiteralPath 'HKCU:\Software\OpenLabStock' -Name InstallDir).InstallDir -ne $installPath) {
            throw 'Refused uninstall removed the program or its registration.'
        }
    } finally {
        Remove-Item -LiteralPath $launcherPidPath -Force
    }

    Write-Output '[smoke] uninstall without deleting database or backup'
    Assert-Uninstalled -KeepUserFiles
    Assert-UserFiles
    if (Test-Path -LiteralPath (Join-Path $shortcuts '重置本机管理员密码.lnk')) { throw 'Uninstall left the owner recovery shortcut behind.' }
    if (!(Test-Path -LiteralPath $database -PathType Leaf) -or !(Get-ChildItem -LiteralPath $backupDirectory -Filter '*.sqlite' -File)) {
        throw 'Uninstall removed local data or backups.'
    }

    Write-Output '[smoke] refuse fresh installation in a folder containing user files'
    New-Item -Path 'HKCU:\Software\OpenLabStock' -Force | Out-Null
    Set-ItemProperty -LiteralPath 'HKCU:\Software\OpenLabStock' -Name InstallDir -Value $installPath
    $refused = Start-Process -FilePath $candidate.FullName -ArgumentList '/S' -PassThru -WindowStyle Hidden
    if ((Wait-SmokeProcess $refused 120000 'Occupied folder check') -eq 0 -or (Test-Path -LiteralPath $uninstaller)) {
        throw 'Setup accepted a non-empty folder without an installed application.'
    }
    Assert-UserFiles
    $installPath = Join-Path $scratch.FullName 'OpenLabStock clean reinstall'
    Install-OpenLabStock
    Write-Output '[smoke] reinstall and verify retained inventory'
    Start-OpenLabStock
    Invoke-AdminLogin
    $snapshot = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $session -ConnectionTimeoutSeconds 3 -OperationTimeoutSeconds 15
    if ($snapshot.transactionTotal -ne 1 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 9) {
        throw 'Reinstall after uninstall did not find the retained database.'
    }
    Stop-OpenLabStock
    Assert-Uninstalled

    Assert-NoEdgeProfile 'the completed installer smoke test'
    $success = $true
} finally {
    $env:LOCALAPPDATA = $profile
    if (Test-Path -LiteralPath (Join-Path $installPath 'Stop OpenLabStock.ps1')) {
        try { Stop-OpenLabStock } catch {}
    }
    $env:LOCALAPPDATA = $previousLocalAppData
    $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $previousInitialPassword
    $env:OPENLABSTOCK_NO_ERROR_DIALOG = $previousNoErrorDialog
    $env:OPENLABSTOCK_PORTABLE_PORT = $previousPortablePort
    $env:OPENLABSTOCK_NO_BROWSER = $previousNoBrowser
    foreach ($name in $proxyVariables) { [Environment]::SetEnvironmentVariable($name, $previousProxyValues[$name], 'Process') }
    foreach ($snapshot in $registrySnapshots) {
        if (!$snapshot.Existed) {
            if (Test-Path -LiteralPath $snapshot.Path) { Remove-Item -LiteralPath $snapshot.Path -Recurse -Force }
            continue
        }
        New-Item -Path $snapshot.Path -Force | Out-Null
        $key = Get-Item -LiteralPath $snapshot.Path
        foreach ($name in $key.GetValueNames()) {
            if (!$snapshot.Values.ContainsKey($name)) { Remove-ItemProperty -LiteralPath $snapshot.Path -Name $name -ErrorAction SilentlyContinue }
        }
        foreach ($name in $snapshot.Values.Keys) {
            $entry = $snapshot.Values[$name]
            if ($name -eq '') {
                Set-Item -LiteralPath $snapshot.Path -Value $entry.Value
            } else {
                New-ItemProperty -LiteralPath $snapshot.Path -Name $name -Value $entry.Value -PropertyType $entry.Kind -Force | Out-Null
            }
        }
    }
    foreach ($snapshot in $shortcutSnapshots) {
        if ($snapshot.Existed) {
            New-Item -ItemType Directory -Path (Split-Path -Parent $snapshot.Path) -Force | Out-Null
            Copy-Item -LiteralPath $snapshot.Backup -Destination $snapshot.Path -Force
        } elseif (Test-Path -LiteralPath $snapshot.Path -PathType Leaf) {
            Remove-Item -LiteralPath $snapshot.Path -Force
        }
    }
    $resolved = (Resolve-Path -LiteralPath $scratch.FullName).ProviderPath
    if ($success -and $resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolved) -like 'OpenLabStock-setup-smoke-*') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    } else {
        Write-Output "Installer smoke files retained for investigation: $resolved"
    }
}
Write-Output 'Verified Windows Setup.exe: silent install and test startup without an Edge profile, Start menu shortcuts, service lifecycle, administrator login, inventory persistence, candidate reinstall and optional cross-version upgrade, backup, data-safe password recovery and uninstall, and cleanup.'

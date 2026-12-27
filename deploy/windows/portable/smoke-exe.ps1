#Requires -Version 7.4
param([Parameter(Mandatory)][string]$Executable, [string]$PreviousExecutable)
$ErrorActionPreference = 'Stop'
$exe = Get-Item -LiteralPath $Executable
if (!$IsWindows -or $exe.Name -cnotmatch '^OpenLabStock-Portable-windows-x64-(\d{8}-r\d+(?:-pilot)?)\.exe$') {
    throw 'Expected an OpenLabStock portable EXE on Windows.'
}
$hash = (Get-FileHash -LiteralPath $exe.FullName).Hash.ToLowerInvariant()
if ([IO.File]::ReadAllText("$($exe.FullName).sha256").Trim() -cne "$hash  $($exe.Name)") { throw "Bad checksum for $($exe.Name)." }
$reader = [IO.BinaryReader]::new($exe.OpenRead())
try {
    $reader.BaseStream.Position = 60
    $offset = $reader.ReadInt32()
    $reader.BaseStream.Position = $offset
    if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) { throw 'Expected x64 PE.' }
    $reader.BaseStream.Position = $offset + 92
    if ($reader.ReadUInt16() -ne 2) { throw 'Expected GUI subsystem.' }
} finally { $reader.Dispose() }

if ($PreviousExecutable) {
    $previous = Get-Item -LiteralPath $PreviousExecutable
    $previousHash = (Get-FileHash -LiteralPath $previous.FullName).Hash.ToLowerInvariant()
    if ($previous.Name -cnotmatch '^OpenLabStock-Portable-windows-x64-\d{8}-r\d+(-pilot)?\.exe$' -or
        [IO.File]::ReadAllText("$($previous.FullName).sha256").Trim() -cne "$previousHash  $($previous.Name)" -or
        $previous.VersionInfo.FileVersionRaw -ge $exe.VersionInfo.FileVersionRaw) { throw 'Expected a verified older portable EXE.' }
    # Only address buttons on the candidate child process within the isolated test profile.
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PortableTestDialog {
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr dialog, int id);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr window, int msg, IntPtr size, System.Text.StringBuilder text, uint flags, uint timeout, out IntPtr result);
    public static bool Click(System.Diagnostics.Process child, int button, string expected) {
        IntPtr dialog = child.MainWindowHandle;
        int pid;
        if (dialog == IntPtr.Zero || GetWindowThreadProcessId(dialog, out pid) == 0 || pid != child.Id) return false;
        IntPtr control = GetDlgItem(dialog, button);
        if (control == IntPtr.Zero) return false;
        var buffer = new System.Text.StringBuilder(512);
        IntPtr result, label = GetDlgItem(dialog, 65535);
        if (label == IntPtr.Zero || SendMessageTimeout(label, 13, (IntPtr)512, buffer, 2, 1000, out result) == IntPtr.Zero) return false;
        if (!buffer.ToString().Contains(expected)) throw new Exception("Unexpected prompt: " + buffer);
        return PostMessage(control, 0x00f5, IntPtr.Zero, IntPtr.Zero);
    }
}
'@
}
function Invoke-TestDialog($Child, [int]$Button) {
    $expected = if ($Button -eq 2) { '备份没有完成，未退出旧版' } else { '请先保存所有窗口中的登记' }
    $limit = [DateTime]::UtcNow.AddSeconds(25)
    do {
        $Child.Refresh()
        if ($Child.HasExited) { throw "Candidate exited before dialog $Button with code $($Child.ExitCode)." }
        if ([PortableTestDialog]::Click($Child, $Button, $expected)) { return }
        Start-Sleep -Milliseconds 120
    } while ([DateTime]::UtcNow -lt $limit)
    throw "Missing button $Button on $($Child.MainWindowTitle)."
}

$temp = [IO.Path]::GetTempPath()
$root = Join-Path $temp "ols-$([guid]::NewGuid().ToString('N').Substring(0,12))"
$folder = New-Item -ItemType Directory -Path (Join-Path $root '便携 测试')
$single = Join-Path $folder.FullName '库存.exe'
$profilePath = Join-Path $root 'profile'
$warehouse = Join-Path $profilePath 'OpenLabStock/Warehouse'
$password = [guid]::NewGuid().ToString('N')
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$base = "http://127.0.0.1:$port"
$listener.Stop()
$process = $null
function Start-PortableExe([switch]$Initialize, [switch]$Upgrade, [switch]$FailBackup) {
    $info = [Diagnostics.ProcessStartInfo]::new($single)
    $info.UseShellExecute = $false
    $info.WorkingDirectory = $folder.FullName
    $info.WindowStyle = 'Hidden'
    $info.Environment['LOCALAPPDATA'] = $profilePath
    $info.Environment['OPENLABSTOCK_PORTABLE_PORT'] = "$port"
    $info.Environment['OPENLABSTOCK_NO_BROWSER'] = '1'
    $info.Environment['OPENLABSTOCK_NO_ERROR_DIALOG'] = '1'
    if ($Upgrade) {
        $info.FileName = $exe.FullName
        $info.Environment.Remove('OPENLABSTOCK_NO_ERROR_DIALOG') | Out-Null
        if ($FailBackup) { $info.Environment['BACKUP_RETENTION_DAYS'] = 'invalid' }
    }
    $info.Environment.Remove('OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD') | Out-Null
    if ($Initialize) { $info.Environment['OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD'] = $password }
    return [Diagnostics.Process]::Start($info)
}
function Wait-Page([string]$Route) {
    $limit = [DateTime]::UtcNow.AddSeconds(50)
    do {
        if ($process.HasExited) { throw "EXE exited before $Route with code $($process.ExitCode)." }
        try {
            $page = Invoke-WebRequest -Uri "$base/$Route" -NoProxy -ConnectionTimeoutSeconds 1 -OperationTimeoutSeconds 3
            if ($page.StatusCode -eq 200 -and (Test-Path -LiteralPath "$warehouse/launcher.pid")) { return }
        } catch { }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $limit)
    throw "EXE did not serve $Route."
}
function Stop-PortableExe([switch]$Setup, [switch]$HoldRuntime) {
    $owner = [IO.File]::ReadAllText("$warehouse/launcher.pid")
    $held = $null
    try {
        if ($HoldRuntime) {
            $runtime = Get-Item "$profilePath/OpenLabStock/Run/*/runtime/node.exe"
            $held = [IO.File]::Open($runtime.FullName, 'Open', 'Read', 'ReadWrite')
        }
        [IO.File]::WriteAllText("$warehouse/stop.request", $owner)
        if ($held) {
            $limit = [DateTime]::UtcNow.AddSeconds(10)
            while ((Test-Path -LiteralPath "$warehouse/launcher.pid") -and [DateTime]::UtcNow -lt $limit) {
                Start-Sleep -Milliseconds 25
            }
            Start-Sleep -Milliseconds 490
        }
    } finally {
        if ($held) { $held.Dispose() }
    }
    if (!$process.WaitForExit(25000) -or $process.ExitCode -ne 0) { throw 'Portable EXE did not stop cleanly.' }
    if (!$Setup -and [IO.File]::ReadAllText("$warehouse/stop.complete") -ne $owner) { throw 'Missing graceful shutdown.' }
    if ((Test-Path "$warehouse/launcher.pid") -or (Get-ChildItem "$profilePath/OpenLabStock/Run" -Force)) { throw 'Runtime cleanup failed.' }
    $process.Dispose()
    $script:process = $null
}
function Invoke-CommandPost([string]$Route, [hashtable]$Body) {
    $argsPost = @{
        Uri = "$base/api/$Route"; Method = 'Post'; WebSession = $session; NoProxy = $true
        ContentType = 'application/json'; Headers = @{ Origin = $base }; Body = ($Body | ConvertTo-Json -Compress)
    }
    Invoke-RestMethod @argsPost -ConnectionTimeoutSeconds 3 -OperationTimeoutSeconds 15
}
try {
    $initial = if ($PreviousExecutable) { $previous } else { $exe }
    Copy-Item -LiteralPath $initial.FullName -Destination $single
    Write-Output '[EXE] First-use setup and cancellation'
    $process = Start-PortableExe
    Wait-Page 'setup'
    Stop-PortableExe -Setup
    Write-Output '[EXE] Local sign-in and duplicate launch'
    $process = Start-PortableExe -Initialize
    Wait-Page 'api/health'
    $owner = [IO.File]::ReadAllText("$warehouse/launcher.pid")
    $duplicate = Start-PortableExe
    try {
        if (!$duplicate.WaitForExit(15000) -or $duplicate.ExitCode -ne 0 -or $process.HasExited -or
            [IO.File]::ReadAllText("$warehouse/launcher.pid") -ne $owner) { throw 'Duplicate launch changed server.' }
    } finally { if (!$duplicate.HasExited) { $duplicate.Kill($true) }; $duplicate.Dispose() }
    $session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
    Invoke-CommandPost 'login' @{ username = 'warehouse-admin'; password = $password } | Out-Null
    $material = (Invoke-CommandPost 'materials' @{ name = 'EXE test'; unit = 'box'; category = 'Test'; trackingMode = 'quantity' }).material
    Invoke-CommandPost 'transactions' @{ type = 'in'; materialId = $material.id; quantity = 9; counterparty = 'Test' } | Out-Null
    if ($PreviousExecutable) {
        foreach ($step in 'cancel', 'backup-failure', 'upgrade') {
            Write-Output "[EXE] Running version handover: $step"
            $incoming = Start-PortableExe -Upgrade -FailBackup:($step -eq 'backup-failure')
            try {
                if ($step -eq 'cancel') { Invoke-TestDialog $incoming 7 }
                else { Invoke-TestDialog $incoming 6 }
                if ($step -eq 'backup-failure') { Invoke-TestDialog $incoming 2 }
                if ($step -ne 'upgrade') {
                    if (!$incoming.WaitForExit(15000) -or ($incoming.ExitCode -eq 0) -ne ($step -eq 'cancel') -or
                        $process.HasExited -or [IO.File]::ReadAllText("$warehouse/launcher.pid") -ne $owner) {
                        throw "Previous service interrupted by $step."
                    }
                    Wait-Page 'api/health'
                    continue
                }
                if (!$process.WaitForExit(30000)) { throw "Previous service did not exit: $($incoming.MainWindowTitle)." }
                $process.Dispose()
                $process = $incoming
                $incoming = $null
                Wait-Page 'api/health'
                if ([IO.File]::ReadAllText("$warehouse/launcher.pid") -eq $owner) { throw 'Launcher not replaced.' }
                $manifest = Get-ChildItem -LiteralPath "$warehouse/backups" -Filter '*.sqlite.json' |
                    Sort-Object LastWriteTime -Descending | Select-Object -First 1
                $data = Get-Content -LiteralPath $manifest.FullName -Raw | ConvertFrom-Json
                $backup = Join-Path "$warehouse/backups" $data.database
                if (!$data.foreignKeys -or $data.integrity -ne 'ok' -or (Get-FileHash -LiteralPath $backup).Hash -ne $data.sha256) {
                    throw 'Missing verified upgrade backup.'
                }
            } finally {
                if ($incoming) {
                    if (!$incoming.HasExited) { $incoming.Kill($true); $incoming.WaitForExit() }
                    $incoming.Dispose()
                }
            }
        }
    }
    Stop-PortableExe
    Write-Output '[EXE] Replace standalone file, check stock and saved credentials'
    Copy-Item -LiteralPath $exe.FullName -Destination $single -Force
    $process = Start-PortableExe
    Wait-Page 'api/health'
    $session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
    Invoke-CommandPost 'login' @{ username = 'warehouse-admin'; password = $password } | Out-Null
    $snapshot = Invoke-RestMethod "$base/api/bootstrap" -WebSession $session -NoProxy -OperationTimeoutSeconds 15
    if ($snapshot.transactionTotal -ne 1 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 9) { throw 'Lost inventory.' }
    Write-Output '[EXE] Release a temporary runtime lock during shutdown'
    Stop-PortableExe -HoldRuntime
    if (@(Get-ChildItem -LiteralPath $folder.FullName -Force).Count -ne 1) { throw 'Unexpected files beside EXE.' }
    Write-Output '[EXE] Occupied port'
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $port)
    $listener.Start()
    $process = Start-PortableExe
    if (!$process.WaitForExit(25000) -or $process.ExitCode -eq 0) { throw 'EXE accepted occupied port.' }
    Write-Output '[EXE] PASS'
} finally {
    $listener.Stop()
    if ($process) {
        if (!$process.HasExited) { $process.Kill($true); $process.WaitForExit() }
        $process.Dispose()
    }
    if ((Resolve-Path -LiteralPath $root).Path -eq $root -and [IO.Path]::GetRelativePath($temp, $root) -match '^ols-[a-f0-9]{12}$') {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}

[CmdletBinding()]
param([switch]$Quiet, [int]$TimeoutSeconds = 20)

$ErrorActionPreference = 'Stop'
$base = Join-Path $env:LOCALAPPDATA 'OpenLabStock\Warehouse'
$pidFile = Join-Path $base 'launcher.pid'
$stopFile = Join-Path $base 'stop.request'
$stopCompleteFile = Join-Path $base 'stop.complete'
$node = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'runtime\node.exe'))
$launcher = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'launcher.mjs'))

function Show-OpenLabStockError([string]$Message) {
    if ($Quiet) {
        [Console]::Error.WriteLine($Message)
        return
    }
    try {
        Add-Type -AssemblyName PresentationFramework
        [System.Windows.MessageBox]::Show($Message, 'OpenLabStock', 'OK', 'Error') | Out-Null
    } catch {
        Write-Error $Message
    }
}

try {
    if (!(Test-Path -LiteralPath $pidFile -PathType Leaf)) { exit 0 }
    $text = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    if ($text -notmatch '^\d+$') {
        Remove-Item -LiteralPath $pidFile -Force
        exit 0
    }

    $appProcess = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $text" -ErrorAction SilentlyContinue
    if ($null -eq $appProcess) {
        Remove-Item -LiteralPath $pidFile -Force
        exit 0
    }
    $matchesExecutable = [string]::Equals($appProcess.ExecutablePath, $node, [StringComparison]::OrdinalIgnoreCase)
    $matchesLauncher = $appProcess.CommandLine.IndexOf(('"' + $launcher + '"'), [StringComparison]::OrdinalIgnoreCase) -ge 0
    $matchesInstallation = $matchesExecutable -and $matchesLauncher
    if (!$matchesInstallation) {
        throw 'OpenLabStock is running from another folder. Close that copy before installing, upgrading, or uninstalling this one.'
    }

    Remove-Item -LiteralPath $stopCompleteFile -Force -ErrorAction SilentlyContinue
    [IO.File]::WriteAllText($stopFile, 'stop', [Text.UTF8Encoding]::new($false))
    for ($attempt = 0; $attempt -lt ($TimeoutSeconds * 4); $attempt++) {
        Start-Sleep -Milliseconds 250
        $appProcess = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $text" -ErrorAction SilentlyContinue
        if ($null -eq $appProcess) {
            $completedPid = if (Test-Path -LiteralPath $stopCompleteFile -PathType Leaf) { (Get-Content -LiteralPath $stopCompleteFile -Raw).Trim() } else { '' }
            if ($completedPid -ne $text) { throw 'OpenLabStock exited without confirming a safe database shutdown. Keep the database in place and inspect the launcher logs before retrying.' }
            exit 0
        }
    }
    throw 'OpenLabStock did not stop gracefully. Keep the database in place and try stopping it again.'
} catch {
    Show-OpenLabStockError $_.Exception.Message
    exit 1
}

param([switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$suppressBrowser = $NoBrowser -or $env:OPENLABSTOCK_NO_BROWSER -eq '1'
$base = Join-Path $env:LOCALAPPDATA 'OpenLabStock\Warehouse'
$node = Join-Path $PSScriptRoot 'runtime\node.exe'
$launcher = Join-Path $PSScriptRoot 'launcher.mjs'
$pidFile = Join-Path $base 'launcher.pid'
$port = 4388
if ($env:OPENLABSTOCK_PORTABLE_PORT) {
    if ($env:OPENLABSTOCK_PORTABLE_PORT -notmatch '^\d+$' -or [int]$env:OPENLABSTOCK_PORTABLE_PORT -lt 1 -or [int]$env:OPENLABSTOCK_PORTABLE_PORT -gt 65535) {
        throw 'OPENLABSTOCK_PORTABLE_PORT must be a valid TCP port.'
    }
    $port = [int]$env:OPENLABSTOCK_PORTABLE_PORT
}
$url = "http://127.0.0.1:$port/"

function Show-OpenLabStockError([string]$Message) {
    if ($env:OPENLABSTOCK_NO_ERROR_DIALOG -eq '1') {
        Write-Error $Message
        return
    }
    try {
        Add-Type -AssemblyName PresentationFramework
        [System.Windows.MessageBox]::Show($Message, 'OpenLabStock', 'OK', 'Error') | Out-Null
    } catch {
        Write-Error $Message
    }
}

function Find-InstalledProcess {
    if (!(Test-Path -LiteralPath $pidFile -PathType Leaf)) { return $null }
    $text = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    if ($text -notmatch '^\d+$') { return $null }
    $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $text" -ErrorAction SilentlyContinue
    if ($null -eq $process) { return $null }
    $expectedNode = [IO.Path]::GetFullPath($node)
    $expectedLauncher = [IO.Path]::GetFullPath($launcher)
    if (![string]::Equals($process.ExecutablePath, $expectedNode, [StringComparison]::OrdinalIgnoreCase)) { return $null }
    if ($process.CommandLine.IndexOf(('"' + $expectedLauncher + '"'), [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $null }
    return $process
}

function Test-InstalledServiceReady {
    try {
        $request = [Net.HttpWebRequest]::Create($url + 'api/health')
        $request.Method = 'GET'
        $request.Proxy = $null
        $request.Timeout = 500
        $response = $request.GetResponse()
        try {
            return $response.StatusCode -eq [Net.HttpStatusCode]::OK
        } finally {
            $response.Dispose()
        }
    } catch {
        if ($null -ne $_.Exception.Response) { $_.Exception.Response.Dispose() }
        return $false
    }
}

try {
    if (!(Test-Path -LiteralPath $node -PathType Leaf) -or !(Test-Path -LiteralPath $launcher -PathType Leaf)) {
        throw 'OpenLabStock installation files are incomplete. Run the installer again.'
    }

    $existing = Find-InstalledProcess
    if ($null -ne $existing) {
        if (!$suppressBrowser) {
            # During first setup or slow startup, the launcher owns the browser
            # action. Only reopen the home page for an already healthy service.
            $healthy = $false
            for ($attempt = 0; $attempt -lt 12; $attempt++) {
                if (Test-InstalledServiceReady) {
                    $healthy = $true
                    break
                }
                Start-Sleep -Milliseconds 250
            }
            if ($healthy) { Start-Process -FilePath ($url + 'launch') }
        }
        exit 0
    }

    New-Item -ItemType Directory -Path (Join-Path $base 'logs') -Force | Out-Null
    $stdout = Join-Path $base 'logs\launcher.stdout.log'
    $stderr = Join-Path $base 'logs\launcher.stderr.log'
    $launcherArguments = '"' + $launcher + '"'
    if ($suppressBrowser) { $launcherArguments += ' --no-browser' }
    $appProcess = Start-Process -FilePath $node -ArgumentList $launcherArguments `
        -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput $stdout `
        -RedirectStandardError $stderr -PassThru

    $ready = $false
    for ($attempt = 0; $attempt -lt 80; $attempt++) {
        $appProcess.Refresh()
        if ($appProcess.HasExited) {
            $detail = if (Test-Path -LiteralPath $stderr) { (Get-Content -LiteralPath $stderr -Raw).Trim() } else { '' }
            if ([string]::IsNullOrWhiteSpace($detail)) { $detail = 'OpenLabStock stopped during startup.' }
            throw $detail
        }

        $client = [Net.Sockets.TcpClient]::new()
        try {
            $pending = $client.BeginConnect('127.0.0.1', $port, $null, $null)
            if ($pending.AsyncWaitHandle.WaitOne(300)) {
                $client.EndConnect($pending)
                $ready = $true
                break
            }
        } catch {
            # The local service may still be starting.
        } finally {
            $client.Dispose()
        }
        Start-Sleep -Milliseconds 250
    }
    if (!$ready) { throw "OpenLabStock did not respond on 127.0.0.1:$port. Check the launcher log under LocalAppData." }
} catch {
    Show-OpenLabStockError ($_.Exception.Message + "`n`nLogs: " + (Join-Path $base 'logs'))
    exit 1
}

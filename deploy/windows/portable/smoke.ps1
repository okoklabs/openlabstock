[CmdletBinding()]
param([Parameter(Mandatory)][string]$Archive, [switch]$CheckBrowserCamera, [string]$PreviousArchive)

$ErrorActionPreference = 'Stop'
function Get-VerifiedZip([string]$Path) {
    $zip = Get-Item -LiteralPath $Path
    $expectedHash = ((Get-Content -LiteralPath "$($zip.FullName).sha256" -Raw).Trim() -split '\s+')[0]
    if ($expectedHash -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $zip.FullName).Hash -ne $expectedHash) {
        throw "Portable ZIP SHA-256 mismatch: $($zip.Name)"
    }
    return $zip
}
$candidate = Get-VerifiedZip $Archive
$previous = if ($PreviousArchive) { Get-VerifiedZip $PreviousArchive }

$scratch = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('OpenLabStock ' + [char]0x5e93 + ' ' + [guid]::NewGuid().ToString('N')))
$previousProfile = $env:LOCALAPPDATA
$previousInitialPassword = $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD
$previousPort = $env:OPENLABSTOCK_PORTABLE_PORT
$previousSourceCommit = $env:OPENLABSTOCK_SOURCE_COMMIT
$previousBrowserPath = $env:PLAYWRIGHT_BROWSERS_PATH
$portProbe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$portProbe.Start()
$testPort = $portProbe.LocalEndpoint.Port
$portProbe.Stop()
$service = $null
$result = $false
$baseUrl = "http://127.0.0.1:$testPort"
$password = [guid]::NewGuid().ToString('N')

function Start-Portable {
    param([switch]$Warehouse)
    $stdout = Join-Path $scratch.FullName 'stdout.log'
    $stderr = Join-Path $scratch.FullName 'stderr.log'
    $launchArgs = @('launcher.mjs', '--no-browser')
    if ($Warehouse) { $launchArgs += '--warehouse' }
    $script:service = Start-Process -FilePath $runtime -ArgumentList $launchArgs `
        -WorkingDirectory $root.FullName -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        if ($script:service.HasExited) { throw "Portable launcher exited. $(Get-Content -LiteralPath $stderr -Raw)" }
        $health = $null
        try {
            $health = Invoke-RestMethod -Uri "$baseUrl/api/health" -NoProxy -OperationTimeoutSeconds 1 -ConnectionTimeoutSeconds 1
        } catch {}
        if ($health.ok -and (Select-String -LiteralPath $stdout -SimpleMatch "$baseUrl/launch" -Quiet)) {
            if ($health.build.appVersion -ne $releaseProvenance.appVersion -or $health.build.sourceCommit -ne $releaseProvenance.sourceCommit) {
                throw 'Portable runtime build provenance does not match its embedded release metadata.'
            }
            return
        }
        Start-Sleep -Milliseconds 200
    }
    throw 'Portable application did not start.'
}

function Assert-StartupPage([string]$Expected) {
    $result = Invoke-WebRequest -Uri "$baseUrl/launch" -NoProxy
    if ($result.BaseResponse.RequestMessage.RequestUri.PathAndQuery -ne $Expected) {
        throw "The Windows launcher did not open $Expected."
    }
}

function Stop-Portable {
    if ($null -ne $script:service -and !$script:service.HasExited) {
        Stop-Process -InputObject $script:service
        $script:service.WaitForExit()
    }
    $script:service = $null
}

function Open-AdminSession {
    $publicSettings = Invoke-RestMethod -Uri "$baseUrl/api/public-settings" -NoProxy
    if ($publicSettings.settings.loginUsername -ne 'warehouse-admin') { throw 'Portable login page did not advertise its administrator username.' }
    $wrongUsername = Invoke-WebRequest -Uri "$baseUrl/api/login" -NoProxy -Method Post -ContentType 'application/json' `
        -Headers @{ Origin = $baseUrl } -Body (@{username = 'admin'; password = $password} | ConvertTo-Json) -SkipHttpErrorCheck
    if ($wrongUsername.StatusCode -ne 401) { throw 'The generic admin username unexpectedly authenticated on a portable instance.' }
    $login = Invoke-RestMethod -Uri "$baseUrl/api/login" -NoProxy -Method Post -ContentType 'application/json' `
        -Headers @{ Origin = $baseUrl } -Body (@{username = 'warehouse-admin'; password = $password} | ConvertTo-Json) -SessionVariable admin
    if ($login.user.username -ne 'warehouse-admin') { throw 'Portable admin login failed.' }
    return $admin
}

function Send-InventoryCommand($route, $body, $session) {
    return Invoke-RestMethod -Uri "$baseUrl/api/$route" -NoProxy -Method Post -ContentType 'application/json' `
        -Headers @{ Origin = $baseUrl } -Body ($body | ConvertTo-Json) -WebSession $session
}

function Select-Portable($zip, [string]$slot) {
    $directory = Join-Path $scratch.FullName $slot
    if (!(Test-Path -LiteralPath $directory)) {
        Expand-Archive -LiteralPath $zip.FullName -DestinationPath $directory
    }
    $script:root = Get-Item -LiteralPath (Join-Path $directory $zip.BaseName)
    $script:releaseProvenance = Get-Content -LiteralPath (Join-Path $root.FullName 'app\src\server\release-provenance.json') -Raw | ConvertFrom-Json
    $script:runtime = Join-Path $root.FullName 'runtime/node.exe'
    $script:resetCommand = Join-Path $root.FullName 'Reset Password.cmd'
    if (!(Test-Path -LiteralPath $resetCommand -PathType Leaf)) { throw 'Missing Windows password recovery command.' }
}

try {
    Select-Portable $candidate 'candidate'
    if ($previous) {
        $candidateVersion = $releaseProvenance.appVersion
        Select-Portable $previous 'previous'
        $previousVersion = $releaseProvenance.appVersion
        $versions = Join-Path $PSScriptRoot '../../../scripts/release-version.mjs'
        & node --input-type=module -e "import {pathToFileURL} from 'node:url'; const {compareReleaseVersions} = await import(pathToFileURL(process.argv[1])); if (compareReleaseVersions(process.argv[2], process.argv[3]) !== -1) process.exit(1)" $versions $previousVersion $candidateVersion
        if ($LASTEXITCODE -ne 0) { throw 'Expected a strictly older portable baseline.' }
    }
    $env:LOCALAPPDATA = Join-Path $scratch.FullName 'profile'
    $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $password
    $env:OPENLABSTOCK_PORTABLE_PORT = [string]$testPort
    $env:OPENLABSTOCK_SOURCE_COMMIT = $null
    $missingProfile = ('' | & $resetCommand 2>&1) -join [Environment]::NewLine
    if ($LASTEXITCODE -eq 0 -or $missingProfile -notmatch '没有已初始化') { throw 'Recovery must reject an uninitialized Windows profile.' }
    Start-Portable
    $session = Open-AdminSession
    $material = (Send-InventoryCommand -route 'materials' -session $session -body @{
        name = 'Portable check fixture'; unit = 'box'; category = 'Test'; trackingMode = 'quantity'
    }).material
    Send-InventoryCommand -route 'transactions' -session $session -body @{
        type = 'in'; materialId = $material.id; quantity = 7; counterparty = 'Portable check supplier'
    } | Out-Null
    $defaultTerminal = Invoke-WebRequest -Uri "$baseUrl/warehouse/" -NoProxy -SkipHttpErrorCheck
    if ($defaultTerminal.StatusCode -ne 200) { throw 'Shared registration should be available without pairing.' }
    Assert-StartupPage '/'
    Send-InventoryCommand -route 'admin/startup' -session $session -body @{ page = 'warehouse' } | Out-Null
    Assert-StartupPage '/warehouse/?handoff=1'
    Stop-Portable
    Start-Portable -Warehouse
    $session = Open-AdminSession
    $terminal = Invoke-WebRequest -Uri "$baseUrl/warehouse/" -NoProxy
    if ($terminal.StatusCode -ne 200) { throw 'The packaged warehouse page did not load.' }
    $members = (Invoke-RestMethod -Uri "$baseUrl/api/warehouse/members" -NoProxy -WebSession $session).members
    $adminId = ($members | Where-Object username -eq 'warehouse-admin').id
    $badge = Send-InventoryCommand -route 'warehouse/badge' -session $session -body @{ action = 'view' }
    if ($badge.badgeStatus -ne 'active' -or $badge.code -notmatch '^OLS1[A-F0-9]{32}$') { throw 'Portable terminal could not generate the signed-in member code.' }
    $reopenedBadge = Send-InventoryCommand -route 'warehouse/badge' -session $session -body @{ action = 'view' }
    if ($reopenedBadge.code -cne $badge.code) { throw 'Portable terminal did not retain the personal QR code.' }
    $cardNumber = '00008102'
    $card = Send-InventoryCommand -route 'warehouse/card' -session $session -body @{ userId = $adminId; action = 'bind'; card = $cardNumber }
    if (!$card.cardBound) { throw 'Portable terminal did not bind the card.' }
    $identity = Invoke-RestMethod -Uri "$baseUrl/api/warehouse/identify" -NoProxy -Method Post -ContentType 'application/json' `
        -Headers @{ Origin = $baseUrl } -Body (@{ code = $cardNumber } | ConvertTo-Json) -SessionVariable operator
    $terminalHeaders = @{ Origin = $baseUrl; 'X-Warehouse-Session' = $identity.sessionId }
    $oldLabel = [Uri]::EscapeDataString("https://previous.example.test/?material=$($material.id)")
    $found = Invoke-RestMethod -Uri "$baseUrl/api/warehouse/items?code=$oldLabel" -NoProxy -Headers $terminalHeaders -WebSession $operator
    if ($found.items.Count -ne 1 -or $found.items[0].id -ne $material.id) { throw 'Portable terminal could not resolve the old label.' }
    $batch = @{
        requestId = [guid]::NewGuid().ToString(); type = 'out'; counterparty = 'Portable check room'; note = ''
        lines = @(@{ id = $material.id; kind = 'material'; quantity = 2 })
    } | ConvertTo-Json -Depth 4
    $post = @{ Uri = "$baseUrl/api/warehouse/register"; NoProxy = $true; Method = 'Post'; ContentType = 'application/json'; Headers = $terminalHeaders; WebSession = $operator; Body = $batch }
    $receipt = Invoke-RestMethod @post
    $retry = Invoke-RestMethod @post
    if ($receipt.count -ne 1 -or $retry.transactionIds[0] -ne $receipt.transactionIds[0]) { throw 'Portable terminal retry did not return the same receipt.' }
    Stop-Portable
    $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $null
    if ($previous) {
        Select-Portable $candidate 'candidate'
    }
    Start-Portable
    $session = Open-AdminSession
    $snapshot = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $session
    $selection = Invoke-RestMethod -Uri "$baseUrl/api/warehouse-sync/settings" -NoProxy -WebSession $session
    if ($selection.workspace -or $selection.canInitialize) { throw 'Expected an existing inventory without a switch.' }
    if (Test-Path (Join-Path $env:LOCALAPPDATA 'OpenLabStock/Warehouse/connected')) { throw 'Unexpected secondary inventory.' }
    Assert-StartupPage '/warehouse/?handoff=1'
    Send-InventoryCommand -route 'admin/startup' -session $session -body @{ page = 'workbench' } | Out-Null
    Assert-StartupPage '/'
    if ($snapshot.transactionTotal -ne 2 -or ($snapshot.materials | Where-Object id -eq $material.id).quantity -ne 5) {
        throw 'Portable database failed the restart check.'
    }
    if ($previousVersion) {
        $currentBadge = Send-InventoryCommand -route 'warehouse/badge' -session $session -body @{ action = 'view' }
        if ($currentBadge.code -cne $badge.code -or $receipt.transactionIds[0] -notin $snapshot.transactions.id) {
            throw 'Portable upgrade lost the badge or replaced the original transaction.'
        }
        Write-Output "Verified portable upgrade $previousVersion -> $candidateVersion, retained original badge, two transactions and quantity 5."
    }

    & $runtime (Join-Path $root.FullName 'launcher.mjs') --backup
    if ($LASTEXITCODE -ne 0) { throw 'Portable backup failed.' }
    $backups = Join-Path $env:LOCALAPPDATA 'OpenLabStock/Warehouse/backups'
    $backup = @(Get-ChildItem -LiteralPath $backups -Filter '*.sqlite' -File)
    if ($backup.Count -ne 1) { throw 'Expected one SQLite backup.' }
    $manifest = Get-Content -LiteralPath "$($backup[0].FullName).json" -Raw | ConvertFrom-Json
    if ($manifest.integrity -ne 'ok' -or !$manifest.foreignKeys -or $manifest.sha256 -ne (Get-FileHash -LiteralPath $backup[0].FullName).Hash) {
        throw 'Portable backup verification failed.'
    }

    Stop-Portable
    $env:LOCALAPPDATA = Join-Path $scratch.FullName 'restored-profile'
    $restoreData = New-Item -ItemType Directory -Path (Join-Path $env:LOCALAPPDATA 'OpenLabStock/Warehouse/data')
    Copy-Item -LiteralPath $backup[0].FullName -Destination (Join-Path $restoreData.FullName 'labstock.sqlite')
    Start-Portable -Warehouse
    $session = Open-AdminSession
    $restored = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $session
    if ($restored.transactionTotal -ne 2 -or ($restored.materials | Where-Object id -eq $material.id).quantity -ne 5) {
        throw 'Portable backup did not restore the expected inventory and records.'
    }
    $restoredIdentity = Send-InventoryCommand -route 'warehouse/identify' -session $session -body @{ code = $cardNumber }
    if (!$restoredIdentity.sessionId -or $restoredIdentity.name -ne $identity.name) { throw 'Portable backup did not restore the card binding.' }
    $cancelRunning = ('N' | & $resetCommand 2>&1) -join [Environment]::NewLine
    if ($LASTEXITCODE -ne 0 -or $cancelRunning -notmatch '已取消' -or $service.HasExited) { throw 'Cancelled recovery stopped a running application.' }
    for ($attempt = 0; $attempt -lt 50; $attempt++) {
        $status = Invoke-RestMethod -Uri "$baseUrl/api/admin/maintenance-status?scope=automatic-backup" -NoProxy -WebSession $session
        if (!$status.automaticBackup.running -and $status.automaticBackup.status -eq 'ok') { break }
        Start-Sleep -Milliseconds 200
    }
    if ($status.automaticBackup.status -ne 'ok') { throw 'Restored ledger automatic backup failed.' }
    Stop-Portable
    $cancel = ('N' | & $resetCommand 2>&1) -join [Environment]::NewLine
    if ($LASTEXITCODE -ne 0 -or $cancel -notmatch '已取消') { throw 'Recovery did not cancel safely.' }
    $recoveryBackups = Join-Path $env:LOCALAPPDATA 'OpenLabStock/Warehouse/backups'
    $automatic = Join-Path $recoveryBackups 'automatic'
    $manifests = @(Get-ChildItem -LiteralPath $automatic -Filter '*.sqlite.json' -File)
    if ($manifests.Count -ne 1) { throw 'Expected one automatic backup on first launch of the restored database.' }
    $verified = Get-Content -LiteralPath $manifests[0].FullName -Raw | ConvertFrom-Json
    if ($verified.sha256 -ne (Get-FileHash -LiteralPath (Join-Path $automatic $verified.database)).Hash) {
        throw 'Automatic backup differs from its manifest.'
    }
    # Preserve the automatic snapshot while simulating an unwritable destination in the isolated test profile.
    $savedBackups = Join-Path $scratch.FullName 'saved-test-backups'
    if (!(Resolve-Path -LiteralPath $recoveryBackups).ProviderPath.StartsWith($scratch.FullName + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Unexpected backup test path.'
    }
    Move-Item -LiteralPath $recoveryBackups -Destination $savedBackups
    New-Item -Path $recoveryBackups -ItemType File | Out-Null
    $failedBackup = ('Y' | & $resetCommand 2>&1) -join [Environment]::NewLine
    if ($LASTEXITCODE -eq 0 -or $failedBackup -notmatch '未重置密码' -or $failedBackup -match '临时密码：') { throw 'Recovery must not reset the password when backups fail.' }
    Remove-Item -LiteralPath $recoveryBackups
    Move-Item -LiteralPath $savedBackups -Destination $recoveryBackups
    Start-Portable
    $previousSession = Open-AdminSession
    $recovery = ('Y' | & $resetCommand 2>&1) -join [Environment]::NewLine
    $resetExit = $LASTEXITCODE
    if (!$service.WaitForExit(5000) -or $service.ExitCode -ne 0 -or $recovery -notmatch '正在安全停止') { throw 'Recovery did not shut the application down cleanly.' }
    $temporaryPassword = [regex]::Match($recovery, '临时密码：([A-Za-z0-9]+)').Groups[1].Value
    if ($resetExit -ne 0 -or !$temporaryPassword -or $recovery -notmatch '登录账号：warehouse-admin') { throw 'Packaged password recovery did not produce credentials.' }
    $recoveryBackup = @(Get-ChildItem -LiteralPath $recoveryBackups -Filter '*.sqlite' -File)
    if ($recoveryBackup.Count -ne 1) { throw 'Expected one pre-recovery backup.' }
    $recoveryManifest = Get-Content -LiteralPath "$($recoveryBackup[0].FullName).json" -Raw | ConvertFrom-Json
    if ($recoveryManifest.integrity -ne 'ok' -or $recoveryManifest.sha256 -ne (Get-FileHash -LiteralPath $recoveryBackup[0].FullName).Hash) { throw 'Recovery backup verification failed.' }
    Start-Portable
    $staleSession = Invoke-WebRequest -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $previousSession -SkipHttpErrorCheck
    $oldLogin = Invoke-WebRequest -Uri "$baseUrl/api/login" -NoProxy -Method Post -ContentType 'application/json' -Headers @{ Origin = $baseUrl } -Body (@{username = 'warehouse-admin'; password = $password} | ConvertTo-Json) -SkipHttpErrorCheck
    if ($staleSession.StatusCode -ne 401 -or $oldLogin.StatusCode -ne 401) { throw 'Recovery left the old password or session usable.' }
    $password = $temporaryPassword
    $session = Open-AdminSession
    $recovered = Invoke-RestMethod -Uri "$baseUrl/api/bootstrap" -NoProxy -WebSession $session
    if ($recovered.transactionTotal -ne 2 -or ($recovered.materials | Where-Object id -eq $material.id).quantity -ne 5) { throw 'Password recovery changed inventory or history.' }
    if ($CheckBrowserCamera) {
        Stop-Portable
        Start-Portable -Warehouse
        if (!$previousBrowserPath) { $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $previousProfile 'ms-playwright' }
        $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $password
        & node (Join-Path $PSScriptRoot '../../../tests/e2e/portable-camera-check.mjs') $baseUrl $material.id $cardNumber $restoredIdentity.name
        if ($LASTEXITCODE -ne 0) { throw 'Portable browser camera check failed.' }
    }
    $result = $true
    Write-Output 'Verified Windows portable ZIP: startup, card binding, warehouse registration, deduplication, restart, backup and restore, and data-safe owner password recovery.'
} finally {
    Stop-Portable
    $env:LOCALAPPDATA = $previousProfile
    $env:OPENLABSTOCK_PORTABLE_INITIAL_PASSWORD = $previousInitialPassword
    $env:OPENLABSTOCK_PORTABLE_PORT = $previousPort
    $env:OPENLABSTOCK_SOURCE_COMMIT = $previousSourceCommit
    $env:PLAYWRIGHT_BROWSERS_PATH = $previousBrowserPath
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    $target = (Resolve-Path -LiteralPath $scratch.FullName).ProviderPath
    if ($result -and $target.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $target) -like 'OpenLabStock *') {
        Remove-Item -LiteralPath $target -Recurse -Force
    }
}

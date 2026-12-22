[CmdletBinding(DefaultParameterSetName = 'Release')]
param(
    [Parameter(Mandatory)][string]$ReleaseArchive,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ReleaseSha256,
    [Parameter(Mandatory, ParameterSetName = 'Release')][ValidatePattern('^[a-f0-9]{40}$')][string]$SourceCommit,
    [Parameter(Mandatory, ParameterSetName = 'Candidate')][ValidatePattern('^[a-f0-9]{64}$')][string]$LocalSourceSha256,
    [Parameter(Mandatory)][string]$NodeArchive,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$NodeSha256,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $ReleaseArchive).ProviderPath
$node = (Resolve-Path -LiteralPath $NodeArchive).ProviderPath
$destination = (Resolve-Path -LiteralPath $OutputDirectory).ProviderPath
if ((Split-Path -Leaf $source) -notmatch '^OpenLabStock-production-(\d{8}-r[1-9]\d*)\.tar\.gz$') {
    throw 'Expected a versioned OpenLabStock production archive.'
}
$tag = $Matches[1]
if ((Split-Path -Leaf $node) -notmatch '^node-(v\d+\.\d+\.\d+)-win-x64\.zip$') { throw 'Expected a Node.js Windows x64 ZIP.' }
$nodeVersion = $Matches[1]
if ((Get-FileHash -LiteralPath $source).Hash -ne $ReleaseSha256) { throw 'Production archive SHA-256 mismatch.' }
if ((Get-FileHash -LiteralPath $node).Hash -ne $NodeSha256) { throw 'Node.js archive SHA-256 mismatch.' }

$name = "OpenLabStock-windows-x64-portable-$tag"
$sourceLabel = "Source: https://github.com/okoklabs/openlabstock/tree/$SourceCommit"
if ($PSCmdlet.ParameterSetName -eq 'Candidate') {
    $name += '-pilot'
    $sourceLabel = "Source: local pilot workspace (SHA-256 $LocalSourceSha256)"
}
$zip = Join-Path $destination "$name.zip"
$checksum = "$zip.sha256"
if ((Test-Path -LiteralPath $zip) -or (Test-Path -LiteralPath $checksum)) { throw "An artifact already exists at $zip." }

$scratch = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("openlabstock-portable-" + [guid]::NewGuid()))
$stage = New-Item -ItemType Directory -Path (Join-Path $scratch.FullName $name)
$app = New-Item -ItemType Directory -Path (Join-Path $stage.FullName 'app')
$runtime = New-Item -ItemType Directory -Path (Join-Path $stage.FullName 'runtime')

$entries = & tar.exe -tzf $source
if ($LASTEXITCODE -ne 0) { throw 'Could not read the OpenLabStock archive.' }
if ($entries | Where-Object { $_ -match '(^[/\\]|:|(^|[/\\])\.\.([/\\]|$)|\.(sqlite[-\w]*|db)([\\/]|$)|(^|/)\.env$|^data/)' }) {
    throw 'Unexpected path in the OpenLabStock archive.'
}
$longEntries = & tar.exe -tvzf $source
if ($LASTEXITCODE -ne 0 -or ($longEntries | Where-Object { $_ -notmatch '^[-d]' -or $_ -match ' link to ' })) {
    throw 'Only regular files and directories are allowed in the OpenLabStock archive.'
}
& tar.exe -xzf $source -C $app.FullName
if ($LASTEXITCODE -ne 0) { throw 'Could not extract the OpenLabStock archive.' }
foreach ($required in @('server.mjs', 'dist/index.html', 'scripts/backup.mjs', 'package.json', 'src/server/release-provenance.json', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md')) {
    if (!(Test-Path -LiteralPath (Join-Path $app.FullName $required) -PathType Leaf)) { throw "Missing $required." }
}
$packageMetadata = Get-Content -LiteralPath (Join-Path $app.FullName 'package.json') -Raw | ConvertFrom-Json
$releaseProvenance = Get-Content -LiteralPath (Join-Path $app.FullName 'src/server/release-provenance.json') -Raw | ConvertFrom-Json
if ($releaseProvenance.appVersion -ne $packageMetadata.version) {
    throw 'Production archive runtime version does not match package.json.'
}
if ($PSCmdlet.ParameterSetName -eq 'Release' -and $releaseProvenance.sourceCommit -ne $SourceCommit) {
    throw 'Production archive source commit does not match the tagged GitHub commit.'
}

$nodeStage = Join-Path $scratch.FullName 'node'
Expand-Archive -LiteralPath $node -DestinationPath $nodeStage
foreach ($entry in @('node.exe', 'LICENSE')) {
    Copy-Item -LiteralPath (Join-Path $nodeStage "node-$nodeVersion-win-x64/$entry") -Destination $runtime.FullName
}
$observedVersion = & (Join-Path $runtime.FullName 'node.exe') --version
if ($LASTEXITCODE -ne 0 -or $observedVersion -ne $nodeVersion) { throw 'Unexpected Node.js executable version.' }

foreach ($entry in @('launcher.mjs', 'Start OpenLabStock.cmd', 'Backup OpenLabStock.cmd', 'Reset Password.cmd', 'README.txt')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $entry) -Destination $stage.FullName
}
$stamp = @(
    "OpenLabStock: $tag"
    $sourceLabel
    "Production archive SHA-256: $ReleaseSha256"
    "Node.js: $nodeVersion (Windows x64)"
    "Node.js archive SHA-256: $NodeSha256"
)
[IO.File]::WriteAllLines((Join-Path $stage.FullName 'BUILD.txt'), $stamp)
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($stage.FullName, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
$hash = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
[IO.File]::WriteAllText($checksum, "$hash  $name.zip`n")
Get-Item -LiteralPath $zip, $checksum | Select-Object FullName, Length

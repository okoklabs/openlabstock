[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$PortableArchive,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$CompilerPath
)

$ErrorActionPreference = 'Stop'
$archive = Get-Item -LiteralPath $PortableArchive
$expectedHashPath = "$($archive.FullName).sha256"
if (!(Test-Path -LiteralPath $expectedHashPath -PathType Leaf)) { throw 'Portable archive SHA-256 file is missing.' }
$expectedHash = ((Get-Content -LiteralPath $expectedHashPath -Raw).Trim() -split '\s+')[0]
if ($expectedHash -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $archive.FullName).Hash -ne $expectedHash) {
    throw 'Portable archive SHA-256 mismatch.'
}
$portableNameMatch = [regex]::Match($archive.Name, '^OpenLabStock-windows-x64-portable-(\d{8}-r[1-9]\d*)(-pilot)?\.zip$')
if (!$portableNameMatch.Success) {
    throw 'Expected a versioned OpenLabStock Windows x64 portable ZIP.'
}
$releaseTag = $portableNameMatch.Groups[1].Value
$artifactSuffix = $portableNameMatch.Groups[2].Value
$output = (Resolve-Path -LiteralPath $OutputDirectory).ProviderPath
$installerName = "OpenLabStock-Setup-windows-x64-$releaseTag$artifactSuffix.exe"
$installerPath = Join-Path $output $installerName
$checksumPath = "$installerPath.sha256"
if ((Test-Path -LiteralPath $installerPath) -or (Test-Path -LiteralPath $checksumPath)) {
    throw "Installer output already exists: $installerPath"
}

if ([string]::IsNullOrWhiteSpace($CompilerPath)) {
    $candidates = @(
        (Join-Path ${env:ProgramFiles(x86)} 'NSIS\makensis.exe'),
        (Join-Path $env:ProgramFiles 'NSIS\makensis.exe')
    )
    $CompilerPath = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if ([string]::IsNullOrWhiteSpace($CompilerPath)) {
        $compilerCommand = Get-Command makensis.exe -ErrorAction SilentlyContinue
        if ($null -ne $compilerCommand) { $CompilerPath = $compilerCommand.Source }
    }
}
if ([string]::IsNullOrWhiteSpace($CompilerPath) -or !(Test-Path -LiteralPath $CompilerPath -PathType Leaf)) {
    throw 'NSIS 3 compiler (makensis.exe) was not found.'
}
$compiler = (Resolve-Path -LiteralPath $CompilerPath).ProviderPath

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
$scratch = New-Item -ItemType Directory -Path (Join-Path $tempRoot ('OpenLabStock-installer-' + [guid]::NewGuid().ToString('N')))
try {
    $extract = New-Item -ItemType Directory -Path (Join-Path $scratch.FullName 'portable')
    Expand-Archive -LiteralPath $archive.FullName -DestinationPath $extract.FullName
    $payload = Get-Item -LiteralPath (Join-Path $extract.FullName $archive.BaseName)
    foreach ($required in @('app\LICENSE', 'runtime\node.exe', 'launcher.mjs', 'Backup OpenLabStock.cmd', 'Reset Password.cmd', 'BUILD.txt')) {
        if (!(Test-Path -LiteralPath (Join-Path $payload.FullName $required) -PathType Leaf)) { throw "Portable payload is missing $required." }
    }

    foreach ($name in @('Start OpenLabStock.ps1', 'Stop OpenLabStock.ps1', 'Start OpenLabStock.vbs', 'Stop OpenLabStock.vbs', 'README-installed.txt')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $payload.FullName
    }
    $repoRoot = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
    $pngPath = Join-Path $repoRoot 'public\icons\openlabstock-192-v1.png'
    $png = [IO.File]::ReadAllBytes($pngPath)
    if ($png.Length -lt 24 -or $png[0] -ne 137 -or $png[1] -ne 80 -or $png[2] -ne 78 -or $png[3] -ne 71) {
        throw 'The OpenLabStock PNG icon is missing or invalid.'
    }
    $releaseParts = $releaseTag -match '^(\d{4})(\d{2})(\d{2})-r([1-9]\d*)$'
    if (!$releaseParts) { throw 'Could not derive numeric installer version from the release tag.' }
    $installerVersion = '{0}.{1}.{2}.{3}' -f $Matches[1], [int]$Matches[2], [int]$Matches[3], [int]$Matches[4]
    $iconPath = Join-Path $payload.FullName 'OpenLabStock.ico'
    $stream = [IO.File]::Open($iconPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $writer = [IO.BinaryWriter]::new($stream)
        $writer.Write([UInt16]0)
        $writer.Write([UInt16]1)
        $writer.Write([UInt16]1)
        $writer.Write([Byte]192)
        $writer.Write([Byte]192)
        $writer.Write([Byte]0)
        $writer.Write([Byte]0)
        $writer.Write([UInt16]1)
        $writer.Write([UInt16]32)
        $writer.Write([UInt32]$png.Length)
        $writer.Write([UInt32]22)
        $writer.Write($png)
        $writer.Dispose()
    } finally {
        $stream.Dispose()
    }

    $nsi = Join-Path $PSScriptRoot 'OpenLabStock.nsi'
    $arguments = @(
        '/INPUTCHARSET', 'UTF8',
        "/DReleaseTag=$releaseTag",
        "/DArtifactSuffix=$artifactSuffix",
        "/DInstallerVersion=$installerVersion",
        "/DPayloadDir=$($payload.FullName)",
        "/DOutputDir=$output",
        $nsi
    )
    & $compiler @arguments
    if ($LASTEXITCODE -ne 0) { throw "NSIS compiler exited with code $LASTEXITCODE." }
    if (!(Test-Path -LiteralPath $installerPath -PathType Leaf)) { throw 'NSIS did not create the expected installer.' }
    $hash = (Get-FileHash -LiteralPath $installerPath).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText($checksumPath, "$hash  $installerName`n")
    Get-Item -LiteralPath $installerPath, $checksumPath | Select-Object FullName, Length
} finally {
    $resolved = (Resolve-Path -LiteralPath $scratch.FullName).ProviderPath
    if ($resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and (Split-Path -Leaf $resolved) -like 'OpenLabStock-installer-*') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}

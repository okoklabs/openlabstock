[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Payload,
    [Parameter(Mandatory)][string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$archive = Get-Item -LiteralPath $Payload
$target = (Resolve-Path -LiteralPath $OutputDirectory).ProviderPath
if ($archive.Name -notmatch '^OpenLabStock-windows-x64-portable-(\d{4})(\d{2})(\d{2})-r([1-9]\d*)(-pilot)?\.zip$') {
    throw 'Expected the versioned internal Windows payload.'
}
$version = '{0}.{1}.{2}.{3}' -f $Matches[1], [int]$Matches[2], [int]$Matches[3], [int]$Matches[4]
$tag = $archive.BaseName.Substring('OpenLabStock-windows-x64-portable-'.Length)
$hash = (Get-FileHash -LiteralPath $archive.FullName).Hash
$expected = (Get-Content -LiteralPath ($archive.FullName + '.sha256') -Raw).Trim()
if ($expected -ne "$hash  $($archive.Name)") { throw 'Windows payload SHA-256 mismatch.' }
$name = "OpenLabStock-Portable-windows-x64-$tag.exe"
foreach ($file in @($name, "$name.sha256")) {
    if (Test-Path -LiteralPath (Join-Path $target $file)) { throw "Output already exists: $file" }
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$stage = New-Item -ItemType Directory -Path (Join-Path $target ('.portable-' + [guid]::NewGuid().ToString('N')))
$icon = Join-Path $stage.FullName 'app.ico'
$metadata = Join-Path $stage.FullName 'Build.cs'
$exe = Join-Path $stage.FullName $name
try {
    & (Join-Path $PSScriptRoot '..\write-icon.ps1') -IconPath $icon
    @"
using System.Reflection;
[assembly: AssemblyVersion("$version")]
[assembly: AssemblyFileVersion("$version")]
[assembly: AssemblyInformationalVersion("$tag")]
internal static class Build {
    public const string Digest = "$hash";
    public const string Prefix = "$($archive.BaseName)/";
}
"@ | Set-Content -LiteralPath $metadata -Encoding ascii
    & $compiler /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 /warnaserror+ "/out:$exe" `
        "/win32icon:$icon" "/resource:$($archive.FullName),payload.zip" /reference:System.IO.Compression.dll `
        /reference:System.Drawing.dll /reference:System.Windows.Forms.dll $metadata (Join-Path $PSScriptRoot 'Portable.cs')
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $exe)) { throw 'Portable EXE build failed.' }
    $digest = (Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$exe.sha256", "$digest  $name" + [char]10)
    foreach ($path in @($exe, "$exe.sha256")) {
        [IO.File]::Move($path, (Join-Path $target ([IO.Path]::GetFileName($path))))
    }
    Write-Output "Built $name and its SHA-256 checksum."
} finally {
    foreach ($path in @($icon, $metadata, $exe, "$exe.sha256")) {
        if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force }
    }
    [IO.Directory]::Delete($stage.FullName)
}

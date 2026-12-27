param([Parameter(Mandatory)][string]$IconPath)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
# Use the same multi-resolution icon for Setup, Uninstall, shortcuts and Portable.
[IO.File]::Copy((Join-Path $repoRoot 'public\favicon.ico'), $IconPath, $false)

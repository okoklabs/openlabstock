[CmdletBinding()]
param([Parameter(Mandatory)][string]$OperationsPath)
$ErrorActionPreference = 'Stop'

# Load the actual wizard functions without starting its interactive menu.
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($OperationsPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
foreach ($name in @('Quote-Bash', 'Get-VerifiedUpdateArchive', 'Invoke-Update')) {
    $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $false)
    if (!$definition) { throw "Missing wizard function $name" }
    . ([scriptblock]::Create($definition.Extent.Text))
}

$scratch = Join-Path ([IO.Path]::GetTempPath()) ('ols-update-archive-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch | Out-Null
$script:bundle = Join-Path $scratch 'OpenLabStock-production-20261222-r1.tar.gz'
$manifest = Join-Path $scratch 'OpenLabStock-production-20261222-r1.manifest.txt'
$script:connections = 0
$script:commands = [Collections.Generic.List[string]]::new()
function Read-Host([string]$Prompt) { $script:bundle }
function New-SshSession([int]$Port) { $script:connections++; @{ MultiplexHealthy = $false } }
function Get-SshSessionOptions($Session) { @() }
function Close-SshSession($Target, $Session) {}
function Invoke-Ssh($Target, $Port, $Command, $Session) { $script:commands.Add($Command) }
function scp { $global:LASTEXITCODE = 0 }
$config = @{ target = 'inventory.example.test'; port = 22; appDir = '/opt/openlabstock';
    serviceName = 'openlabstock'; dataDir = '/var/lib/openlabstock'; envFile = '/etc/openlabstock/openlabstock.env';
    backupDir = '/var/backups/openlabstock'; updateScript = '/usr/local/sbin/openlabstock-update' }

try {
    [IO.File]::WriteAllText($bundle, 'Synthetic archive fixture; never executed.')
    $archiveSha256 = (Get-FileHash -LiteralPath $bundle).Hash
    $fields = "archive: $([IO.Path]::GetFileName($bundle))`n"
    [IO.File]::WriteAllText($manifest, $fields + "sha256: $('0' * 64)`n")
    $message = try { Invoke-Update $config | Out-Null; '' } catch { $_.Exception.Message }
    if ($message -notlike '*SHA-256*' -or $script:connections -ne 0) {
        throw 'A mismatched archive must stop before SSH.'
    }
    [IO.File]::WriteAllText($manifest, $fields + ("sha256: $archiveSha256`n" * 2))
    $message = try { Invoke-Update $config | Out-Null; '' } catch { $_.Exception.Message }
    if ($message -notlike '*sha256*' -or $script:connections -ne 0) {
        throw 'A duplicate manifest checksum must stop before SSH.'
    }

    [IO.File]::WriteAllText($manifest, $fields + "sha256: $archiveSha256`n")
    $manifestSha256 = (Get-FileHash -LiteralPath $manifest).Hash
    Invoke-Update $config | Out-Null
    $remote = $script:commands | Where-Object { $_ -like '*tar -xOzf*' } | Select-Object -First 1
    if ($script:connections -ne 1 -or !$remote) { throw 'No update command generated for the checked pair.' }
    $verifyIndex = $remote.IndexOf('sha256sum --check --status', [StringComparison]::Ordinal)
    $extractIndex = $remote.IndexOf('tar -xOzf', [StringComparison]::Ordinal)
    if ($verifyIndex -lt 0 -or $verifyIndex -ge $extractIndex -or
        $remote.IndexOf($archiveSha256.ToLowerInvariant(), [StringComparison]::Ordinal) -lt 0 -or
        $remote.IndexOf($manifestSha256.ToLowerInvariant(), [StringComparison]::Ordinal) -lt 0) {
        throw 'The server must verify both uploaded files before extraction.'
    }
} finally {
    foreach ($file in @($bundle, $manifest)) {
        if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file }
    }
    Remove-Item -LiteralPath $scratch
}

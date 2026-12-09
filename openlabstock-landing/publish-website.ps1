[CmdletBinding()]
param(
  [string]$SshTarget,

  [Parameter(Mandatory = $true)]
  [string]$Archive,

  [string]$PublicUrl,

  [int]$Port = 22,

  [switch]$ValidateOnly
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command tar -ErrorAction SilentlyContinue)) { throw 'tar was not found.' }

$archivePath = (Resolve-Path -LiteralPath $Archive -ErrorAction Stop).Path
$archiveName = Split-Path -Leaf $archivePath
if ($archiveName -notmatch '^[A-Za-z0-9._-]+\.tar\.gz$') {
  throw "Archive name contains unsafe characters: $archiveName"
}
$publicUri = $null
if (-not [string]::IsNullOrWhiteSpace($PublicUrl)) {
  if (-not [Uri]::TryCreate($PublicUrl, [UriKind]::Absolute, [ref]$publicUri) -or $publicUri.Scheme -notin @('http', 'https') -or [string]::IsNullOrWhiteSpace($publicUri.Host)) {
    throw 'PublicUrl must be an absolute http:// or https:// URL.'
  }
  if ($PublicUrl -match '[\r\n]') {
    throw 'PublicUrl contains unsupported shell characters.'
  }
}
function ConvertTo-ShellLiteral([string]$Value) {
  return "'" + $Value.Replace("'", "'\\''") + "'"
}
function Get-SafeWebsiteArchiveEntries([string]$Path) {
  $rawEntries = @(& tar -tzf $Path)
  if ($LASTEXITCODE -ne 0) { throw "Unable to list website archive. Exit code: $LASTEXITCODE" }
  $entries = @()
  foreach ($rawEntry in $rawEntries) {
    $entry = ([string]$rawEntry).Replace('\\', '/')
    while ($entry.StartsWith('./')) { $entry = $entry.Substring(2) }
    $entry = $entry.TrimEnd('/')
    if ([string]::IsNullOrWhiteSpace($entry) -or $entry.StartsWith('/') -or $entry -match '^[A-Za-z]:' -or $entry -match '(^|/)\.\.(/|$)' -or $entry -match '[\x00-\x1F]') {
      throw "Website archive contains an unsafe path: $rawEntry"
    }
    if ($entry -notin @('index.html', 'styles.css', 'script.js', 'flyer-a4.html', 'assets') -and -not $entry.StartsWith('assets/')) {
      throw "Website archive contains a non-public file: $entry"
    }
    $entries += $entry
  }
  $duplicate = $entries | Group-Object | Where-Object Count -gt 1 | Select-Object -First 1
  if ($duplicate) { throw "Website archive contains a duplicate entry: $($duplicate.Name)" }
  $verboseEntries = @(& tar -tvzf $Path)
  if ($LASTEXITCODE -ne 0) { throw "Unable to inspect website archive entry types. Exit code: $LASTEXITCODE" }
  if ($verboseEntries | Where-Object { ([string]$_) -match '^[lh]' } | Select-Object -First 1) {
    throw 'Website archive must not contain symbolic or hard links.'
  }
  return $entries
}

function Get-PublicIndexHash([string]$Url) {
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if (-not $curl) { return $null }
  $livePath = Join-Path $env:TEMP ("openlabstock-live-" + [Guid]::NewGuid().ToString('N') + '.html')
  try {
    & $curl.Source --fail --silent --show-error --location --max-time 15 --output $livePath -- $Url 2>$null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $livePath -PathType Leaf)) { return $null }
    return (Get-FileHash -LiteralPath $livePath -Algorithm SHA256).Hash.ToUpperInvariant()
  } catch {
    return $null
  } finally {
    Remove-Item -LiteralPath $livePath -Force -ErrorAction SilentlyContinue
  }
}

$expected = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToUpperInvariant()
$archiveEntries = Get-SafeWebsiteArchiveEntries $archivePath
$checkDir = Join-Path $env:TEMP ("openlabstock-site-check-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $checkDir | Out-Null
try {
  & tar -xzf $archivePath -C $checkDir
  if ($LASTEXITCODE -ne 0) { throw "Unable to read website archive. Exit code: $LASTEXITCODE" }
  $indexPath = Join-Path $checkDir 'index.html'
  if (-not (Test-Path -LiteralPath $indexPath -PathType Leaf)) {
    throw 'Website archive is missing index.html.'
  }
  $reparsePoint = Get-ChildItem -LiteralPath $checkDir -Recurse -Force | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } | Select-Object -First 1
  if ($reparsePoint) { throw "Website archive extracted a reparse point: $($reparsePoint.FullName)" }
  $expectedIndex = (Get-FileHash -LiteralPath $indexPath -Algorithm SHA256).Hash.ToUpperInvariant()
}
finally {
  Remove-Item -LiteralPath $checkDir -Recurse -Force -ErrorAction SilentlyContinue
}
$archiveRelativeNames = @($archiveEntries | Where-Object { $_ -notin @('assets') })
Write-Host "Website archive validated: $archiveName"
Write-Host "Archive entries: $($archiveRelativeNames.Count)"
Write-Host "Local SHA-256: $expected"
Write-Host "Index SHA-256: $expectedIndex"
if ($ValidateOnly) { return }
if ([string]::IsNullOrWhiteSpace($SshTarget)) { throw 'SshTarget is required unless -ValidateOnly is used.' }
if ([string]::IsNullOrWhiteSpace($PublicUrl)) { throw 'PublicUrl is required for a remote publish.' }
$liveIndex = Get-PublicIndexHash $PublicUrl
if ($liveIndex) {
  Write-Host "Current public index SHA-256: $liveIndex"
  if ($liveIndex -eq $expectedIndex) {
    Write-Host 'Public website already matches this package; no remote update is needed.' -ForegroundColor Green
    return
  }
}
if (-not (Get-Command scp -ErrorAction SilentlyContinue)) {
  throw 'scp was not found. Install the Windows OpenSSH Client.'
}
if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) {
  throw 'ssh was not found. Install the Windows OpenSSH Client.'
}
$remoteArchive = "/tmp/$archiveName"
Write-Host "Uploading $archiveName to $SshTarget`:$remoteArchive"

$controlPath = Join-Path ([IO.Path]::GetTempPath()) ("openlabstock-ssh-" + [Guid]::NewGuid().ToString('N'))
$multiplexEnabled = $env:OPENLABSTOCK_ENABLE_SSH_MULTIPLEX -eq '1'
$connectionOptions = if ($multiplexEnabled) { @('-o', 'ControlMaster=auto', '-o', 'ControlPersist=300', '-o', "ControlPath=$controlPath") } else { @() }
try {
  if ($multiplexEnabled) {
    Write-Host 'Reusing the same SSH connection for upload and publish; password is usually requested once.'
  } else {
    Write-Host 'Using standard SSH connections. Windows OpenSSH multiplexing is disabled by default; SSH keys avoid repeated password prompts.'
  }
  & scp @connectionOptions -P $Port -- $archivePath "$SshTarget`:$remoteArchive"
  if ($LASTEXITCODE -ne 0) { throw "scp upload failed. Exit code: $LASTEXITCODE" }

$remoteScript = @'
set -euo pipefail

ARCHIVE="__REMOTE_ARCHIVE__"
EXPECTED="__EXPECTED_SHA256__"
EXPECTED_INDEX="__EXPECTED_INDEX_SHA256__"
PUBLIC_URL=__PUBLIC_URL__
REMOTE_DIR=/var/www/openlabstock
STAGING="$(mktemp -d /tmp/openlabstock-site.XXXXXX)"
NEW_DIR="${REMOTE_DIR}.new.$$"
BACKUP="${REMOTE_DIR}-backup-$(date +%Y%m%d-%H%M%S)"
LIVE_HTML="$(mktemp /tmp/openlabstock-live.XXXXXX)"

cleanup() {
  rm -rf -- "$STAGING" "$NEW_DIR" "$LIVE_HTML"
}
trap cleanup EXIT

test "$(id -u)" -eq 0 || {
  echo "Run as root or another account with write access to $REMOTE_DIR." >&2
  exit 1
}
test -f "$ARCHIVE"
ACTUAL="$(sha256sum "$ARCHIVE" | awk '{print toupper($1)}')"
test "$ACTUAL" = "$EXPECTED" || {
  echo "SHA-256 mismatch: $ACTUAL" >&2
  exit 1
}

declare -A WEBSITE_ENTRIES=()
while IFS= read -r raw_entry; do
  entry="${raw_entry#./}"
  entry="${entry%/}"
  [[ -n "$entry" && "$entry" != /* && ! "$entry" =~ ^[A-Za-z]: && "$entry" != *\\* ]] || {
    echo "Website archive contains an unsafe path: $raw_entry" >&2
    exit 1
  }
  IFS='/' read -r -a parts <<< "$entry"
  for part in "${parts[@]}"; do
    [[ "$part" != '..' ]] || {
      echo "Website archive contains an unsafe path: $raw_entry" >&2
      exit 1
    }
  done
  case "$entry" in
    index.html|styles.css|script.js|flyer-a4.html|assets|assets/*) ;;
    *) echo "Website archive contains a non-public file: $entry" >&2; exit 1 ;;
  esac
  [[ -z "${WEBSITE_ENTRIES[$entry]+x}" ]] || {
    echo "Website archive contains a duplicate entry: $entry" >&2
    exit 1
  }
  WEBSITE_ENTRIES["$entry"]=1
done < <(tar -tzf "$ARCHIVE")
if ! tar -tvzf "$ARCHIVE" | awk 'substr($0,1,1) ~ /^[lh]$/ { exit 1 }'; then
  echo 'Website archive must not contain symbolic or hard links.' >&2
  exit 1
fi

tar -xzf "$ARCHIVE" -C "$STAGING"
test -f "$STAGING/index.html"
test -f "$STAGING/styles.css"
test -f "$STAGING/script.js"
test -d "$STAGING/assets"

install -d -m 755 "$REMOTE_DIR"
install -d -m 755 "$NEW_DIR"
cp -a "$STAGING/." "$NEW_DIR/"
chmod -R a+rX "$NEW_DIR"

if [ -e "$REMOTE_DIR" ]; then
  mv "$REMOTE_DIR" "$BACKUP"
fi
mv "$NEW_DIR" "$REMOTE_DIR"
rm -f -- "$ARCHIVE"

if ! curl --fail --silent --show-error --location "$PUBLIC_URL" -o "$LIVE_HTML"; then
  echo "HTTPS check failed; restoring the previous website." >&2
  rm -rf -- "$REMOTE_DIR"
  if [ -e "$BACKUP" ]; then
    mv "$BACKUP" "$REMOTE_DIR"
  fi
  exit 1
fi
LIVE_SHA="$(sha256sum "$LIVE_HTML" | awk '{print toupper($1)}')"
if [ "$LIVE_SHA" != "$EXPECTED_INDEX" ]; then
  echo "Public homepage content check failed: $LIVE_SHA" >&2
  rm -rf -- "$REMOTE_DIR"
  if [ -e "$BACKUP" ]; then
    mv "$BACKUP" "$REMOTE_DIR"
  fi
  exit 1
fi
printf 'Website update completed. Index SHA-256: %s. Previous site backup: %s\n' "$LIVE_SHA" "$BACKUP"
'@.Replace('__REMOTE_ARCHIVE__', $remoteArchive).Replace('__EXPECTED_SHA256__', $expected).Replace('__EXPECTED_INDEX_SHA256__', $expectedIndex).Replace('__PUBLIC_URL__', (ConvertTo-ShellLiteral $PublicUrl))

Write-Host 'The server is verifying and atomically switching website files.'
  $remoteScript | & ssh @connectionOptions -p $Port $SshTarget bash -s
  if ($LASTEXITCODE -ne 0) { throw "Remote update failed. Exit code: $LASTEXITCODE" }
}
finally {
  if ($multiplexEnabled) { & ssh -O exit -p $Port -o "ControlPath=$controlPath" $SshTarget 2>$null | Out-Null }
  Remove-Item -LiteralPath $controlPath -Force -ErrorAction SilentlyContinue
}

Write-Host 'Website publish completed.'

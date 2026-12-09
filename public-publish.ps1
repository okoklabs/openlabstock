$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Stop-WithMessage([string]$Message) {
  Write-Host "`n$Message" -ForegroundColor Red
  Read-Host 'Press Enter to close' | Out-Null
  exit 1
}

Write-Host 'OpenLabStock public repository publisher' -ForegroundColor Green
Write-Host 'This runs the public boundary scan, documentation check, license check,'
Write-Host 'full verification, and clean-sync workflow. It never pushes origin or force-pushes.'

$message = Read-Host 'Release note for this public sync'
if ([string]::IsNullOrWhiteSpace($message)) { Stop-WithMessage 'A non-empty release note is required.' }
if ($message -match '["&|<>^%`$]') {
  Stop-WithMessage 'The release note contains a shell control character. Use plain text only.'
}

$confirmation = Read-Host 'Type PUBLISH to create and push the audited sync branch'
if ($confirmation -cne 'PUBLISH') {
  Write-Host 'Cancelled. No commit or push was attempted.' -ForegroundColor Yellow
  Read-Host 'Press Enter to close' | Out-Null
  exit 0
}

if (-not (Get-Command corepack -ErrorAction SilentlyContinue)) {
  Stop-WithMessage 'Corepack was not found. Install Node.js 22.12 or newer first.'
}

& corepack pnpm run public:publish -- '--message' $message '--push' '--yes' '--ack-history-review'
if ($LASTEXITCODE -ne 0) {
  Stop-WithMessage 'Public publishing did not complete. Do not assume the repository was updated.'
}

Write-Host "`nPublic sync branch created successfully. Merge it through the protected GitHub pull request." -ForegroundColor Green
Read-Host 'Press Enter to close' | Out-Null

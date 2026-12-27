param([switch]$Offline, [ValidateRange(1,65535)][int]$Port=3000)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $options = @()
    if ($Offline) { $options += '--offline' }
    node --env-file=.env scripts/verify-tracking.js $Port @options
    if ($LASTEXITCODE -ne 0) { throw 'Tracking verification failed' }
} finally {
    Pop-Location
}

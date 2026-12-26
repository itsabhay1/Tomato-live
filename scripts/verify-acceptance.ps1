param([switch]$Expiration, [ValidateRange(1,65535)][int]$Port=3000)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $options = @()
    if ($Expiration) { $options += '--expire' }
    node --env-file=.env scripts/verify-acceptance.js $Port @options
    if ($LASTEXITCODE -ne 0) { throw 'Acceptance verification failed' }
} finally {
    Pop-Location
}

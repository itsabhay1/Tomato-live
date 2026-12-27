param([ValidateRange(1,65535)][int]$Port=3000)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
try {
    node --env-file=.env scripts/verify-support.js $Port
    if ($LASTEXITCODE -ne 0) { throw 'Support verification failed' }
} finally {
    Pop-Location
}

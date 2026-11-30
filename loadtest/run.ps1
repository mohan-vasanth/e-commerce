# Runs load-test phases in order; stops at the first failed threshold (k6 exits non-zero).
# Usage: .\run.ps1 -BaseUrl https://staging.example.com [-Phases smoke,load,spike] [-Influx]
param(
  [Parameter(Mandatory = $true)][string]$BaseUrl,
  [string[]]$Phases = @('smoke', 'load', 'spike', 'stress', 'soak'),
  [switch]$Influx,
  [string[]]$ExtraEnv = @()   # e.g. -ExtraEnv 'LOGIN_PATH=/api/auth','CSRF_REGEX=name="csrf" value="([^"]+)"'
)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
New-Item -ItemType Directory -Force reports | Out-Null
if (-not (Get-Command k6 -ErrorAction SilentlyContinue)) { throw 'k6 not found. Install: winget install k6' }

foreach ($p in $Phases) {
  Write-Host "=== Phase: $p ===" -ForegroundColor Cyan
  $args = @('run', '-e', "BASE_URL=$BaseUrl", '-e', "PROFILE=$p")
  foreach ($e in $ExtraEnv) { $args += @('-e', $e) }
  if ($Influx) { $args += @('--out', 'influxdb=http://localhost:8086/k6') }
  $args += @('--summary-export', "reports/$p-summary.json", 'scripts/login.js')
  & k6 @args
  if ($LASTEXITCODE -ne 0) { Write-Host "Phase '$p' failed thresholds/errored (exit $LASTEXITCODE). Stopping." -ForegroundColor Red; exit $LASTEXITCODE }
  if ($p -ne $Phases[-1]) { Write-Host 'Cooling down 2 min for recovery check...'; Start-Sleep -Seconds 120 }
}
Write-Host 'All phases passed. Reports in loadtest/reports/' -ForegroundColor Green

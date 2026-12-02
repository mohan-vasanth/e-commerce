<#
  Starts a LoadTest browser worker on a Windows machine WITHOUT putting the access token on the command line or in shell history.
  The token is read from a file that only you / this service account can read (default: C:\loadtest\worker.token).

  First-time setup (see docs\DISTRIBUTED-WINDOWS-SETUP.md):
    New-Item -ItemType Directory C:\loadtest -Force
    [Convert]::ToBase64String((1..32 | % { [byte](Get-Random -Max 256) })) | Set-Content C:\loadtest\worker.token -NoNewline
    icacls C:\loadtest\worker.token /inheritance:r /grant:r "$($env:USERNAME):(R)" "SYSTEM:(R)" "Administrators:(R)"

  Run:   powershell -ExecutionPolicy Bypass -File scripts\start-worker.ps1 -AllowedHosts pp.asuremart.com
#>
param(
  [string]$TokenFile = 'C:\loadtest\worker.token',
  [int]$Port = 4001,
  [string]$BindAddress = '0.0.0.0',          # use the machine's private LAN address instead of 0.0.0.0 if it has several network cards
  [string]$AllowedHosts = '',                # websites this worker may ever open, e.g. pp.asuremart.com (strongly recommended)
  [int]$MaxSessions = 0                      # optional hard cap of browsers on this machine (0 = automatic from free memory/CPU)
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path $TokenFile)) { throw "Token file not found: $TokenFile. Create it first (see the comments at the top of this script)." }
$token = (Get-Content $TokenFile -Raw).Trim()
if ($token.Length -lt 24) { throw 'The token must be at least 24 characters. Generate a new one (see the comments at the top of this script).' }
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
if (-not (Test-Path 'node_modules\playwright')) { throw 'Dependencies are missing. Run: npm install' }
# The secret exists only in this process' environment; it is never echoed.
$env:WORKER_TOKEN = $token
$env:WORKER_HOST = $BindAddress
$env:WORKER_PORT = "$Port"
if ($AllowedHosts) { $env:WORKER_ALLOWED_HOSTS = $AllowedHosts }
if ($MaxSessions -gt 0) { $env:WORKER_MAX_SESSIONS = "$MaxSessions" }
Write-Host "Starting LoadTest worker on ${BindAddress}:$Port (allowed websites: $(if ($AllowedHosts) { $AllowedHosts } else { 'ANY - set -AllowedHosts' }))"
node worker\agent.js

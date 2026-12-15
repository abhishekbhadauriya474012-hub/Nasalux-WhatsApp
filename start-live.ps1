$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

if (-not (Test-Path 'node_modules')) {
  if (Test-Path 'package-lock.json') {
    Write-Host '[start-live] Installing npm dependencies (npm ci)...'
    npm ci
  } else {
    Write-Host '[start-live] Installing npm dependencies (npm install)...'
    npm install
  }
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$distServer = Join-Path $PSScriptRoot 'dist\src\server.js'
$needsBuild = -not (Test-Path $distServer)
if (-not $needsBuild) {
  $distTime = (Get-Item $distServer).LastWriteTimeUtc
  $newerSrc = Get-ChildItem -Path (Join-Path $PSScriptRoot 'src') -Filter '*.ts' -Recurse |
    Where-Object { $_.LastWriteTimeUtc -gt $distTime } |
    Select-Object -First 1
  if ($newerSrc) {
    $needsBuild = $true
  }
}

if ($needsBuild) {
  Write-Host '[start-live] Building TypeScript backend...'
  npm run build
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

$env:NASALUX_MODE = 'live'
if (-not $env:HOST) { $env:HOST = '127.0.0.1' }
if (-not $env:PORT) { $env:PORT = '3000' }

Write-Host "[start-live] Starting Nasalux WhatsApp LIVE server on http://$($env:HOST):$($env:PORT) (Auth required)"
node $distServer
exit $LASTEXITCODE

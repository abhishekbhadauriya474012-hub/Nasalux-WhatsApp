<#
.SYNOPSIS
Registers an always-on Windows Scheduled Task for Nasalux WhatsApp (Live or Demo).

.EXAMPLE
powershell -ExecutionPolicy Bypass -File .\deploy\install-windows-task.ps1 -Mode live
#>
param(
  [ValidateSet('demo', 'live')]
  [string]$Mode = 'live',
  [string]$TaskName = 'NasaluxWhatsAppService'
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$scriptFile = if ($Mode -eq 'live') { 'start-live.cmd' } else { 'start-demo.cmd' }
$scriptPath = Join-Path $projectRoot $scriptFile

if (-not (Test-Path $scriptPath)) {
  throw "Start script not found: $scriptPath"
}

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$scriptPath`"" -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 5 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Description "Nasalux WhatsApp Order Confirmation ($Mode mode)" `
  -Force

Write-Host "Registered Windows Scheduled Task '$TaskName' pointing to $scriptPath"
Write-Host "Start it now with: Start-ScheduledTask -TaskName '$TaskName'"

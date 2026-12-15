@echo off
setlocal
cd /d "%~dp0"
if exist "data\staging\nasalux-3937\cloud-owner.lock" (
  echo Cloud migration started. Local 3937 is locked to prevent duplicate sends.
  pause
  exit /b 2
)
call npm run build
if errorlevel 1 goto :failed
node dist\src\stagingServer.js --nasalux-3937
if errorlevel 1 goto :failed
exit /b 0
:failed
pause
exit /b 1

@echo off
setlocal
cd /d "%~dp0"

if not exist "node_modules" (
  if exist "package-lock.json" (
    echo [start-demo] Installing npm dependencies ^(npm ci^)...
    call npm ci
  ) else (
    echo [start-demo] Installing npm dependencies ^(npm install^)...
    call npm install
  )
  if errorlevel 1 goto :failed
)

if not exist "dist\src\server.js" (
  echo [start-demo] Building TypeScript backend...
  call npm run build
  if errorlevel 1 goto :failed
)

set "NASALUX_MODE=demo"
if "%HOST%"=="" set "HOST=127.0.0.1"
if "%PORT%"=="" set "PORT=3000"

echo [start-demo] Starting Nasalux WhatsApp Demo server on http://%HOST%:%PORT%
node "dist\src\server.js"
if errorlevel 1 goto :failed
exit /b 0

:failed
echo.
pause
exit /b 1

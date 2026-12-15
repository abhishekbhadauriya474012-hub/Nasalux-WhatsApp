@echo off
setlocal
cd /d "%~dp0"

if not exist "node_modules" (
  if exist "package-lock.json" (
    echo [start-live] Installing npm dependencies ^(npm ci^)...
    call npm ci
  ) else (
    echo [start-live] Installing npm dependencies ^(npm install^)...
    call npm install
  )
  if errorlevel 1 exit /b %errorlevel%
)

if not exist "dist\src\server.js" (
  echo [start-live] Building TypeScript backend...
  call npm run build
  if errorlevel 1 exit /b %errorlevel%
)

set "NASALUX_MODE=live"
if "%HOST%"=="" set "HOST=127.0.0.1"
if "%PORT%"=="" set "PORT=3000"

echo [start-live] Starting Nasalux WhatsApp LIVE server on http://%HOST%:%PORT% ^(Auth required^)
node "dist\src\server.js"
exit /b %errorlevel%

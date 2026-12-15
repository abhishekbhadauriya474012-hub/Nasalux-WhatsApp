@echo off
setlocal
cd /d "%~dp0"
node scripts\connect-shopify.mjs
echo.
echo Only share the RESULT line.
pause
endlocal

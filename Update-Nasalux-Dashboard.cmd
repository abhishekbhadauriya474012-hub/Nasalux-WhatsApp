@echo off
setlocal
cd /d "%~dp0"
node deploy\cloud\update-desk.mjs
if not "%errorlevel%"=="12" goto end
echo Cloudflare sign-in required. Allow access and keep this window open.
call npx.cmd --yes wrangler@4.173.1 login
if errorlevel 1 goto fail
node deploy\cloud\update-desk.mjs
goto end
:fail
echo STOP - Cloudflare sign-in did not finish.
:end
pause

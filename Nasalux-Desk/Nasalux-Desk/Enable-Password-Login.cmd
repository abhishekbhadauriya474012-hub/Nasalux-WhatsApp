@echo off
setlocal
cd /d "%~dp0"
if exist ".needs-login" goto signin
node setup.mjs --password-login
if "%errorlevel%"=="12" goto signin
goto finish
:signin
echo Cloudflare sign-in needed. Allow access in your browser and leave this window open.
call npx.cmd --yes wrangler@4.173.1 login
if errorlevel 1 goto loginfailed
if exist ".needs-login" del /q ".needs-login"
echo Sign-in complete. Resuming dashboard update...
node setup.mjs --password-login
goto finish
:loginfailed
echo STOP - Cloudflare sign-in did not finish.
:finish
pause

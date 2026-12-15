@echo off
setlocal
cd /d "%~dp0"
title Nasalux Dashboard Setup
node setup.mjs
echo.
echo Keep access keys private. Share only the PASS or STOP line for support.
pause

@echo off
setlocal
cd /d "%~dp0"
title Nasalux - Cloudflare setup
node scripts\connect-cloudflare.mjs
pause

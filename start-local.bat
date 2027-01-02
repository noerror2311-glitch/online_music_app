@echo off
cd /d "%~dp0"
call npm install
node local.js
pause

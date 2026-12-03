@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22 or later and add it to PATH.
  pause
  exit /b 1
)
node server.cjs
if errorlevel 1 pause

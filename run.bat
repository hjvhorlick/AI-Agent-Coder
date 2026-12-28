@echo off
setlocal
title AI Coding Assistant
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js was not found on this computer.
  echo Please install Node.js LTS from https://nodejs.org and then double-click run.bat again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo First-time setup: installing dependencies...
  call npm install
  if errorlevel 1 (
    echo.
    echo Failed to install dependencies. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

if not exist "dist\server.js" (
  echo Building AI Coding Assistant...
  call npm run build
  if errorlevel 1 (
    echo.
    echo Build failed.
    pause
    exit /b 1
  )
)

echo Starting AI Coding Assistant on http://localhost:3000 ...
echo Keep this window open while using the app. Close this window to stop.
echo.

start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for ($i=0; $i -lt 60; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3000/api/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { Start-Process 'http://localhost:3000'; break } } catch {}; Start-Sleep -Milliseconds 500 }"

node dist\server.js
echo.
echo Server stopped. You can close this window now.
pause

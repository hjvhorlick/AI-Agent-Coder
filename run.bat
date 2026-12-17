@echo off
title AI Coding Assistant
cd /d "%~dp0"
echo ============================================
echo   AI Coding Assistant
echo ============================================
echo.
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is not installed on this PC yet.
  echo The app needs Node.js ^(free^) to run. A download page will open -
  echo please install Node.js LTS, then double-click this file again.
  echo.
  start "" https://nodejs.org/en/download
  pause
  exit /b 1
)
if not exist node_modules (
  echo First-time setup: downloading the app components ^(one moment^)...
  call npm install
  if errorlevel 1 (
    echo.
    echo Setup did not finish. Please check your internet connection and double-click this file again.
    pause
    exit /b 1
  )
)
echo Building the app...
call npm run build
if errorlevel 1 (
  echo.
  echo The build failed. Please double-click this file again. If it keeps failing,
  echo copy the messages above and ask for help with them.
  pause
  exit /b 1
)
echo.
echo Starting AI Coding Assistant... your browser will open in a few seconds.
echo Keep this window open while you use the app. Close it to stop the app.
echo.
start "" /min powershell -NoProfile -Command "Start-Sleep -Seconds 3; Start-Process 'http://localhost:3000'"
node dist\server.js
echo.
echo The app has stopped. You can close this window now.
pause

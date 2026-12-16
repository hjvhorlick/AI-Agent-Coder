@echo off
title Build AI Coding Assistant
cd /d "%~dp0"
echo ============================================================
echo   AI Coding Assistant - Windows build
echo   Creates dist\AICodingAssistant\AICodingAssistant.exe
echo   plus Desktop and Start Menu shortcuts.
echo ============================================================
echo.

where py >nul 2>nul
if %errorlevel%==0 ( set "PY=py -3" ) else ( set "PY=python" )

%PY% --version >nul 2>nul
if errorlevel 1 (
  echo Python was not found.
  echo Install Python 3.10 or newer from https://www.python.org/downloads/
  echo ^(tick "Add python.exe to PATH" during setup^), then run this again.
  pause
  exit /b 1
)

if not exist ".venv-build\Scripts\python.exe" (
  echo Creating build environment...
  %PY% -m venv .venv-build
  if errorlevel 1 ( echo Failed to create virtual environment. & pause & exit /b 1 )
)

echo Installing build dependencies ^(one-time, needs internet^)...
call ".venv-build\Scripts\activate.bat"
python -m pip install --upgrade pip >nul
pip install -r requirements.txt pyinstaller
if errorlevel 1 ( echo Dependency install failed. & pause & exit /b 1 )

echo.
echo Building AICodingAssistant.exe ^(this can take a few minutes^)...
pyinstaller --noconfirm packaging\AICodingAssistant.spec
if errorlevel 1 ( echo Build failed - see errors above. & pause & exit /b 1 )

echo.
echo Creating shortcuts...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$exe = (Resolve-Path 'dist\AICodingAssistant\AICodingAssistant.exe').Path; $shell = New-Object -ComObject WScript.Shell; $d = $shell.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\AI Coding Assistant.lnk'); $d.TargetPath = $exe; $d.WorkingDirectory = (Split-Path $exe); $d.Description = 'AI Coding Assistant'; $d.Save(); $m = $shell.CreateShortcut([Environment]::GetFolderPath('Programs') + '\AI Coding Assistant.lnk'); $m.TargetPath = $exe; $m.WorkingDirectory = (Split-Path $exe); $m.Description = 'AI Coding Assistant'; $m.Save()"

echo.
echo ============================================================
echo   Done! Launch "AI Coding Assistant" from your Desktop
echo   or Start Menu. Then follow the 3 steps in the app:
echo     1. Add your Hugging Face token (Settings)
echo     2. Pick a model - FREE ones are listed first
echo     3. Choose a project folder and describe the work
echo ============================================================
explorer "dist\AICodingAssistant"
pause

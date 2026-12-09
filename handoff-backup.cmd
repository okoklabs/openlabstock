@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.12 or newer is required.
  pause
  exit /b 1
)
echo Starting the repository developer workflow. It will create the handoff package outside the repository.
node scripts\developer.mjs handoff
set "exitCode=%errorlevel%"
echo.
if not "%exitCode%"=="0" echo Handoff backup failed with exit code %exitCode%.
pause
exit /b %exitCode%

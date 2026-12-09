@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.12 or newer is required.
  pause
  exit /b 1
)
node scripts\developer.mjs %*
set "exitCode=%errorlevel%"
if not "%exitCode%"=="0" (
  echo.
  echo OpenLabStock developer workflow failed with exit code %exitCode%.
)
pause
exit /b %exitCode%

@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0\..\.."
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0OpenLabStock-Operations.ps1" %*
set "exitCode=%errorlevel%"
if not "%exitCode%"=="0" (
  echo.
  echo OpenLabStock operation failed. Exit code: %exitCode%.
)
pause
exit /b %exitCode%

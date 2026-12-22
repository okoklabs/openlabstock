@echo off
setlocal
chcp 65001 > nul
set "NODE_OPTIONS="
set "NODE_PATH="
"%~dp0runtime\node.exe" "%~dp0launcher.mjs" --reset-owner-password
set "RECOVERY_EXIT_CODE=%errorlevel%"
pause
exit /b %RECOVERY_EXIT_CODE%

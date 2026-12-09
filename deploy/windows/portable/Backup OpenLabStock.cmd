@echo off
setlocal
chcp 65001 > nul
set "NODE_OPTIONS="
set "NODE_PATH="
"%~dp0runtime\node.exe" "%~dp0launcher.mjs" --backup
if errorlevel 1 (
  pause
  exit /b 1
)
pause

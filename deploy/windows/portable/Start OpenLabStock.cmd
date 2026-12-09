@echo off
setlocal
chcp 65001 > nul
set "NODE_OPTIONS="
set "NODE_PATH="
"%~dp0runtime\node.exe" "%~dp0launcher.mjs" %*
if errorlevel 1 (
  if /i not "%~1"=="--no-browser" pause
  exit /b 1
)

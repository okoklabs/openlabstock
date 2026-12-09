@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0public-publish.ps1"
exit /b %ERRORLEVEL%

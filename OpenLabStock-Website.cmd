@echo off
setlocal
call "%~dp0deploy\windows\OpenLabStock-Operations.cmd" website
exit /b %ERRORLEVEL%

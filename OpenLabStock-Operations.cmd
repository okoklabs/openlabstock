@echo off
setlocal
call "%~dp0deploy\windows\OpenLabStock-Operations.cmd" %*
exit /b %ERRORLEVEL%

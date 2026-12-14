@echo off
node "%~dp0scripts\launch-bubble.mjs" %*
set "meterExitCode=%errorlevel%"
if not "%meterExitCode%"=="0" if /i not "%~1"=="--check" pause
exit /b %meterExitCode%

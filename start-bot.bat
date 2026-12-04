@echo off
cd /d "%~dp0"
node src/index.js
echo.
echo Exit code: %ERRORLEVEL%
pause

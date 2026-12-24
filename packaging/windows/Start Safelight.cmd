@echo off
title Safelight
cd /d "%~dp0"
node.exe --disable-warning=ExperimentalWarning setup.js --if-missing || goto failed
node.exe --disable-warning=ExperimentalWarning server.js || goto failed
exit /b 0
:failed
echo.
echo Safelight stopped. The reason is above.
pause
exit /b 1

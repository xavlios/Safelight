@echo off
title Safelight login
cd /d "%~dp0"
node.exe --disable-warning=ExperimentalWarning setup.js
pause

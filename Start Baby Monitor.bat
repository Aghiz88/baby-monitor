@echo off
rem Double-click this file to start the Baby Monitor on this PC.
rem It installs what is needed the first time, then opens the setup page with QR codes.
title Baby Monitor - keep this window open
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto nonode

if exist "node_modules\ws" goto ready
echo Installing the Baby Monitor (first time only, about 1 minute)...
call npm install --omit=dev --no-audit --no-fund
if errorlevel 1 goto installfail

:ready
set OPEN_BROWSER=1

:loop
node server.js
set OPEN_BROWSER=
echo.
echo The Baby Monitor stopped. Restarting in 5 seconds... (close this window to quit)
timeout /t 5 /nobreak >nul
goto loop

:nonode
echo Node.js is needed. Installing it now (one time only)...
winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
echo.
echo Finished. Close this window and double-click "Start Baby Monitor.bat" again.
echo If the install failed, download Node.js LTS from https://nodejs.org and install it.
pause
exit /b

:installfail
echo.
echo Install failed. Check the internet connection and try again.
pause
exit /b

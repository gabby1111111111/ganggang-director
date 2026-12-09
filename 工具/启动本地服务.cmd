@echo off
rem ---------------------------------------------------------------------------
rem  Launcher for the local assets service.
rem  This file is deliberately ASCII-only: cmd.exe parses .cmd files in the
rem  console codepage, so any non-ASCII bytes (Chinese file names) get mangled
rem  and split into bogus commands. The service file name is resolved with a
rem  wildcard instead of being written literally, and all Chinese output comes
rem  from node (after chcp 65001).
rem ---------------------------------------------------------------------------
chcp 65001 >nul
title ganggang-director local assets service (port 5500)
cd /d "%~dp0.."

echo.
echo   Starting local assets service - port 5500 serves BOTH:
echo     http://localhost:5500/         the repo (Tavern Helper loads dist from here)
echo     http://localhost:5500/assets/  the read-only image library
echo.
echo   KEEP THIS WINDOW OPEN. Closing it breaks the Tavern scripts.
echo.

set "SVC="
for %%f in ("%~dp0*.mjs") do set "SVC=%%~ff"
if not defined SVC (
  echo   [ERROR] No .mjs file found next to this .cmd ^(the service script is missing^).
  echo   Press any key to close.
  pause >nul
  exit /b 1
)

node "%SVC%"
set "EXITCODE=%ERRORLEVEL%"

echo.
if not "%EXITCODE%"=="0" echo   Service exited with code %EXITCODE%. Read the error above.
echo   Service stopped. Press any key to close this window.
pause >nul
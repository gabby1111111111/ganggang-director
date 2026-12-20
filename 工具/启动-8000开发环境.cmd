@echo off
rem ---------------------------------------------------------------------------
rem  One-click launcher for the 8000 DEV environment:
rem    1) SillyTavern DEV server  -> http://127.0.0.1:8000  (E:\SillyTaven\SillyTavern)
rem    2) Local assets & dist svc -> http://127.0.0.1:5500  (E:\ganggang-director)
rem  Completely isolated from the 8001 PLAY environment (E:\SillyTavern-play).
rem  Keep this file ASCII-only so cmd.exe never mangles non-ASCII bytes.
rem ---------------------------------------------------------------------------
chcp 65001 >nul
title ganggang-director DEV launcher (8000 + 5500)

set "ST_DEV_DIR=E:\SillyTaven\SillyTavern"
set "ASSETS_CMD=%~dp0"

echo.
echo ===========================================================================
echo   ganggang-director DEV Environment Launcher
echo     - SillyTavern DEV : http://127.0.0.1:8000  ^(%ST_DEV_DIR%^)
echo     - Assets/Dist Svc : http://127.0.0.1:5500
echo     - Play env ^(8001^) : UNTOUCHED
echo ===========================================================================
echo.

netstat -ano | findstr /R /C:":8000 .*LISTENING" >nul
if "%ERRORLEVEL%"=="0" (
  echo [OK] Port 8000 is already listening ^(SillyTavern DEV^).
) else (
  if not exist "%ST_DEV_DIR%\server.js" (
    echo [ERROR] %ST_DEV_DIR%\server.js not found!
    pause
    exit /b 1
  )
  echo [START] Launching SillyTavern DEV on port 8000 ...
  start "SillyTavern DEV (8000)" /D "%ST_DEV_DIR%" cmd /k "chcp 65001 >nul && title SillyTavern DEV (8000) && node server.js"
)

netstat -ano | findstr /R /C:":5500 .*LISTENING" >nul
if "%ERRORLEVEL%"=="0" (
  echo [OK] Port 5500 is already listening ^(Local Assets Service^).
) else (
  set "SVC="
  for %%f in ("%~dp0*.mjs") do set "SVC=%%~ff"
  if not defined SVC (
    echo [ERROR] No .mjs service file found in %~dp0
    pause
    exit /b 1
  )
  echo [START] Launching Local Assets Service on port 5500 ^(LAN 0.0.0.0^)...
  if exist "%~dp0.env.local" (
    echo [ENV] Loading local config from .env.local
    for /f "usebackq eol=# tokens=1,* delims==" %%a in ("%~dp0.env.local") do set "%%a=%%b"
  ) else (
    echo [WARN] .env.local not found; starting with HOST=0.0.0.0 only.
    set "HOST=0.0.0.0"
  )
  start "Director Assets Service (5500)" /D "%~dp0.." cmd /k "node "%SVC%""
)

echo.
echo [DONE] Wait ~5 seconds, then open: http://127.0.0.1:8000
echo        DSH / ST-bridge should be running on port 43121.
echo.
ping -n 4 127.0.0.1 >nul

@echo off
rem ---------------------------------------------------------------------------
rem  One-click launcher for the 8000 DEV environment:
rem    1) SillyTavern DEV server  -> configured ST_DEV_DIR (default E:\SillyTaven\SillyTavern)
rem    2) Local assets & dist svc -> 5500 via tools\launch.cjs (default 127.0.0.1)
rem  Completely isolated from the 8001 PLAY environment (E:\SillyTavern-play).
rem Keep this file ASCII-only so cmd.exe never mangles non-ASCII bytes.
rem Use only ASCII "rem" comment lines (a CJK label without rem turns the next line into an "" command).
rem Env file parsing lives in launch.cjs (UTF-8 BOM / quotes / = ! % / spaces / comments).
rem ---------------------------------------------------------------------------
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
title ganggang-director DEV launcher (8000 + 5500)

set "TOOLS_DIR=%~dp0"
set "REPO_ROOT=%~dp0.."
set "LAUNCHER=%~dp0launch.cjs"
if not defined ST_DEV_DIR set "ST_DEV_DIR=E:\SillyTaven\SillyTavern"

rem The service entry point is resolved by launch.cjs itself (node tools/local-service.mjs).
if not exist "%LAUNCHER%" (
  echo [ERROR] %LAUNCHER% not found ^(shared runtime loader^).
  pause
  exit /b 1
)

rem Resolve the REAL listen address the same way the service will (--shell prints KEY=VALUE only).
set "SVC_HOST=127.0.0.1"
set "SVC_PORT=5500"
set "SVC_LOOPBACK=1"
set "SVC_TOKEN=0"
set "SVC_WARN_COUNT=0"
for /f "usebackq tokens=1,2 delims==" %%a in (`node "%LAUNCHER%" env --shell`) do set "%%a=%%b"
if not defined SVC_PORT set "SVC_PORT=5500"
set "SVC_SCOPE=LAN-reachable, set DIRECTOR_TOKEN in .env.local"
if "%SVC_LOOPBACK%"=="1" set "SVC_SCOPE=loopback only, this PC"
if not "%SVC_LOOPBACK%"=="1" if "%SVC_TOKEN%"=="1" set "SVC_SCOPE=LAN-reachable, token configured"

echo.
echo ===========================================================================
echo   ganggang-director DEV Environment Launcher
echo     - SillyTavern DEV : port 8000
echo     - Assets/Dist Svc : %SVC_HOST%:%SVC_PORT%  (%SVC_SCOPE%)
echo     - Play env (8001) : UNTOUCHED
echo ===========================================================================
echo   SillyTavern dir: %ST_DEV_DIR%
if not "%SVC_WARN_COUNT%"=="0" echo   Service: %SVC_WARN_COUNT% warning^(s^), see the config doc next to this file.
echo.

netstat -ano | findstr /R /C:":8000 .*LISTENING" >nul
if "%ERRORLEVEL%"=="0" (
  echo [OK] Port 8000 is already listening ^(SillyTavern DEV^).
) else (
  if not exist "%ST_DEV_DIR%\server.js" (
    echo [ERROR] %ST_DEV_DIR%\server.js not found!
    echo         Set ST_DEV_DIR to your SillyTavern dev folder, then run again.
    pause
    exit /b 1
  )
  rem Only ST_DEV_DIR is passed on: private proxy/API keys of this session never reach SillyTavern.
  echo [START] Launching SillyTavern DEV on port 8000 ...
  start "SillyTavern DEV (8000)" /D "%ST_DEV_DIR%" cmd /k "chcp 65001 >nul && title SillyTavern DEV (8000) && node server.js"
)

netstat -ano | findstr /R /C:":%SVC_PORT% .*LISTENING" >nul
if "%ERRORLEVEL%"=="0" (
  echo [OK] Port %SVC_PORT% is already listening ^(Local Assets Service^).
) else (
  rem Fixed service path, expanded directly: no for-loop capture, so no stale pre-expansion.
  echo [START] Launching Local Assets Service ^(config: .env.local next to this file^) ...
  start "Director Assets Service (%SVC_PORT%)" /D "%REPO_ROOT%" cmd /k "chcp 65001 >nul && title Director Assets Service (%SVC_PORT%) && node "%LAUNCHER%" service"
)

echo.
echo [DONE] Wait ~5 seconds, then open: http://127.0.0.1:8000
echo        the host / ST-bridge should be running on port 43121.
echo        If the service window asks for a key or origin, add DIRECTOR_TOKEN and
echo        DIRECTOR_ALLOWED_ORIGINS to the .env.local beside this file.
echo.
ping -n 4 127.0.0.1 >nul
endlocal

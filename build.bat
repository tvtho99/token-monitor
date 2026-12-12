@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1

set "missing_tool=node"
where node >nul 2>nul
if not "%errorlevel%"=="0" goto :missing_tool

set "missing_tool=npm.cmd"
where npm.cmd >nul 2>nul
if not "%errorlevel%"=="0" goto :missing_tool

set "missing_tool=gcc"
where gcc >nul 2>nul
if not "%errorlevel%"=="0" goto :missing_tool

set "missing_tool=objdump"
where objdump >nul 2>nul
if not "%errorlevel%"=="0" goto :missing_tool

node scripts\check-node-modules-sync.js
if "%errorlevel%"=="0" goto :build

echo [build.bat] Dependencies are missing or out of sync. Running npm ci...
call npm.cmd ci || goto :fail

:build
call npm.cmd run dist:win || goto :fail
set "build_exit=0"
goto :done

:missing_tool
echo [build.bat] ERROR: Required build tool "%missing_tool%" was not found in PATH.
set "build_exit=1"
goto :done

:fail
set "build_exit=%errorlevel%"
if "%build_exit%"=="0" set "build_exit=1"

:done
popd
exit /b %build_exit%

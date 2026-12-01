@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1

if not exist "node_modules\.bin\electron-builder.cmd" (
    call npm.cmd ci
    if errorlevel 1 goto :done
)

call npm.cmd run dist:win

:done
set "build_exit=%errorlevel%"
popd
exit /b %build_exit%

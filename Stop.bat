@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launcher.ps1" -Action stop
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [WordVault] Stop failed. See the messages above.
  echo.
  pause
)
endlocal

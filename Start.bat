@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launcher.ps1" -Action start
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [WordVault] Start failed. See the messages above and logs\server-*.log
  echo.
  pause
)
endlocal

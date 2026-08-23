@echo off
chcp 65001 >nul 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1"
echo.
echo [Press any key to close this window. Server/tunnel keep running in background.]
pause >nul

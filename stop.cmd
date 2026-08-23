@echo off
chcp 65001 >nul 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-Process node,cloudflared -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ('Stopping: ' + $_.ProcessName + ' PID ' + $_.Id); Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }; Write-Host 'Done' -ForegroundColor Green"
timeout /t 2 >nul

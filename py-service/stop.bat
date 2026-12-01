@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

rem port: stop.bat          -> 8001
rem       stop.bat 8002     -> 8002
set "PORT=%~1"
if "%PORT%"=="" set "PORT=8001"

set FOUND=0
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:":%PORT% .*LISTENING"') do (
  echo Killing PID %%p
  taskkill /f /pid %%p >nul 2>&1
  set FOUND=1
)
if "!FOUND!"=="0" echo Nothing listening on port %PORT%.

powershell -NoProfile -Command "Start-Sleep -Milliseconds 1000"
powershell -NoProfile -Command "try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',%PORT%); $c.Close(); 'RESULT: still listening' } catch { 'RESULT: stopped' }"
pause
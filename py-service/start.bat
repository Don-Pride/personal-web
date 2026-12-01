@echo off
setlocal
cd /d "%~dp0"

rem port: start.bat          -> 8001
rem       start.bat 8002     -> 8002 (for testing)
set "PORT=%~1"
if "%PORT%"=="" set "PORT=8001"

netstat -ano | findstr /r /c:":%PORT% .*LISTENING" >nul && (
  echo [SKIP] port %PORT% is already in use. Run stop.bat first.
  netstat -ano | findstr /r /c:":%PORT% .*LISTENING"
  echo URL  : http://127.0.0.1:%PORT%
  goto :end
)

if not exist "%~dp0logs" mkdir "%~dp0logs"
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set STAMP=%%i
set "OUT=%~dp0logs\py-service-%STAMP%.out.log"
set "ERR=%~dp0logs\py-service-%STAMP%.err.log"

rem utf-8 so the retrieval log lines stay readable in the file
set PYTHONIOENCODING=utf-8
powershell -NoProfile -Command "Start-Process -FilePath 'uv' -ArgumentList 'run','uvicorn','app:app','--port','%PORT%','--host','127.0.0.1' -WorkingDirectory '%CD%' -WindowStyle Hidden -RedirectStandardOutput '%OUT%' -RedirectStandardError '%ERR%'"

rem wait 2.5s, then health check (port taken / crash shows up here)
powershell -NoProfile -Command "Start-Sleep -Milliseconds 2500"
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:%PORT%/api/health' -TimeoutSec 5; $j = $r.Content | ConvertFrom-Json; 'STATUS: running'; 'MODEL : ' + $j.model; 'RAG   : ready=' + $j.rag.ready + ' chunks=' + $j.rag.chunks } catch { 'STATUS: failed, see log -> ' + '%ERR%' }"
echo URL  : http://127.0.0.1:%PORT%
echo Logs: %~dp0logs
echo Stop: stop.bat
:end
pause
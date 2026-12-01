@echo off
setlocal

if /i "%~1"=="remove" goto :remove

powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Startup')) 'py-service.lnk')); $s.TargetPath='wscript.exe'; $s.Arguments='\"%~dp0autostart.vbs\"'; $s.WorkingDirectory='%~dp0'; $s.Save(); 'OK: ' + $s.FullName"
echo Remove later: install-autostart.bat remove
goto :end

:remove
powershell -NoProfile -Command "$p=Join-Path ([Environment]::GetFolderPath('Startup')) 'py-service.lnk'; if (Test-Path $p) { Remove-Item $p; 'REMOVED: ' + $p } else { 'Nothing to remove.' }"

:end
pause
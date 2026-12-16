@echo off
REM Double-click once: the video worker then starts by itself every time you log in to Windows.
set "TARGET=%~dp0start-video-worker.bat"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Startup')+'\AI Trainer video worker.lnk'); $s.TargetPath=$env:TARGET; $s.WorkingDirectory='%~dp0'; $s.WindowStyle=7; $s.Save()"
echo Done. The video worker will start automatically when you log in to Windows.
echo To undo: delete "AI Trainer video worker" from the Startup folder (Win+R, type shell:startup).
pause

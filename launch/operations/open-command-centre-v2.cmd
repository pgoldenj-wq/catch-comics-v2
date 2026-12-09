@echo off
rem Catch Comics - Command Centre V2 launcher.
rem Runs exactly the same launcher as the original shortcut (health + smoke
rem checks, reuse-or-start the server on 8317 and the action bridge on 8319,
rem Claude Code readiness), then opens the redesigned page instead.
rem The original open-command-centre.cmd and launch-control.html are unchanged.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0open-command-centre.ps1" -Page command-centre-v2.html %*
if %errorlevel% neq 0 (
  echo.
  echo  Launcher exited with an error - see messages above.
  pause
)

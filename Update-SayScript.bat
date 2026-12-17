@echo off
REM SayScript - one-time updater for an existing install. Just double-click this file.
REM Updates the install in place (same folder), keeps your scripts and settings.
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update.ps1" %*
pause

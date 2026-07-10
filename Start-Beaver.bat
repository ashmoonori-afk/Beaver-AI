@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-Beaver.ps1" %*
exit /b %ERRORLEVEL%

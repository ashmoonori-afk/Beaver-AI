@echo off
if exist "%~dp0node.exe" (
  "%~dp0node.exe" --version >nul 2>&1
  if not errorlevel 1 (
    "%~dp0node.exe" "%~dp0bin.mjs" %*
    exit /b %errorlevel%
  )
)
where node >nul 2>&1
if not errorlevel 1 (
  node "%~dp0bin.mjs" %*
  exit /b %errorlevel%
)
echo beaver: bundled Node runtime is unavailable and node is not on PATH 1>&2
exit /b 1

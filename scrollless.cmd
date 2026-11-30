@echo off
setlocal
set "SCOUT_NODE=%~dp0.video-scout\runtime\node\node.exe"
if not exist "%SCOUT_NODE%" set "SCOUT_NODE=node.exe"
cd /d "%~dp0"
"%SCOUT_NODE%" tools\pipeline-v05.mjs %*
exit /b %ERRORLEVEL%

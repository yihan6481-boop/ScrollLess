@echo off
setlocal
set "SCOUT_NODE=%~dp0.video-scout\runtime\node\node.exe"
if not exist "%SCOUT_NODE%" set "SCOUT_NODE=node.exe"
"%SCOUT_NODE%" "%~dp0node_modules\@xzxzzx\bilibili-mcp\dist\cli.js" setup
exit /b %ERRORLEVEL%

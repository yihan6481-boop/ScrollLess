@echo off
>&2 echo [ScrollLess] video-scout.cmd is deprecated, use scrollless.cmd instead
call "%~dp0scrollless.cmd" %*
exit /b %ERRORLEVEL%

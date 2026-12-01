@echo off
>&2 echo [ScrollLess] video-scout-auth.cmd is deprecated, use scrollless-auth.cmd instead
call "%~dp0scrollless-auth.cmd" %*
exit /b %ERRORLEVEL%

@echo off
chcp 65001 >nul
setlocal

rem Double-click entry: list this plugin's accounts, then edit one field by field.
rem Kept ASCII because cmd misparses UTF-8 in batch files; node prints the Chinese.
rem
rem No arguments: only list. To edit, pass a keyword (label, user name, e-mail,
rem site login name) or a config dir:
rem   edit-account.bat user@example.com
rem   edit-account.bat --dir D:\some\magpie-config user@example.com

set "ARGS=%*"
rem No arguments: just list the accounts (the tool lists when no keyword is given).
node tools\edit-account.mjs %ARGS%

echo.
pause

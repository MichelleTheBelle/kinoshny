@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem Время по умолчанию — 10:00. Другое время: install-task.cmd 19:30
set RUN_TIME=%~1
if "%RUN_TIME%"=="" set RUN_TIME=10:00

call node install-task.js %RUN_TIME%

echo.
pause

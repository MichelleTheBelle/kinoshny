@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem Локальный сервер приложения: http://127.0.0.1:4317/
rem Аргументы передаются дальше, например: server.cmd --port 5000 --no-open
call node server.js %*
if errorlevel 1 pause

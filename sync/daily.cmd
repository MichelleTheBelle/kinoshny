@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem Ежедневная синхронизация: «Буду смотреть» + личные оценки.
call node daily.js --headless
exit /b %errorlevel%

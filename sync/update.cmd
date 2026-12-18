@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem --headed — с видимым окном (надёжнее против антибота), --headless — без окна.
call node update.js --headless
exit /b %errorlevel%

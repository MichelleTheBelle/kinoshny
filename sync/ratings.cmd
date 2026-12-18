@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem Только личные оценки Кинопоиска → ratings-data.js
call node ratings.js --headless
exit /b %errorlevel%

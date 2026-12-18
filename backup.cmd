@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem Резервная копия films-data.js и ratings-data.js в backups/.
rem Если данные не менялись с прошлой копии, новая не создаётся.
rem Для принудительной копии: backup.cmd --force
call node sync\backup.js %*
if errorlevel 1 pause

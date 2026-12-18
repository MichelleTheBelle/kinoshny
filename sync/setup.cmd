@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo === Первичный вход в Кинопоиск ===
echo Откроется Edge. Войдите в аккаунт, окно закроется само.
echo.

call node setup.js
if errorlevel 1 (
    echo.
    echo Не удалось войти. Запустите setup.cmd ещё раз.
) else (
    echo.
    echo Готово. Теперь daily.cmd обновляет список и оценки, а install-task.cmd ставит задание на каждый день.
)

echo.
pause

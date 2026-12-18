// Всплывающее уведомление Windows при сбое синхронизации.
// Используем WScript.Shell.Popup через cscript: это не зависит от политики
// PowerShell (AllSigned) и работает в интерактивной сессии пользователя.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function escapeVbs(text) {
    return String(text ?? '').replace(/"/g, '""');
}

function showNotification(title, message, options = {}) {
    if (process.platform !== 'win32') return false;

    const seconds = options.seconds || 30;
    const type = options.type || 48; // 48 — предупреждение, 64 — информация
    const safeTitle = String(title || 'Киношный').replace(/[\r\n]+/g, ' ');
    const safeMessage = String(message || '').replace(/\r?\n/g, ' ');

    const vbs = [
        'Set shell = CreateObject("WScript.Shell")',
        `shell.Popup "${escapeVbs(safeMessage)}", ${seconds}, "${escapeVbs(safeTitle)}", ${type}`,
        'On Error Resume Next',
        // Скрипт удаляет свой временный файл после закрытия окна.
        'CreateObject("Scripting.FileSystemObject").DeleteFile WScript.ScriptFullName, True'
    ].join('\r\n');

    const file = path.join(os.tmpdir(), `kino-notify-${Date.now()}-${process.pid}.vbs`);

    try {
        fs.writeFileSync(file, '\ufeff' + vbs, 'utf16le');

        const child = spawn('cscript.exe', ['//nologo', file], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true
        });

        child.unref();

        // Если процесс успел завершиться раньше таймера, временный файл
        // останется в %TEMP% — это безвредно. В обычном запуске убираем.
        setTimeout(() => {
            try {
                fs.rmSync(file, { force: true });
            } catch {
                // файл уже удалён или занят
            }
        }, 60000).unref();

        return true;
    } catch {
        return false;
    }
}

module.exports = { showNotification };

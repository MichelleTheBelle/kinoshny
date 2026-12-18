// Ежедневный запуск обеих синхронизаций подряд:
// 1) «Буду смотреть» → ../films-data.js
// 2) личные оценки   → ../ratings-data.js
// Один профиль Edge, поэтому запускаем последовательно, а не параллельно.
// В конце — автобэкап данных (sync/backup.js).
// При сбое показываем уведомление Windows (если не передан --no-notify).
//
// Запуск: node daily.js --headless

const path = require('path');
const { spawnSync } = require('child_process');
const { showNotification } = require('./notify');
const { runAutoBackup } = require('./backup');

const args = process.argv.slice(2);
const scripts = ['update.js', 'ratings.js'];
const failures = [];
let exitCode = 0;

for (const script of scripts) {
    console.log(`\n=== ${script} ===`);

    // Дочерние скрипты не уведомляют и не делают бэкап сами: одно итоговое
    // уведомление показывает daily.js, и один общий бэкап — тоже он.
    const result = spawnSync(
        process.execPath,
        [path.join(__dirname, script), ...args, '--no-notify', '--no-backup'],
        {
            cwd: __dirname,
            stdio: 'inherit'
        }
    );

    if (result.error) {
        console.error(`Не удалось запустить ${script}:`, result.error.message);
        failures.push(`${script}: ${result.error.message}`);
        exitCode = exitCode || 1;
    } else if (result.status !== 0) {
        failures.push(`${script}: код ${result.status}`);
        exitCode = exitCode || result.status || 1;
    }
}

// Бэкап делаем даже при частичном сбое: то, что успело обновиться, сохранится.
if (!args.includes('--no-backup')) {
    try {
        runAutoBackup();
    } catch (error) {
        console.error('Автобэкап не создан:', error.message);
    }
}

if (exitCode && !args.includes('--no-notify')) {
    const reason = failures.join('; ') || `код ${exitCode}`;
    showNotification(
        'Киношный: синхронизация не удалась',
        `Не обновилось: ${reason}. Подробности: sync\\last-run.log и sync\\ratings-last-run.log. Данные в приложении остались прежними.`
    );
}

process.exitCode = exitCode;

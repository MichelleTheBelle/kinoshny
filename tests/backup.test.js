const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const backup = require('../sync/backup.js');

function makeEnv() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kino-backup-'));
    const rootDir = path.join(base, 'app');
    const syncDir = path.join(rootDir, 'sync');
    const backupDir = path.join(rootDir, 'backups');
    fs.mkdirSync(syncDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'films-data.js'), 'window.KINOPOISK_WATCHLIST = {"films": [1]};\n');
    fs.writeFileSync(path.join(rootDir, 'ratings-data.js'), 'window.KINOPOISK_RATINGS = {"ratings": [1]};\n');
    return {
        base,
        rootDir,
        syncDir,
        backupDir,
        options: {
            rootDir,
            syncDir,
            backupDir,
            files: ['films-data.js', 'ratings-data.js'],
            keep: 2,
            log: () => {}
        },
        cleanup() {
            fs.rmSync(base, { recursive: true, force: true });
        }
    };
}

test('formatBackupName и имена копий', () => {
    assert.equal(backup.formatBackupName(new Date(2026, 0, 5, 9, 7, 3)), '2026-01-05_09-07-03');
    assert.equal(backup.localDateKey(new Date(2026, 11, 18, 23, 59)), '2026-12-18');
});

test('createBackup сохраняет файлы, манифест с sha256 и размерами', () => {
    const env = makeEnv();
    try {
        const result = backup.createBackup({ ...env.options, now: new Date(2026, 0, 1, 10, 0, 0) });

        assert.equal(result.skipped, false);
        assert.equal(result.backup.name, '2026-01-01_10-00-00');
        assert.equal(result.backup.files.length, 2);
        assert.equal(result.backup.totalBytes, result.backup.files.reduce((sum, file) => sum + file.bytes, 0));
        assert.match(result.backup.files[0].sha256, /^[0-9a-f]{64}$/);

        const dir = path.join(env.backupDir, '2026-01-01_10-00-00');
        const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
        assert.equal(manifest.name, '2026-01-01_10-00-00');
        assert.equal(manifest.files.length, 2);
        assert.equal(
            fs.readFileSync(path.join(dir, 'films-data.js'), 'utf8'),
            fs.readFileSync(path.join(env.rootDir, 'films-data.js'), 'utf8')
        );
        // Временных папок не осталось.
        assert.equal(fs.readdirSync(env.backupDir).filter(name => name.startsWith('.tmp-')).length, 0);

        const list = backup.listBackups({ backupDir: env.backupDir });
        assert.equal(list.length, 1);
        assert.equal(list[0].name, '2026-01-01_10-00-00');
        assert.equal(list[0].files.length, 2);
    } finally {
        env.cleanup();
    }
});

test('повторный бэкап без изменений пропускается, force создаёт копию', () => {
    const env = makeEnv();
    try {
        backup.createBackup({ ...env.options, now: new Date(2026, 0, 1, 10, 0, 0) });

        const second = backup.createBackup({ ...env.options, now: new Date(2026, 0, 1, 11, 0, 0) });
        assert.equal(second.skipped, true);
        assert.equal(second.reason, 'unchanged');
        assert.equal(second.latest.name, '2026-01-01_10-00-00');

        const forced = backup.createBackup({ ...env.options, now: new Date(2026, 0, 1, 11, 0, 0), force: true });
        assert.equal(forced.skipped, false);
        assert.equal(backup.listBackups({ backupDir: env.backupDir }).length, 2);
    } finally {
        env.cleanup();
    }
});

test('ротация удаляет старые копии сверх keep, но оставляет новые', () => {
    const env = makeEnv();
    try {
        let previous = new Date(2026, 0, 1, 10, 0, 0).getTime();

        for (let i = 1; i <= 3; i++) {
            fs.writeFileSync(path.join(env.rootDir, 'films-data.js'), `window.X = ${i};\n`);
            const result = backup.createBackup({
                ...env.options,
                now: new Date(previous + i * 1000)
            });
            assert.equal(result.skipped, false);
        }

        const names = backup.listBackups({ backupDir: env.backupDir }).map(item => item.name);

        assert.equal(names.length, 2);
        assert.ok(!names.includes('2026-01-01_10-00-01'));
        assert.ok(names.includes('2026-01-01_10-00-02'));
        assert.ok(names.includes('2026-01-01_10-00-03'));
        assert.ok(!fs.existsSync(path.join(env.backupDir, '2026-01-01_10-00-01')));
    } finally {
        env.cleanup();
    }
});

test('дубликат имени в ту же секунду получает суффикс, а не перезаписывает копию', () => {
    const env = makeEnv();
    try {
        const now = new Date(2026, 0, 1, 10, 0, 0);
        backup.createBackup({ ...env.options, now, force: true, label: 'a' });
        const second = backup.createBackup({ ...env.options, now, force: true, label: 'a' });

        assert.equal(second.skipped, false);
        assert.equal(second.backup.name, '2026-01-01_10-00-00-a-2');
    } finally {
        env.cleanup();
    }
});

test('restoreBackup возвращает данные и делает страховочную копию', () => {
    const env = makeEnv();
    try {
        const created = backup.createBackup({ ...env.options, now: new Date(2026, 0, 1, 10, 0, 0) });
        assert.equal(created.skipped, false);

        // Меняем оба файла после бэкапа.
        fs.writeFileSync(path.join(env.rootDir, 'films-data.js'), 'испорчено');
        fs.writeFileSync(path.join(env.rootDir, 'ratings-data.js'), 'тоже испорчено');

        const result = backup.restoreBackup(created.backup.name, env.options);
        assert.equal(result.name, created.backup.name);
        assert.deepEqual(result.restored, ['films-data.js', 'ratings-data.js']);
        assert.ok(result.safetyBackup);

        assert.equal(
            fs.readFileSync(path.join(env.rootDir, 'films-data.js'), 'utf8'),
            'window.KINOPOISK_WATCHLIST = {"films": [1]};\n'
        );
        assert.equal(
            fs.readFileSync(path.join(env.rootDir, 'ratings-data.js'), 'utf8'),
            'window.KINOPOISK_RATINGS = {"ratings": [1]};\n'
        );

        // Страховочная копия содержит испорченное состояние, чтобы можно было откатиться.
        const safetyDir = path.join(env.backupDir, result.safetyBackup);
        assert.equal(fs.readFileSync(path.join(safetyDir, 'films-data.js'), 'utf8'), 'испорчено');
        assert.match(result.safetyBackup, /-before-restore$/);

        // Без страховочной копии — по флагу.
        const result2 = backup.restoreBackup(created.backup.name, { ...env.options, safetyBackup: false });
        assert.equal(result2.safetyBackup, null);
    } finally {
        env.cleanup();
    }
});

test('restoreBackup отклоняет плохие имена, отсутствующие и повреждённые копии', () => {
    const env = makeEnv();
    try {
        for (const bad of ['../etc', 'a/b', '', '..', 'имя с пробелом', null]) {
            assert.throws(
                () => backup.restoreBackup(bad, env.options),
                error => error.code === 'BAD_NAME'
            );
        }

        assert.throws(
            () => backup.restoreBackup('2026-01-01_10-00-00', env.options),
            error => error.code === 'NOT_FOUND'
        );

        const created = backup.createBackup({ ...env.options, now: new Date(2026, 0, 1, 10, 0, 0) });
        const copied = path.join(env.backupDir, created.backup.name, 'films-data.js');
        fs.writeFileSync(copied, 'подменено');

        assert.throws(
            () => backup.restoreBackup(created.backup.name, env.options),
            error => error.code === 'CORRUPT'
        );
        // Исходные файлы приложения не пострадали.
        assert.equal(
            fs.readFileSync(path.join(env.rootDir, 'films-data.js'), 'utf8'),
            'window.KINOPOISK_WATCHLIST = {"films": [1]};\n'
        );
    } finally {
        env.cleanup();
    }
});

test('createBackup без файлов и с небезопасными именами ничего не делает', () => {
    const env = makeEnv();
    try {
        const empty = backup.createBackup({
            ...env.options,
            files: ['../нет-такого.js', 'missing.js']
        });
        assert.equal(empty.skipped, true);
        assert.equal(empty.reason, 'no-files');

        const unsafe = backup.createBackup({
            ...env.options,
            files: ['../films-data.js', 'sub/ratings-data.js', '..\\secret.js', 'ok-name.js']
        });
        assert.equal(unsafe.skipped, true);
        assert.equal(unsafe.reason, 'no-files');
    } finally {
        env.cleanup();
    }
});

test('runAutoBackup пишет backup.log и читает настройки из config.json', () => {
    const env = makeEnv();
    try {
        fs.writeFileSync(path.join(env.syncDir, 'config.json'), JSON.stringify({
            backup: { dir: '../backups', keep: 3, files: ['films-data.js'], dailyAt: '04:30' }
        }));

        const result = backup.runAutoBackup({ rootDir: env.rootDir, syncDir: env.syncDir });

        assert.equal(result.skipped, false);
        assert.equal(result.backup.files.length, 1);
        assert.equal(result.backup.files[0].name, 'films-data.js');

        const logFile = path.join(env.syncDir, 'backup.log');
        assert.ok(fs.existsSync(logFile));
        assert.match(fs.readFileSync(logFile, 'utf8'), /Бэкап: сохранён/);

        // Второй запуск подряд — без изменений, тоже отмечается в логе.
        const again = backup.runAutoBackup({ rootDir: env.rootDir, syncDir: env.syncDir });
        assert.equal(again.skipped, true);
        assert.match(fs.readFileSync(logFile, 'utf8'), /данные не изменились/);
        assert.equal(backup.loadBackupConfig({ rootDir: env.rootDir, syncDir: env.syncDir }).dailyAt, '04:30');
    } finally {
        env.cleanup();
    }
});

test('isScheduledBackupDue: плановый бэкап раз в сутки после dailyAt', () => {
    assert.deepEqual(backup.parseTimeOfDay('03:00'), { hours: 3, minutes: 0 });
    assert.deepEqual(backup.parseTimeOfDay('23:59'), { hours: 23, minutes: 59 });
    assert.equal(backup.parseTimeOfDay('24:00'), null);
    assert.equal(backup.parseTimeOfDay('abc'), null);

    const before = new Date(2026, 4, 10, 2, 59);
    const at = new Date(2026, 4, 10, 3, 0);
    const after = new Date(2026, 4, 10, 15, 30);
    const yesterday = backup.localDateKey(new Date(2026, 4, 9, 15, 30));
    const today = backup.localDateKey(at);

    assert.equal(backup.isScheduledBackupDue(before, yesterday, '03:00'), false);
    assert.equal(backup.isScheduledBackupDue(at, yesterday, '03:00'), true);
    assert.equal(backup.isScheduledBackupDue(after, yesterday, '03:00'), true);
    assert.equal(backup.isScheduledBackupDue(after, today, '03:00'), false);
    // Некорректное время → 03:00: вчера бэкапа не было — пора, сегодня уже был — нет.
    assert.equal(backup.isScheduledBackupDue(after, yesterday, '25:00'), true);
    assert.equal(backup.isScheduledBackupDue(after, today, '25:00'), false);
});

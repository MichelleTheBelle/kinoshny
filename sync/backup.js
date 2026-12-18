// Автобэкап данных приложения: films-data.js и ratings-data.js.
// Копии лежат в backups/<время>/, внутрь пишется manifest.json с размерами
// и sha256. Одинаковые подряд копии не создаются, старые обрезаются по keep.
// Используется после синхронизации (daily.js, update.js, ratings.js),
// локальным сервером (по расписанию и по кнопке) и вручную: node backup.js.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createLogger } = require('./logging');

const DEFAULT_FILES = ['films-data.js', 'ratings-data.js'];
const DEFAULT_KEEP = 14;
const DEFAULT_SCHEDULE = '03:00';
const MANIFEST_NAME = 'manifest.json';
const BACKUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BACKUP_DIR_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}/;

function loadBackupConfig(options = {}) {
    const syncDir = options.syncDir || __dirname;
    const rootDir = options.rootDir || path.resolve(syncDir, '..');
    let config = {};

    try {
        config = JSON.parse(fs.readFileSync(path.join(syncDir, 'config.json'), 'utf8'));
    } catch {
        config = {};
    }

    const backup = config.backup || {};
    const keep = Number(options.keep ?? backup.keep);

    return {
        syncDir,
        rootDir,
        backupDir: options.backupDir || path.resolve(syncDir, backup.dir || '../backups'),
        keep: Number.isFinite(keep) && keep > 0 ? Math.floor(keep) : DEFAULT_KEEP,
        files: Array.isArray(options.files)
            ? options.files
            : (Array.isArray(backup.files) && backup.files.length ? backup.files : DEFAULT_FILES),
        dailyAt: options.dailyAt || backup.dailyAt || DEFAULT_SCHEDULE
    };
}

function resolveOptions(options = {}) {
    const cfg = loadBackupConfig(options);

    return {
        syncDir: options.syncDir || cfg.syncDir,
        rootDir: options.rootDir || cfg.rootDir,
        backupDir: options.backupDir || cfg.backupDir,
        keep: options.keep != null && Number(options.keep) > 0 ? Math.floor(Number(options.keep)) : cfg.keep,
        files: Array.isArray(options.files) ? options.files : cfg.files,
        dailyAt: options.dailyAt || cfg.dailyAt
    };
}

function sha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function pad(value) {
    return String(value).padStart(2, '0');
}

// Локальное время — так имена копий понятны человеку и сортируются по времени.
function formatBackupName(now = new Date()) {
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_` +
        `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

function localDateKey(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function signatureOf(files) {
    return (files || [])
        .map(file => `${file.name}:${file.sha256}`)
        .sort()
        .join('|');
}

function listBackups(options = {}) {
    const backupDir = options.backupDir || options.dir;
    if (!backupDir) return [];

    let entries;

    try {
        entries = fs.readdirSync(backupDir, { withFileTypes: true });
    } catch {
        return [];
    }

    const result = [];

    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || !BACKUP_DIR_RE.test(entry.name)) continue;

        try {
            const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, entry.name, MANIFEST_NAME), 'utf8'));
            result.push({
                name: entry.name,
                createdAt: manifest.createdAt || '',
                files: Array.isArray(manifest.files) ? manifest.files : [],
                totalBytes: Number(manifest.totalBytes) || 0
            });
        } catch {
            // не бэкап или повреждён — пропускаем
        }
    }

    result.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.name.localeCompare(a.name));
    return result;
}

function pruneBackups(options = {}) {
    const backupDir = options.backupDir || options.dir;
    const keep = Math.max(1, Math.floor(Number(options.keep) || DEFAULT_KEEP));
    const backups = listBackups({ backupDir });
    const removed = [];

    for (const backup of backups.slice(keep)) {
        try {
            fs.rmSync(path.join(backupDir, backup.name), { recursive: true, force: true });
            removed.push(backup.name);
        } catch {
            // не смогли удалить — попробуем в следующий раз
        }
    }

    return removed;
}

function safeFileNames(files) {
    return (files || []).filter(name =>
        typeof name === 'string' &&
        BACKUP_NAME_RE.test(name) &&
        !name.includes('..')
    );
}

function createBackup(options = {}) {
    const cfg = resolveOptions(options);
    const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
    const force = options.force === true;
    const log = options.log || (() => {});
    const label = options.label ? String(options.label).replace(/[^A-Za-z0-9_-]+/g, '-') : '';

    fs.mkdirSync(cfg.backupDir, { recursive: true });

    const entries = [];

    for (const name of safeFileNames(cfg.files)) {
        let data;

        try {
            data = fs.readFileSync(path.join(cfg.rootDir, name));
        } catch {
            continue;
        }

        entries.push({ name, bytes: data.length, sha256: sha256(data), data });
    }

    if (!entries.length) {
        log('Бэкап: нет файлов для резервной копии');
        return { skipped: true, reason: 'no-files' };
    }

    const signature = signatureOf(entries);
    const latest = listBackups({ backupDir: cfg.backupDir })[0];

    // Ежедневный запуск без изменений не плодит одинаковые копии.
    if (!force && latest && signatureOf(latest.files) === signature) {
        log(`Бэкап: данные не изменились с ${latest.name}, новая копия не нужна`);
        return { skipped: true, reason: 'unchanged', latest };
    }

    const baseName = formatBackupName(now) + (label ? `-${label}` : '');
    let name = baseName;
    for (let index = 2; fs.existsSync(path.join(cfg.backupDir, name)); index++) {
        name = `${baseName}-${index}`;
    }

    const finalDir = path.join(cfg.backupDir, name);
    const tmpDir = path.join(cfg.backupDir, `.tmp-${name}-${process.pid}`);
    const files = entries.map(({ name: fileName, bytes, sha256: hash }) => ({ name: fileName, bytes, sha256: hash }));
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    const manifest = { name, createdAt: now.toISOString(), files, totalBytes };

    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
        for (const entry of entries) {
            fs.writeFileSync(path.join(tmpDir, entry.name), entry.data);
        }

        fs.writeFileSync(path.join(tmpDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
        fs.renameSync(tmpDir, finalDir);
    } catch (error) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        throw error;
    }

    const pruned = pruneBackups({ backupDir: cfg.backupDir, keep: cfg.keep });
    const backup = { ...manifest, path: finalDir };
    log(`Бэкап: сохранён ${name} (${files.map(file => file.name).join(', ')}${pruned.length ? `; удалены старые: ${pruned.join(', ')}` : ''})`);

    return { skipped: false, backup, pruned };
}

// Вернёт данные из копии name в корень приложения. Перед восстановлением
// текущее состояние сохраняется отдельной копией *-before-restore, чтобы
// ошибочное восстановление можно было откатить.
function restoreBackup(name, options = {}) {
    const cfg = resolveOptions(options);
    const log = options.log || (() => {});
    const safeName = String(name || '');

    if (!BACKUP_NAME_RE.test(safeName) || safeName.includes('..')) {
        const error = new Error('Некорректное имя резервной копии');
        error.code = 'BAD_NAME';
        throw error;
    }

    const dir = path.join(cfg.backupDir, safeName);
    let manifest;

    try {
        manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), 'utf8'));
    } catch {
        const error = new Error('Резервная копия не найдена');
        error.code = 'NOT_FOUND';
        throw error;
    }

    const files = (Array.isArray(manifest.files) ? manifest.files : [])
        .filter(file => file && safeFileNames([file.name]).length === 1);
    const payload = [];

    for (const file of files) {
        let data;

        try {
            data = fs.readFileSync(path.join(dir, file.name));
        } catch {
            const error = new Error(`В копии нет файла ${file.name}`);
            error.code = 'CORRUPT';
            throw error;
        }

        if (file.sha256 && sha256(data) !== file.sha256) {
            const error = new Error(`Файл ${file.name} в копии повреждён`);
            error.code = 'CORRUPT';
            throw error;
        }

        payload.push({ name: file.name, data });
    }

    if (!payload.length) {
        const error = new Error('В копии нет файлов для восстановления');
        error.code = 'CORRUPT';
        throw error;
    }

    let safetyBackup = null;

    if (options.safetyBackup !== false) {
        const safety = createBackup({ ...cfg, force: true, label: 'before-restore', log });
        if (!safety.skipped) safetyBackup = safety.backup.name;
    }

    const restored = [];

    for (const file of payload) {
        const targetPath = path.join(cfg.rootDir, file.name);
        const tmpPath = targetPath + '.restore.tmp';

        fs.writeFileSync(tmpPath, file.data);
        fs.rmSync(targetPath, { force: true });
        fs.renameSync(tmpPath, targetPath);
        restored.push(file.name);
    }

    log(`Восстановление: из ${safeName} восстановлены ${restored.join(', ')}${safetyBackup ? `; прежнее состояние — в ${safetyBackup}` : ''}`);
    return { name: safeName, restored, safetyBackup };
}

function runAutoBackup(options = {}) {
    const cfg = resolveOptions(options);
    const log = options.log || createLogger(options.logFile || path.join(cfg.syncDir, 'backup.log'));

    return createBackup({
        ...options,
        rootDir: cfg.rootDir,
        syncDir: cfg.syncDir,
        backupDir: cfg.backupDir,
        keep: cfg.keep,
        files: cfg.files,
        log
    });
}

function parseTimeOfDay(value) {
    const match = String(value || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;

    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours > 23 || minutes > 59) return null;
    return { hours, minutes };
}

// Пора ли делать плановый бэкап: время dailyAt уже наступило, а сегодня
// плановый бэкап ещё не делали.
function isScheduledBackupDue(now, lastDateKey, at = DEFAULT_SCHEDULE) {
    const time = parseTimeOfDay(at) || parseTimeOfDay(DEFAULT_SCHEDULE);
    const minutesNow = now.getHours() * 60 + now.getMinutes();
    return minutesNow >= time.hours * 60 + time.minutes && lastDateKey !== localDateKey(now);
}

if (require.main === module) {
    try {
        const force = process.argv.slice(2).includes('--force');
        const result = runAutoBackup({ force });

        if (result.skipped) {
            console.log(result.reason === 'unchanged'
                ? `Бэкап не нужен: данные не изменились с ${result.latest.name}.`
                : 'Бэкап не создан: нет файлов данных.');
        } else {
            console.log(`Бэкап создан: ${result.backup.path} (${result.backup.files.length} файла, ${result.backup.totalBytes} байт).`);
        }
    } catch (error) {
        console.error('Не удалось сделать бэкап:', error.message);
        process.exitCode = 1;
    }
}

module.exports = {
    DEFAULT_FILES,
    DEFAULT_KEEP,
    DEFAULT_SCHEDULE,
    loadBackupConfig,
    resolveOptions,
    formatBackupName,
    localDateKey,
    listBackups,
    pruneBackups,
    createBackup,
    restoreBackup,
    runAutoBackup,
    parseTimeOfDay,
    isScheduledBackupDue
};

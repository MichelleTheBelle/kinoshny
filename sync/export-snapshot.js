// Экспорт текущих данных синхронизации в KinoSnapshot v1
// (../kinoshny-snapshot.json) — один файл, который можно открыть/импортировать
// в приложении на телефоне или другом компьютере.
//
// Вызывается автоматически из update.js и ratings.js после записи данных.
// Вручную: node export-snapshot.js

const fs = require('fs');
const path = require('path');
const { readDataFile } = require('./data-files');
const snapshotLogic = require('../site/logic/snapshot.js');

const DEFAULT_OUTPUT = '../kinoshny-snapshot.json';

function readSnapshotConfig(syncDir) {
    try {
        const config = JSON.parse(fs.readFileSync(path.join(syncDir, 'config.json'), 'utf8'));
        return config && typeof config.snapshot === 'object' && config.snapshot ? config.snapshot : {};
    } catch {
        return {};
    }
}

function buildSnapshotFromDataFiles(options = {}) {
    const rootDir = path.resolve(options.rootDir || path.join(__dirname, '..'));
    const watchlist = readDataFile(path.join(rootDir, options.watchlistFile || 'films-data.js'));
    const ratings = readDataFile(path.join(rootDir, options.ratingsFile || 'ratings-data.js'));

    return snapshotLogic.buildSnapshot({
        watchlist,
        ratings,
        source: options.source || 'sync',
        now: options.now || new Date()
    });
}

function writeFileAtomic(filePath, content) {
    const tmpPath = `${filePath}.tmp`;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmpPath, content, 'utf8');

    try {
        fs.rmSync(filePath, { force: true });
    } catch {
        // файла могло не быть
    }

    fs.renameSync(tmpPath, filePath);
    return filePath;
}

function writeSnapshotFile(options = {}) {
    const rootDir = path.resolve(options.rootDir || path.join(__dirname, '..'));
    const outputPath = path.resolve(
        options.outputPath || path.join(rootDir, snapshotLogic.EXPORT_FILENAME)
    );
    const snapshot = options.snapshot || buildSnapshotFromDataFiles({ ...options, rootDir });

    if (!snapshot) {
        return { ok: false, reason: 'no-data', path: outputPath };
    }

    const content = JSON.stringify(snapshot) + '\n';
    writeFileAtomic(outputPath, content);

    return {
        ok: true,
        path: outputPath,
        bytes: Buffer.byteLength(content, 'utf8'),
        snapshot,
        stats: snapshotLogic.snapshotStats(snapshot)
    };
}

// Читает настройки из sync/config.json (блок snapshot) и пишет снимок.
// Путь в конфиге указывается относительно папки sync, как и у остальных файлов.
function exportSnapshot(options = {}) {
    const syncDir = path.resolve(options.syncDir || __dirname);
    const config = options.config || readSnapshotConfig(syncDir);
    const rootDir = path.resolve(options.rootDir || path.join(syncDir, '..'));
    const configuredOutput = config.output || DEFAULT_OUTPUT;
    const outputPath = options.outputPath || path.resolve(syncDir, configuredOutput);

    return writeSnapshotFile({ ...options, rootDir, outputPath });
}

module.exports = {
    DEFAULT_OUTPUT,
    readSnapshotConfig,
    buildSnapshotFromDataFiles,
    writeSnapshotFile,
    exportSnapshot
};

if (require.main === module) {
    try {
        const result = exportSnapshot();

        if (!result.ok) {
            console.error('Нет данных для снимка: сначала выполните синхронизацию.');
            process.exitCode = 1;
        } else {
            const { stats } = result;
            console.log(`Снимок записан: ${result.path}`);
            console.log(`Фильмов: ${stats.films}${stats.hasRatings ? `, оценок: ${stats.ratings}` : ''}, размер: ${result.bytes} байт`);
        }
    } catch (error) {
        console.error('Не удалось записать снимок:', error.message);
        process.exitCode = 1;
    }
}

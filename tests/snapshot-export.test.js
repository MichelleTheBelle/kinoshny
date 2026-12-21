const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const snapshotLogic = require('../site/logic/snapshot.js');
const dataFiles = require('../sync/data-files.js');
const exporter = require('../sync/export-snapshot.js');

function makeEnv() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kino-export-'));
    const rootDir = path.join(base, 'app');
    const syncDir = path.join(rootDir, 'sync');
    fs.mkdirSync(syncDir, { recursive: true });

    dataFiles.writeScriptFile(
        path.join(rootDir, 'films-data.js'),
        dataFiles.serializeDataScript('KINOPOISK_WATCHLIST', {
            updatedAt: '2026-05-01T10:00:00.000Z',
            source: 'https://kp/watchlist',
            expectedTotal: 2,
            complete: true,
            changes: {
                comparedAt: '2026-05-01T09:59:00.000Z',
                added: 0,
                removed: 0,
                changed: 0
            },
            films: [
                { kpId: 1, name: 'Фильм A', year: '2020', genres: ['драма'] },
                { kpId: 2, name: 'Фильм B', year: '2021', genres: ['комедия'] }
            ]
        })
    );
    dataFiles.writeScriptFile(
        path.join(rootDir, 'ratings-data.js'),
        dataFiles.serializeDataScript('KINOPOISK_RATINGS', {
            updatedAt: '2026-05-02T10:00:00.000Z',
            source: 'https://kp/ratings',
            total: 2,
            ratings: [
                { kpId: 1, rating: 8, ratedAt: '2024-01-01T00:00:00.000Z', genres: [] },
                { kpId: 2, rating: 9, ratedAt: '2024-02-01T00:00:00.000Z', genres: [] }
            ]
        })
    );

    return {
        base,
        rootDir,
        syncDir,
        cleanup() {
            fs.rmSync(base, { recursive: true, force: true });
        }
    };
}

test('buildSnapshotFromDataFiles читает films-data.js и ratings-data.js в KinoSnapshot v1', () => {
    const env = makeEnv();

    try {
        const snapshot = exporter.buildSnapshotFromDataFiles({
            rootDir: env.rootDir,
            now: new Date('2026-05-03T12:00:00.000Z')
        });

        assert.equal(snapshot.format, 'kinoshny-snapshot');
        assert.equal(snapshot.schemaVersion, 1);
        assert.equal(snapshot.exportedAt, '2026-05-03T12:00:00.000Z');
        assert.equal(snapshot.source, 'sync');
        assert.equal(snapshot.watchlist.films.length, 2);
        assert.deepEqual(snapshot.watchlist.changes, {
            comparedAt: '2026-05-01T09:59:00.000Z',
            added: 0,
            removed: 0,
            changed: 0
        });
        assert.equal(snapshot.ratings.ratings.length, 2);

        // Снимок проходит собственную проверку приложения.
        const parsed = snapshotLogic.parseSnapshot(JSON.stringify(snapshot));
        assert.equal(parsed.ok, true);
        assert.equal(snapshotLogic.snapshotStats(parsed.snapshot).films, 2);

        assert.equal(exporter.buildSnapshotFromDataFiles({
            rootDir: path.join(env.base, 'empty'),
            now: new Date('2026-05-03T12:00:00.000Z')
        }), null);
    } finally {
        env.cleanup();
    }
});

test('writeSnapshotFile пишет валидный JSON атомарно и сообщает статистику', () => {
    const env = makeEnv();

    try {
        const result = exporter.writeSnapshotFile({
            rootDir: env.rootDir,
            now: new Date('2026-05-03T12:00:00.000Z')
        });

        assert.equal(result.ok, true);
        assert.equal(result.path, path.join(env.rootDir, 'kinoshny-snapshot.json'));
        assert.equal(fs.existsSync(result.path + '.tmp'), false);
        assert.equal(result.stats.films, 2);
        assert.equal(result.stats.ratings, 2);
        assert.equal(result.bytes, fs.statSync(result.path).size);

        const parsed = snapshotLogic.parseSnapshot(fs.readFileSync(result.path, 'utf8'));
        assert.equal(parsed.ok, true);
        assert.equal(parsed.snapshot.ratings.ratings[0].rating, 8);

        // Повторная запись перезаписывает файл без временных хвостов.
        const again = exporter.writeSnapshotFile({ rootDir: env.rootDir });
        assert.equal(again.ok, true);
        assert.deepEqual(fs.readdirSync(env.rootDir).sort(), ['films-data.js', 'kinoshny-snapshot.json', 'ratings-data.js', 'sync']);
    } finally {
        env.cleanup();
    }
});

test('exportSnapshot читает блок snapshot из sync/config.json и уважает свой outputPath', () => {
    const env = makeEnv();

    try {
        fs.writeFileSync(path.join(env.syncDir, 'config.json'), JSON.stringify({
            snapshot: { output: '../saved/my-snapshot.json' }
        }));

        assert.equal(exporter.readSnapshotConfig(env.syncDir).output, '../saved/my-snapshot.json');

        const result = exporter.exportSnapshot({ syncDir: env.syncDir, now: new Date('2026-05-03T12:00:00.000Z') });
        assert.equal(result.ok, true);
        assert.equal(result.path, path.join(env.rootDir, 'saved', 'my-snapshot.json'));
        assert.equal(fs.existsSync(result.path), true);

        const custom = exporter.exportSnapshot({
            syncDir: env.syncDir,
            outputPath: path.join(env.base, 'custom.json'),
            now: new Date('2026-05-04T12:00:00.000Z')
        });
        assert.equal(custom.path, path.join(env.base, 'custom.json'));
        assert.equal(JSON.parse(fs.readFileSync(custom.path, 'utf8')).exportedAt, '2026-05-04T12:00:00.000Z');

        // Нет config.json — берётся путь по умолчанию ../kinoshny-snapshot.json.
        fs.rmSync(path.join(env.syncDir, 'config.json'));
        assert.deepEqual(exporter.readSnapshotConfig(env.syncDir), {});
        const fallback = exporter.exportSnapshot({ syncDir: env.syncDir });
        assert.equal(fallback.path, path.join(env.rootDir, 'kinoshny-snapshot.json'));
    } finally {
        env.cleanup();
    }
});

test('без данных exportSnapshot возвращает no-data и не создаёт файл', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kino-export-empty-'));
    const syncDir = path.join(base, 'sync');
    fs.mkdirSync(syncDir, { recursive: true });

    try {
        const result = exporter.exportSnapshot({ syncDir });
        assert.equal(result.ok, false);
        assert.equal(result.reason, 'no-data');
        assert.equal(fs.existsSync(path.join(base, 'kinoshny-snapshot.json')), false);
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

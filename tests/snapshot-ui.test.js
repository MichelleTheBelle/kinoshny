const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const snapshotLogic = require('../site/logic/snapshot.js');
const uiSource = fs.readFileSync(path.join(__dirname, '..', 'site', 'js', 'snapshot-ui.js'), 'utf8');

const FILMS = {
    updatedAt: '2026-01-01',
    source: '',
    expectedTotal: 1,
    complete: true,
    films: [{
        kpId: 1, name: 'A', year: '', director: '', duration: '',
        kpRating: null, genres: [], countries: []
    }]
};
const RATINGS = {
    updatedAt: '2026-01-02',
    source: '',
    total: 1,
    ratings: [{
        kpId: 1, rating: 8, type: 'film', name: '', genres: [], directors: []
    }]
};

function makeSnapshot(sections = { watchlist: FILMS, ratings: RATINGS }) {
    return {
        format: 'kinoshny-snapshot',
        schemaVersion: 1,
        exportedAt: '2026-05-03T12:00:00.000Z',
        source: 'sync',
        ...sections
    };
}

function setup({ stored = null, payloads = { watchlist: FILMS, ratings: RATINGS }, persistResult = true } = {}) {
    const toasts = [];
    const applied = [];
    const events = [];
    let savedRecord = stored;
    let currentBlob = null;
    let currentFileReader = null;

    const input = {
        value: 'old',
        click() { events.push('input-click'); }
    };
    const link = {
        href: '',
        download: '',
        click() { events.push(['link-click', this.download, this.href]); }
    };

    class FakeFileReader {
        constructor() {
            currentFileReader = this;
            this.result = null;
            this.onload = null;
            this.onerror = null;
        }

        readAsText(file) {
            events.push(['read', file.name]);
            queueMicrotask(() => {
                if (file.failRead) {
                    if (this.onerror) this.onerror();
                    return;
                }
                this.result = file.text;
                if (this.onload) this.onload();
            });
        }
    }

    class FakeBlob {
        constructor(parts, options) {
            this.parts = parts;
            this.options = options;
        }
    }

    const store = {
        async load() {
            events.push('store-load');
            return savedRecord;
        },
        async save(snapshot) {
            events.push('store-save');
            savedRecord = { snapshot, savedAt: '2026-05-03T12:00:00.000Z' };
            return { ok: true, persistent: persistResult, savedAt: savedRecord.savedAt };
        },
        async persist() {
            events.push('store-persist');
            return persistResult;
        }
    };

    const context = {
        KinoLogic: { snapshot: snapshotLogic },
        KinoSnapshots: store,
        KinoDataSource: {
            async gatherPayloads() {
                events.push('gather');
                return {
                    watchlist: { payload: payloads.watchlist },
                    ratings: { payload: payloads.ratings }
                };
            }
        },
        KinoUI: {
            toast(message, options) {
                toasts.push({ message, type: options && options.type });
            }
        },
        FileReader: FakeFileReader,
        Blob: FakeBlob,
        URL: {
            createObjectURL(blob) {
                currentBlob = blob;
                return 'blob:kinoshny';
            },
            revokeObjectURL(url) {
                events.push(['revoke', url]);
            }
        },
        document: {
            getElementById(id) {
                return id === 'snapshotFile' ? input : null;
            },
            createElement(tag) {
                assert.equal(tag, 'a');
                return link;
            },
            body: {
                appendChild(node) { events.push(['append', node]); },
                removeChild(node) { events.push(['remove', node]); }
            }
        },
        setTimeout(fn) {
            fn();
            return 0;
        },
        console
    };

    context.window = context;
    vm.createContext(context);
    vm.runInContext(uiSource, context, { filename: 'snapshot-ui.js' });

    return {
        context,
        toasts,
        applied,
        events,
        store,
        input,
        link,
        persistResult,
        getStored: () => savedRecord,
        getBlob: () => currentBlob,
        getReader: () => currentFileReader
    };
}

function fileFrom(value, options = {}) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return {
        name: options.name || 'kinoshny-snapshot.json',
        size: options.size !== undefined ? options.size : Buffer.byteLength(text, 'utf8'),
        text,
        failRead: options.failRead === true
    };
}

test('импорт снимка: валидный файл сохраняется, применяется и показывает статистику', async () => {
    const env = setup();
    env.context.KinoSnapshotUI.setApplyHandler((snapshot, meta) => {
        env.applied.push({ snapshot, meta });
    });

    const result = await env.context.KinoSnapshotUI.importFile(fileFrom(makeSnapshot()));
    assert.equal(result.ok, true);

    const stored = env.getStored();
    assert.deepEqual(stored.snapshot, makeSnapshot());
    assert.equal(stored.snapshot.format, 'kinoshny-snapshot');
    assert.equal(env.applied.length, 1);
    assert.deepEqual(env.applied[0].snapshot, makeSnapshot());
    assert.deepEqual(env.applied[0].meta.stats, {
        hasWatchlist: true, hasRatings: true, films: 1, ratings: 1, complete: true
    });

    const toast = env.toasts.at(-1);
    assert.equal(toast.type, 'success');
    assert.match(toast.message, /Снимок загружен \(фильмов: 1, оценок: 1\)\./);
    assert.ok(env.events.includes('store-persist'));
});

test('импорт снимка только с одной секцией не затирает прежнюю вторую секцию в браузере', async () => {
    const storedRatings = makeSnapshot({ ratings: RATINGS });
    delete storedRatings.watchlist;
    const env = setup({ stored: { snapshot: storedRatings, savedAt: '2026-01-01T00:00:00.000Z' } });

    const incoming = makeSnapshot({ watchlist: FILMS });
    delete incoming.ratings;
    const result = await env.context.KinoSnapshotUI.importFile(fileFrom(incoming));

    assert.equal(result.ok, true);
    const merged = env.getStored().snapshot;
    assert.deepEqual(merged.watchlist, FILMS);
    assert.deepEqual(merged.ratings, RATINGS);
    assert.equal(merged.source, 'sync');
    assert.match(env.toasts.at(-1).message, /Прежние данные из другой секции сохранены/);
});

test('импорт неполного watchlist не затирает прежний полный список в IndexedDB и предупреждает', async () => {
    const partialWatchlist = {
        updatedAt: '2026-06-01',
        source: '',
        expectedTotal: 100,
        complete: false,
        films: [{
            kpId: 2, name: 'B', year: '', director: '', duration: '',
            kpRating: null, genres: [], countries: []
        }]
    };
    const incoming = makeSnapshot({ watchlist: partialWatchlist, ratings: RATINGS });
    const env = setup({ stored: { snapshot: makeSnapshot(), savedAt: '2026-01-01T00:00:00.000Z' } });
    env.context.KinoSnapshotUI.setApplyHandler((snapshot, meta) => {
        env.applied.push({ snapshot, meta });
    });

    const result = await env.context.KinoSnapshotUI.importFile(fileFrom(incoming));
    assert.equal(result.ok, true);

    const stored = env.getStored().snapshot;
    assert.deepEqual(stored.watchlist, FILMS);
    assert.equal(stored.watchlist.complete, true);
    assert.deepEqual(stored.ratings, RATINGS);

    // Страница получает исходный импортированный снимок, а не объединённый для хранилища.
    assert.equal(env.applied.length, 1);
    assert.equal(env.applied[0].snapshot.watchlist.complete, false);
    assert.equal(env.applied[0].snapshot.watchlist.expectedTotal, 100);
    assert.equal(env.applied[0].snapshot.watchlist.films[0].kpId, 2);

    const toast = env.toasts.at(-1);
    assert.equal(toast.type, 'warning');
    assert.match(toast.message, /Прежний полный список «Буду смотреть» сохранён/);
    assert.match(toast.message, /неполн/);
});

test('импорт снимка: ошибки чтения, размера, JSON и формата показываются тостами', async () => {
    const env = setup();
    let appliedCount = 0;
    env.context.KinoSnapshotUI.setApplyHandler(() => { appliedCount++; });

    const tooLarge = await env.context.KinoSnapshotUI.importFile(fileFrom('{}', { size: 50 * 1024 * 1024 + 1 }));
    assert.equal(tooLarge.code, 'TOO_LARGE');
    assert.equal(env.toasts.at(-1).type, 'error');

    const readFail = await env.context.KinoSnapshotUI.importFile(fileFrom('{}', { failRead: true }));
    assert.equal(readFail.code, 'READ_ERROR');
    assert.match(env.toasts.at(-1).message, /Не удалось прочитать файл/);

    const badJson = await env.context.KinoSnapshotUI.importFile(fileFrom('{oops'));
    assert.equal(badJson.ok, false);
    assert.equal(badJson.code, 'INVALID_JSON');
    assert.equal(env.toasts.at(-1).type, 'error');

    const wrong = await env.context.KinoSnapshotUI.importFile(fileFrom({ format: 'other' }));
    assert.equal(wrong.code, 'NOT_SNAPSHOT');

    const noFile = await env.context.KinoSnapshotUI.importFile(null);
    assert.equal(noFile.ok, false);
    assert.equal(noFile.code, 'NO_FILE');

    assert.equal(env.getStored(), null);
    assert.equal(appliedCount, 0);
});

test('импорт без IndexedDB предупреждает о неперсистентности, но применяет снимок', async () => {
    const env = setup({ persistResult: false });
    let applied = 0;
    env.context.KinoSnapshotUI.setApplyHandler(() => { applied++; });

    const result = await env.context.KinoSnapshotUI.importFile(fileFrom(makeSnapshot()));
    assert.equal(result.ok, true);
    assert.equal(applied, 1);
    assert.ok(env.toasts.some(item => item.type === 'warning' && /не сохранил его надолго/.test(item.message)));
});

test('openImport и importFromInput работают с input файла', async () => {
    const env = setup();

    env.context.openSnapshotImport();
    assert.equal(env.input.value, '');
    assert.ok(env.events.includes('input-click'));

    env.input.value = 'C:\\fakepath\\snapshot.json';
    env.input.files = [fileFrom(makeSnapshot())];
    const promise = env.context.importSnapshotFile({ target: env.input });
    assert.equal(env.input.value, '');
    const result = await promise;
    assert.equal(result.ok, true);
});

test('экспорт снимка собирает обе секции и скачивает kinoshny-snapshot.json', async () => {
    const env = setup();
    const result = await env.context.exportSnapshot();

    assert.equal(result.ok, true);
    assert.equal(result.snapshot.format, 'kinoshny-snapshot');
    assert.equal(result.snapshot.source, 'export');
    assert.deepEqual(result.snapshot.watchlist.films, FILMS.films);
    assert.deepEqual(result.snapshot.ratings.ratings, RATINGS.ratings);

    assert.equal(env.link.download, 'kinoshny-snapshot.json');
    assert.equal(env.link.href, 'blob:kinoshny');
    const blob = env.getBlob();
    assert.equal(blob.options.type, 'application/json');
    const downloaded = JSON.parse(blob.parts.join(''));
    assert.equal(downloaded.format, 'kinoshny-snapshot');
    assert.equal(env.toasts.at(-1).type, 'success');
    assert.match(env.toasts.at(-1).message, /фильмов 1, оценок 1/);
    assert.ok(env.events.some(event => Array.isArray(event) && event[0] === 'revoke' && event[1] === 'blob:kinoshny'));
});

test('экспорт без данных и без модулей показывает предупреждение', async () => {
    const env = setup({ payloads: { watchlist: null, ratings: null } });
    const result = await env.context.exportSnapshot();
    assert.equal(result.ok, false);
    assert.equal(env.toasts.at(-1).type, 'warning');
    assert.match(env.toasts.at(-1).message, /Нет данных для экспорта/);

    const bare = setup();
    bare.context.KinoLogic = null;
    const missing = await bare.context.KinoSnapshotUI.importFile(fileFrom(makeSnapshot()));
    assert.equal(missing.code, 'NO_LOGIC');

    const noSource = setup();
    noSource.context.KinoDataSource = null;
    const exportMissing = await noSource.context.exportSnapshot();
    assert.equal(exportMissing.ok, false);
    assert.equal(noSource.toasts.at(-1).type, 'error');
});

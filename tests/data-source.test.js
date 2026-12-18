const test = require('node:test');
const assert = require('node:assert/strict');
const dataSourceModule = require('../site/js/data-source.js');

const FILMS = { updatedAt: '2026-01-01', films: [{ kpId: 1, name: 'A' }] };
const RATINGS = { updatedAt: '2026-01-02', ratings: [{ kpId: 1, rating: 8 }] };
const SNAPSHOT = {
    format: 'kinoshny-snapshot',
    schemaVersion: 1,
    watchlist: FILMS,
    ratings: RATINGS
};

function createSnapshotStore(snapshot = SNAPSHOT, savedAt = '2026-03-01T00:00:00.000Z') {
    return {
        async load() {
            return snapshot ? { snapshot, savedAt, persistent: true } : null;
        }
    };
}

test('file://: сначала legacy-файлы с ../, затем снимок; порядок файлов важен', async () => {
    const requested = [];
    const source = dataSourceModule.createDataSource({
        protocol: 'file:',
        store: createSnapshotStore(),
        loadScript(file, globalName) {
            requested.push([file, globalName]);
            if (file === '../films-data.js') return FILMS;
            if (file === '../ratings-data.js') return null;
            if (file === 'ratings-data.js') return RATINGS;
            return null;
        }
    });

    const result = await source.loadAll();
    assert.equal(result.watchlist.source, 'legacy');
    assert.deepEqual(result.watchlist.payload, FILMS);
    assert.equal(result.ratings.source, 'legacy');
    assert.deepEqual(result.ratings.payload, RATINGS);
    assert.deepEqual(requested, [
        ['../films-data.js', 'KINOPOISK_WATCHLIST'],
        ['../ratings-data.js', 'KINOPOISK_RATINGS'],
        ['ratings-data.js', 'KINOPOISK_RATINGS']
    ]);
    assert.equal(await source.isLocalServer(), false);
});

test('file://: если legacy-файлов нет, берётся снимок из IndexedDB', async () => {
    const source = dataSourceModule.createDataSource({
        protocol: 'file:',
        store: createSnapshotStore(),
        loadScript() { return null; }
    });

    const result = await source.loadAll();
    assert.equal(result.watchlist.source, 'snapshot');
    assert.equal(result.watchlist.savedAt, '2026-03-01T00:00:00.000Z');
    assert.deepEqual(result.watchlist.payload, FILMS);
    assert.deepEqual(result.ratings.payload, RATINGS);

    const empty = dataSourceModule.createDataSource({
        protocol: 'file:',
        store: createSnapshotStore(null),
        loadScript() { return null; }
    });
    const none = await empty.loadAll();
    assert.equal(none.watchlist.payload, null);
    assert.equal(none.watchlist.source, 'none');
});

test('локальный сервер: свежие films-data.js/ratings-data.js важнее снимка', async () => {
    const requested = [];
    const source = dataSourceModule.createDataSource({
        protocol: 'http:',
        serverAvailable: true,
        store: createSnapshotStore(),
        loadScript(file) {
            requested.push(file);
            return file === 'films-data.js' ? FILMS : null;
        }
    });

    const result = await source.loadAll();
    assert.deepEqual(requested, ['films-data.js', 'ratings-data.js']);
    assert.equal(result.watchlist.source, 'legacy');
    assert.deepEqual(result.watchlist.payload, FILMS);
    // Свежих оценок нет — используется сохранённый снимок.
    assert.equal(result.ratings.source, 'snapshot');
    assert.deepEqual(result.ratings.payload, RATINGS);
});

test('статический хостинг: снимок важнее файлов рядом со страницей, legacy — запасной вариант', async () => {
    const requested = [];
    const source = dataSourceModule.createDataSource({
        protocol: 'https:',
        serverAvailable: false,
        store: createSnapshotStore(),
        loadScript(file) {
            requested.push(file);
            return file === 'films-data.js' ? FILMS : null;
        }
    });

    const result = await source.loadAll();
    assert.deepEqual(requested, []);
    assert.equal(result.watchlist.source, 'snapshot');
    assert.equal(result.ratings.source, 'snapshot');

    const fallbackRequested = [];
    const withoutSnapshot = dataSourceModule.createDataSource({
        protocol: 'https:',
        serverAvailable: false,
        store: createSnapshotStore(null),
        loadScript(file) {
            fallbackRequested.push(file);
            return FILMS;
        }
    });

    const fallback = await withoutSnapshot.loadAll();
    assert.deepEqual(fallbackRequested, ['films-data.js', 'ratings-data.js']);
    assert.equal(fallback.watchlist.source, 'legacy');
    assert.deepEqual(fallback.watchlist.payload, FILMS);
});

test('частичный снимок: отсутствующая секция добирается из legacy, а не считается пустой', async () => {
    const source = dataSourceModule.createDataSource({
        protocol: 'https:',
        serverAvailable: false,
        store: createSnapshotStore({ format: 'kinoshny-snapshot', schemaVersion: 1, ratings: RATINGS }),
        loadScript(file) {
            return file === 'films-data.js' ? FILMS : null;
        }
    });

    const watchlist = await source.loadWatchlist();
    assert.equal(watchlist.source, 'legacy');
    assert.deepEqual(watchlist.payload, FILMS);

    const ratings = await source.loadRatings();
    assert.equal(ratings.source, 'snapshot');
    assert.deepEqual(ratings.payload, RATINGS);
});

test('битые данные от loadScript и сбой store не ломают загрузку', async () => {
    const throwingStore = {
        async load() { throw new Error('idb broken'); }
    };
    const source = dataSourceModule.createDataSource({
        protocol: 'https:',
        serverAvailable: false,
        store: throwingStore,
        loadScript(file) {
            if (file === 'films-data.js') return { films: 'not-array' };
            if (file === 'ratings-data.js') throw new Error('network');
            return null;
        }
    });

    const result = await source.loadAll();
    assert.equal(result.watchlist.payload, null);
    assert.equal(result.watchlist.source, 'none');
    assert.equal(result.ratings.payload, null);
});

test('причина отсутствия данных: локальный сервер не запущен или статический хостинг', async () => {
    const offline = dataSourceModule.createDataSource({
        protocol: 'http:',
        serverAvailable: false,
        hostname: '127.0.0.1',
        store: createSnapshotStore(null),
        loadScript() { return null; }
    });
    const offlineWatchlist = await offline.loadWatchlist();
    assert.equal(offlineWatchlist.payload, null);
    assert.equal(offlineWatchlist.reason, 'server-offline');

    const staticSite = dataSourceModule.createDataSource({
        protocol: 'https:',
        serverAvailable: false,
        hostname: 'michellethebelle.github.io',
        store: createSnapshotStore(null),
        loadScript() { return null; }
    });
    const staticWatchlist = await staticSite.loadWatchlist();
    assert.equal(staticWatchlist.payload, null);
    assert.equal(staticWatchlist.reason, 'missing');

    const emptyServer = dataSourceModule.createDataSource({
        protocol: 'http:',
        serverAvailable: true,
        hostname: 'localhost',
        store: createSnapshotStore(null),
        loadScript() { return null; }
    });
    const emptyWatchlist = await emptyServer.loadWatchlist();
    assert.equal(emptyWatchlist.payload, null);
    assert.equal(emptyWatchlist.reason, 'missing');
});

test('isLocalServer спрашивает KinoServer один раз и кеширует ответ', async () => {
    let calls = 0;
    const client = {
        async isAvailable() {
            calls++;
            return true;
        }
    };
    const source = dataSourceModule.createDataSource({
        protocol: 'http:',
        serverClient: client,
        store: createSnapshotStore(null),
        loadScript() { return null; }
    });

    assert.equal(await source.isLocalServer(), true);
    assert.equal(await source.isLocalServer(), true);
    await source.loadAll();
    assert.equal(calls, 1);
});

test('loadScriptFile подключает <script>, ждёт onload/onerror и убирает тег', async () => {
    const appended = [];
    const removed = [];
    const win = { KINOPOISK_WATCHLIST: null };
    const doc = {
        createElement(tag) {
            return {
                tag,
                src: '',
                onload: null,
                onerror: null,
                remove() { removed.push(this); }
            };
        },
        head: {
            appendChild(script) {
                appended.push(script);
                queueMicrotask(() => {
                    win.KINOPOISK_WATCHLIST = FILMS;
                    script.onload();
                });
            }
        }
    };

    const loaded = await dataSourceModule.loadScriptFile(win, doc, 'films-data.js', 'KINOPOISK_WATCHLIST');
    assert.deepEqual(loaded, FILMS);
    assert.equal(appended.length, 1);
    assert.match(appended[0].src, /^films-data\.js\?v=\d+$/);
    assert.equal(removed.length, 1);

    const errorDoc = {
        createElement() {
            return { remove() {} };
        },
        head: {
            appendChild(script) {
                queueMicrotask(() => script.onerror());
            }
        }
    };
    assert.equal(await dataSourceModule.loadScriptFile(win, errorDoc, 'missing.js', 'KINOPOISK_WATCHLIST'), null);
});

test('cleanPayload принимает только объект с массивом нужной секции', () => {
    assert.deepEqual(dataSourceModule.cleanPayload({ films: [] }, 'films'), { films: [] });
    assert.equal(dataSourceModule.cleanPayload({ films: {} }, 'films'), null);
    assert.equal(dataSourceModule.cleanPayload(null, 'films'), null);
    assert.equal(dataSourceModule.cleanPayload('films', 'ratings'), null);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const storeModule = require('../site/js/snapshot-store.js');

function createFakeIndexedDB({ failNative = false } = {}) {
    const databases = new Map();
    let openCalls = 0;

    function createDb() {
        const stores = new Map();
        return {
            stores,
            objectStoreNames: {
                contains(name) { return stores.has(name); }
            },
            createObjectStore(name) {
                const map = new Map();
                stores.set(name, map);
                return {};
            },
            transaction(name) {
                if (failNative) throw new Error('idb disabled');
                const map = stores.get(name);
                const tx = {
                    oncomplete: null,
                    onerror: null,
                    onabort: null,
                    objectStore() {
                        return {
                            get(key) {
                                const request = {};
                                queueMicrotask(() => {
                                    request.result = map.has(key) ? map.get(key) : undefined;
                                    if (request.onsuccess) request.onsuccess();
                                });
                                return request;
                            },
                            put(value, key) {
                                map.set(key, value);
                                queueMicrotask(() => {
                                    if (tx.oncomplete) tx.oncomplete();
                                });
                                return {};
                            },
                            delete(key) {
                                map.delete(key);
                                queueMicrotask(() => {
                                    if (tx.oncomplete) tx.oncomplete();
                                });
                                return {};
                            }
                        };
                    }
                };
                return tx;
            }
        };
    }

    return {
        databases,
        get openCalls() { return openCalls; },
        open(name, version) {
            openCalls++;
            const request = {};
            queueMicrotask(() => {
                let record = databases.get(name);
                const fresh = !record || record.version !== version;
                if (fresh) {
                    record = { version, db: createDb() };
                    databases.set(name, record);
                    request.result = record.db;
                    if (request.onupgradeneeded) request.onupgradeneeded();
                } else {
                    request.result = record.db;
                }
                if (request.onsuccess) request.onsuccess();
            });
            return request;
        }
    };
}

const SNAPSHOT = {
    format: 'kinoshny-snapshot',
    schemaVersion: 1,
    watchlist: { films: [{ name: 'A' }] }
};

test('createStore без IndexedDB работает в памяти и сообщает об этом', async () => {
    const store = storeModule.createStore({ indexedDB: null, storage: null });
    assert.equal(store.isSupported(), false);
    assert.equal(await store.load(), null);

    const saved = await store.save(SNAPSHOT);
    assert.equal(saved.ok, true);
    assert.equal(saved.persistent, false);
    assert.equal(typeof saved.savedAt, 'string');

    const loaded = await store.load();
    assert.deepEqual(loaded.snapshot, SNAPSHOT);
    assert.equal(loaded.persistent, false);
    assert.equal(loaded.savedAt, saved.savedAt);

    assert.equal(await store.persist(), false);
    assert.equal(await store.persisted(), false);

    await store.clear();
    assert.equal(await store.load(), null);
});

test('сохранение в IndexedDB переживает пересоздание store, а память — резерв при сбое', async () => {
    const idb = createFakeIndexedDB();
    const first = storeModule.createStore({ indexedDB: idb, storage: null });
    assert.equal(first.isSupported(), true);

    const saved = await first.save(SNAPSHOT);
    assert.equal(saved.ok, true);
    assert.equal(saved.persistent, true);
    assert.equal(idb.databases.get('kinoshny').version, 1);
    assert.ok(idb.databases.get('kinoshny').db.objectStoreNames.contains('snapshots'));

    const second = storeModule.createStore({ indexedDB: idb, storage: null });
    const loaded = await second.load();
    assert.deepEqual(loaded.snapshot, SNAPSHOT);
    assert.equal(loaded.persistent, true);
    assert.equal(loaded.savedAt, saved.savedAt);

    // Повреждённая запись игнорируется.
    idb.databases.get('kinoshny').db.stores.get('snapshots').set('current', { snapshot: null });
    assert.equal(await storeModule.createStore({ indexedDB: idb }).load(), null);

    const broken = storeModule.createStore({ indexedDB: createFakeIndexedDB({ failNative: true }) });
    const fallback = await broken.save({ format: 'kinoshny-snapshot', schemaVersion: 1 });
    assert.equal(fallback.ok, true);
    assert.equal(fallback.persistent, false);
    assert.equal((await broken.load()).persistent, false);
    assert.equal(broken.isSupported(), true);

    const invalid = await first.save(null);
    assert.deepEqual(invalid, { ok: false, error: 'bad-snapshot' });

    await first.clear();
    assert.equal(await storeModule.createStore({ indexedDB: idb }).load(), null);
});

test('persist/persisted обращаются к navigator.storage и не падают при отказе', async () => {
    const calls = [];
    const storage = {
        async persist() { calls.push('persist'); return true; },
        async persisted() { calls.push('persisted'); return true; }
    };
    const store = storeModule.createStore({ indexedDB: null, storage });

    assert.equal(await store.persist(), true);
    assert.equal(await store.persisted(), true);
    assert.deepEqual(calls, ['persist', 'persisted']);

    const throwing = storeModule.createStore({
        indexedDB: null,
        storage: {
            persist() { throw new Error('denied'); },
            persisted() { return Promise.reject(new Error('denied')); }
        }
    });
    assert.equal(await throwing.persist(), false);
    assert.equal(await throwing.persisted(), false);
});

test('модуль выставляет window.KinoSnapshots в браузере', () => {
    const vm = require('node:vm');
    const fs = require('node:fs');
    const path = require('node:path');
    const source = fs.readFileSync(path.join(__dirname, '..', 'site', 'js', 'snapshot-store.js'), 'utf8');
    const context = { indexedDB: null, navigator: {} };

    context.self = context;
    vm.createContext(context);
    vm.runInContext(source, context, { filename: 'snapshot-store.js' });

    assert.equal(typeof context.KinoSnapshots.load, 'function');
    assert.equal(typeof context.KinoSnapshots.save, 'function');
    assert.equal(typeof context.KinoSnapshots.persist, 'function');
});

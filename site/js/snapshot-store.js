// Хранилище снимка Кинопоиска (KinoSnapshot v1) в браузере.
// Основное хранилище — IndexedDB (снимок ~2–3 МБ, localStorage для него тесен и
// имеет лимит ~5 МБ). Если IndexedDB недоступна (приватный режим, запрет),
// снимок держится в памяти до закрытия вкладки — приложение продолжает работать.
//
// В браузере: window.KinoSnapshots. В Node: require() и createStore() с
// подменённым indexedDB для тестов.
(function (root, factory) {
    const api = factory(root);

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoSnapshots = api.createStore();
    }
})(typeof self !== 'undefined' ? self : this, function (root) {
    const DB_NAME = 'kinoshny';
    const DB_VERSION = 1;
    const STORE_NAME = 'snapshots';
    const CURRENT_KEY = 'current';

    function createStore(options = {}) {
        const idb = options.indexedDB !== undefined ? options.indexedDB : root.indexedDB;
        const storage = options.storage !== undefined
            ? options.storage
            : (root.navigator && root.navigator.storage);
        const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString();

        let dbPromise = null;
        let memory = null;

        function openDb() {
            if (!idb || typeof idb.open !== 'function') return Promise.resolve(null);
            if (dbPromise) return dbPromise;

            const promise = new Promise(resolve => {
                let request;

                try {
                    request = idb.open(DB_NAME, DB_VERSION);
                } catch {
                    resolve(null);
                    return;
                }

                request.onupgradeneeded = () => {
                    try {
                        const db = request.result;
                        if (!db.objectStoreNames.contains(STORE_NAME)) {
                            db.createObjectStore(STORE_NAME);
                        }
                    } catch {
                        // ошибку открытия поймает onerror/onblocked
                    }
                };

                request.onsuccess = () => resolve(request.result || null);
                request.onerror = () => resolve(null);
                request.onblocked = () => resolve(null);
            });

            dbPromise = promise;
            promise.then(db => {
                if (!db) dbPromise = null;
            });

            return promise;
        }

        async function readIdb() {
            const db = await openDb();
            if (!db) return null;

            return new Promise(resolve => {
                try {
                    const tx = db.transaction(STORE_NAME, 'readonly');
                    const request = tx.objectStore(STORE_NAME).get(CURRENT_KEY);
                    request.onsuccess = () => resolve(request.result || null);
                    request.onerror = () => resolve(null);
                } catch {
                    resolve(null);
                }
            });
        }

        async function writeIdb(record) {
            const db = await openDb();
            if (!db) return false;

            return new Promise(resolve => {
                try {
                    const tx = db.transaction(STORE_NAME, 'readwrite');
                    tx.oncomplete = () => resolve(true);
                    tx.onerror = () => resolve(false);
                    tx.onabort = () => resolve(false);
                    tx.objectStore(STORE_NAME).put(record, CURRENT_KEY);
                } catch {
                    resolve(false);
                }
            });
        }

        async function deleteIdb() {
            const db = await openDb();
            if (!db) return false;

            return new Promise(resolve => {
                try {
                    const tx = db.transaction(STORE_NAME, 'readwrite');
                    tx.oncomplete = () => resolve(true);
                    tx.onerror = () => resolve(false);
                    tx.onabort = () => resolve(false);
                    tx.objectStore(STORE_NAME).delete(CURRENT_KEY);
                } catch {
                    resolve(false);
                }
            });
        }

        function normalizeRecord(value) {
            if (!value || typeof value !== 'object') return null;
            if (!value.snapshot || typeof value.snapshot !== 'object') return null;

            return {
                snapshot: value.snapshot,
                savedAt: typeof value.savedAt === 'string' ? value.savedAt : ''
            };
        }

        async function load() {
            const stored = normalizeRecord(await readIdb());

            if (stored) {
                memory = stored;
                return { ...stored, persistent: true };
            }

            if (memory) return { ...memory, persistent: false };
            return null;
        }

        async function save(snapshot) {
            if (!snapshot || typeof snapshot !== 'object') {
                return { ok: false, error: 'bad-snapshot' };
            }

            const record = { snapshot, savedAt: now() };
            memory = record;

            const persistent = await writeIdb(record);
            return { ok: true, savedAt: record.savedAt, persistent };
        }

        async function clear() {
            memory = null;
            await deleteIdb();
            return { ok: true };
        }

        async function persist() {
            if (!storage || typeof storage.persist !== 'function') return false;

            try {
                return Boolean(await storage.persist());
            } catch {
                return false;
            }
        }

        async function persisted() {
            if (!storage || typeof storage.persisted !== 'function') return false;

            try {
                return Boolean(await storage.persisted());
            } catch {
                return false;
            }
        }

        function isSupported() {
            return Boolean(idb && typeof idb.open === 'function');
        }

        return { load, save, clear, persist, persisted, isSupported };
    }

    return { DB_NAME, DB_VERSION, STORE_NAME, CURRENT_KEY, createStore };
});

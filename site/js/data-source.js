// Выбор источника данных Кинопоиска для страниц приложения.
//
// Порядок:
// - локальный сервер (есть /api/status) и file:// — сначала свежие файлы
//   films-data.js / ratings-data.js (их пишет синхронизация), затем снимок;
// - статический хостинг (GitHub Pages) — сначала снимок из IndexedDB,
//   затем файлы рядом со страницей (на случай другой раздачи).
//
// В браузере: window.KinoDataSource. В Node: require() и createDataSource()
// с подменёнными зависимостями для тестов.
(function (root, factory) {
    const api = factory(root);

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoDataSource = api.createDataSource();
        root.KinoDataSource.createDataSource = api.createDataSource;
    }
})(typeof window !== 'undefined' ? window : this, function (root) {
    const SECTIONS = {
        watchlist: {
            label: 'список «Буду смотреть»',
            globalName: 'KINOPOISK_WATCHLIST',
            arrayKey: 'films',
            // На http(s) файл ищется рядом со страницей (локальный сервер отдаёт
            // его из корня проекта), на file:// — на уровень выше site/ или рядом.
            filesHttp: ['films-data.js'],
            filesFile: ['../films-data.js', 'films-data.js']
        },
        ratings: {
            label: 'оценки',
            globalName: 'KINOPOISK_RATINGS',
            arrayKey: 'ratings',
            filesHttp: ['ratings-data.js'],
            filesFile: ['../ratings-data.js', 'ratings-data.js']
        }
    };

    function cleanPayload(payload, arrayKey) {
        if (!payload || typeof payload !== 'object' || !Array.isArray(payload[arrayKey])) return null;
        return payload;
    }

    // Подключает <script src>, который кладёт данные в window[globalName].
    // Под file:// обычный fetch заблокирован, а <script src> работает.
    function loadScriptFile(win, doc, src, globalName) {
        return new Promise(resolve => {
            let done = false;
            const script = doc.createElement('script');

            const finish = value => {
                if (done) return;
                done = true;
                if (typeof script.remove === 'function') script.remove();
                resolve(value);
            };

            try {
                win[globalName] = null;
                script.src = `${src}?v=${Date.now()}`;
                script.onload = () => finish(win[globalName] || null);
                script.onerror = () => finish(null);
                doc.head.appendChild(script);
            } catch {
                finish(null);
            }
        });
    }

    function createDataSource(deps = {}) {
        const win = deps.window || root;
        const doc = deps.document || (win && win.document);
        const protocol = deps.protocol || (win && win.location && win.location.protocol) || '';
        const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

        let serverPromise = null;

        function isLocalHttpOrigin() {
            if (!/^https?:$/.test(protocol)) return false;
            const hostname = deps.hostname || (win && win.location && win.location.hostname) || '';
            return LOCAL_HOSTS.has(String(hostname).toLowerCase());
        }

        function getStore() {
            if (deps.store !== undefined) return deps.store;
            return win && win.KinoSnapshots;
        }

        async function isLocalServer() {
            if (typeof deps.serverAvailable === 'boolean') return deps.serverAvailable;
            if (!/^https?:$/.test(protocol)) return false;

            const client = deps.serverClient !== undefined ? deps.serverClient : (win && win.KinoServer);
            if (!client || typeof client.isAvailable !== 'function') return false;

            if (!serverPromise) {
                serverPromise = Promise.resolve()
                    .then(() => client.isAvailable())
                    .catch(() => false);
            }

            return serverPromise;
        }

        async function loadLegacy(section) {
            const cfg = SECTIONS[section];
            const files = protocol === 'file:' ? cfg.filesFile : cfg.filesHttp;

            for (const file of files) {
                let payload = null;

                try {
                    if (typeof deps.loadScript === 'function') {
                        payload = await deps.loadScript(file, cfg.globalName);
                    } else if (doc) {
                        payload = await loadScriptFile(win, doc, file, cfg.globalName);
                    }
                } catch {
                    payload = null;
                }

                const clean = cleanPayload(payload, cfg.arrayKey);
                if (clean) return clean;
            }

            return null;
        }

        async function readStored() {
            const store = getStore();
            if (!store || typeof store.load !== 'function') return null;

            try {
                return await store.load();
            } catch {
                return null;
            }
        }

        function pickStored(stored, section) {
            const snapshot = stored && stored.snapshot;
            if (!snapshot || typeof snapshot !== 'object') return null;
            return snapshot[section] && typeof snapshot[section] === 'object' ? snapshot[section] : null;
        }

        function storedAt(stored) {
            if (!stored) return '';
            if (stored.savedAt) return stored.savedAt;
            return stored.snapshot && stored.snapshot.exportedAt ? stored.snapshot.exportedAt : '';
        }

        async function fromSnapshot(section) {
            const stored = await readStored();
            const payload = pickStored(stored, section);
            if (!payload) return null;
            return { payload, source: 'snapshot', savedAt: storedAt(stored) };
        }

        async function loadSection(section) {
            const localHttp = isLocalHttpOrigin();
            const filesFirst = protocol === 'file:' || await isLocalServer();

            if (filesFirst) {
                const legacy = await loadLegacy(section);
                if (legacy) return { payload: legacy, source: 'legacy', savedAt: '' };
                const snapshot = await fromSnapshot(section);
                if (snapshot) return snapshot;
                return { payload: null, source: 'none', savedAt: '', reason: 'missing' };
            }

            const snapshot = await fromSnapshot(section);
            if (snapshot) return snapshot;

            const legacy = await loadLegacy(section);
            if (legacy) return { payload: legacy, source: 'legacy', savedAt: '' };

            // Локальная страница без ответа /api/status — скорее всего сервер
            // просто не запущен; на статическом хостинге это обычное отсутствие данных.
            return {
                payload: null,
                source: 'none',
                savedAt: '',
                reason: localHttp ? 'server-offline' : 'missing'
            };
        }

        async function loadAll() {
            const [watchlist, ratings] = await Promise.all([
                loadSection('watchlist'),
                loadSection('ratings')
            ]);
            return { watchlist, ratings };
        }

        // Для экспорта снимка: свежие доступные данные обеих секций.
        function gatherPayloads() {
            return loadAll();
        }

        return {
            isLocalServer,
            loadWatchlist: () => loadSection('watchlist'),
            loadRatings: () => loadSection('ratings'),
            loadSection,
            loadAll,
            gatherPayloads,
            loadLegacy
        };
    }

    return { SECTIONS, cleanPayload, loadScriptFile, createDataSource };
});

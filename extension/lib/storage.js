// Хранилище расширения поверх chrome.storage.local (или memory-области в тестах).
// Держит последний снимок, итог последнего запуска, состояние задания и кэши
// режиссёров/жанров, чтобы повторные сборы почти не ходили на страницы фильмов.
(function (root, factory) {
    const api = factory();

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoStorage = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    const CACHE_PREFIX = 'cache:';
    const CACHE_NAMES = ['director', 'genre', 'ratingsDetails'];
    const JOB_LOCK_NAME = 'kinoshny-job-state';
    const KEYS = {
        lastSnapshot: 'lastSnapshot',
        lastRun: 'lastRun',
        jobState: 'jobState'
    };

    function isObject(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    // Простая область хранения в памяти с тем же интерфейсом, что у chrome.storage.local.
    function createMemoryArea(initial) {
        const data = new Map(Object.entries(initial || {}));

        return {
            async get(keys) {
                if (keys == null) return Object.fromEntries(data.entries());
                const list = Array.isArray(keys) ? keys : [keys];
                const result = {};

                for (const key of list) {
                    if (data.has(key)) result[key] = data.get(key);
                }
                return result;
            },
            async set(values) {
                for (const [key, value] of Object.entries(values || {})) {
                    data.set(key, value);
                }
            },
            async remove(keys) {
                const list = Array.isArray(keys) ? keys : [keys];
                for (const key of list) data.delete(key);
            }
        };
    }

    function normalizeCache(value) {
        return isObject(value) ? value : {};
    }

    function normalizeLastSnapshot(value) {
        if (!isObject(value) || typeof value.json !== 'string' || !value.json) return null;

        return {
            savedAt: typeof value.savedAt === 'string' ? value.savedAt : '',
            json: value.json,
            stats: isObject(value.stats) ? value.stats : {},
            mode: typeof value.mode === 'string' ? value.mode : 'all',
            warnings: Array.isArray(value.warnings) ? value.warnings.slice() : []
        };
    }

    function normalizeLastRun(value) {
        if (!isObject(value) || typeof value.status !== 'string') return null;

        return {
            status: value.status,
            runId: typeof value.runId === 'string' ? value.runId : '',
            finishedAt: typeof value.finishedAt === 'string' ? value.finishedAt : '',
            startedAt: typeof value.startedAt === 'string' ? value.startedAt : '',
            mode: typeof value.mode === 'string' ? value.mode : 'all',
            code: typeof value.code === 'string' ? value.code : '',
            message: typeof value.message === 'string' ? value.message : '',
            stats: isObject(value.stats) ? value.stats : null,
            warnings: Array.isArray(value.warnings) ? value.warnings.slice() : []
        };
    }

    function normalizeJobState(value) {
        if (!isObject(value)) return null;

        return {
            running: value.running === true,
            runId: typeof value.runId === 'string' ? value.runId : '',
            mode: typeof value.mode === 'string' ? value.mode : 'all',
            tabId: Number.isInteger(value.tabId) ? value.tabId : null,
            windowId: Number.isInteger(value.windowId) ? value.windowId : null,
            startedAt: typeof value.startedAt === 'string' ? value.startedAt : '',
            heartbeatAt: typeof value.heartbeatAt === 'string' ? value.heartbeatAt : '',
            finishedAt: typeof value.finishedAt === 'string' ? value.finishedAt : '',
            stage: typeof value.stage === 'string' ? value.stage : '',
            message: typeof value.message === 'string' ? value.message : '',
            status: typeof value.status === 'string' ? value.status : ''
        };
    }

    function createRunId() {
        try {
            if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
                return crypto.randomUUID();
            }
        } catch {
            // случайный id ниже всё равно уникален в пределах браузера
        }
        return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    }

    // Сериализует чтение-изменение-запись jobState/lastRun между popup,
    // вкладкой сбора и service worker (Web Locks общие для контекстов расширения).
    function withJobLock(task) {
        const locks = typeof navigator !== 'undefined' && navigator ? navigator.locks : null;
        if (locks && typeof locks.request === 'function') {
            return locks.request(JOB_LOCK_NAME, () => Promise.resolve().then(task));
        }
        return Promise.resolve().then(task);
    }

    function createStorage(options = {}) {
        const area = options.area || createMemoryArea();
        const prefix = options.prefix || '';

        async function read(key) {
            const fullKey = prefix + key;
            const result = await area.get(fullKey);
            return result ? result[fullKey] : undefined;
        }

        async function write(key, value) {
            await area.set({ [prefix + key]: value });
        }

        async function remove(key) {
            await area.remove(prefix + key);
        }

        function assertCacheName(name) {
            if (!CACHE_NAMES.includes(name)) throw new Error(`Неизвестный кэш: ${name}`);
        }

        return {
            async get(key, fallback = null) {
                const value = await read(key);
                return value === undefined ? fallback : value;
            },
            async set(key, value) {
                await write(key, value);
            },
            async remove(key) {
                await remove(key);
            },

            async getCache(name) {
                assertCacheName(name);
                return normalizeCache(await read(CACHE_PREFIX + name));
            },
            async setCache(name, value) {
                assertCacheName(name);
                await write(CACHE_PREFIX + name, normalizeCache(value));
            },
            async clearCaches() {
                for (const name of CACHE_NAMES) await remove(CACHE_PREFIX + name);
            },

            async getLastSnapshot() {
                return normalizeLastSnapshot(await read(KEYS.lastSnapshot));
            },
            async saveLastSnapshot(record) {
                const normalized = normalizeLastSnapshot(record);
                if (!normalized) throw new Error('Некорректная запись снимка');
                await write(KEYS.lastSnapshot, normalized);
                return normalized;
            },

            async getLastRun() {
                return normalizeLastRun(await read(KEYS.lastRun));
            },
            async saveLastRun(record) {
                const normalized = normalizeLastRun(record);
                if (!normalized) throw new Error('Некорректная запись запуска');
                await write(KEYS.lastRun, normalized);
                return normalized;
            },

            async getJobState() {
                return normalizeJobState(await read(KEYS.jobState));
            },
            async setJobState(state) {
                const normalized = normalizeJobState(state);
                if (!normalized) throw new Error('Некорректное состояние задания');
                await write(KEYS.jobState, normalized);
                return normalized;
            }
        };
    }

    return {
        CACHE_PREFIX,
        CACHE_NAMES,
        JOB_LOCK_NAME,
        KEYS,
        createMemoryArea,
        createStorage,
        createRunId,
        withJobLock,
        normalizeLastSnapshot,
        normalizeLastRun,
        normalizeJobState
    };
});

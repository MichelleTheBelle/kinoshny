// Сборка зависимостей для движка сбора (collector-core) из браузерных модулей
// расширения. Позволяет подменить сеть/DOM/хранилище в тестах и переиспользовать
// сам движок без изменений.
(function (root, factory) {
    const api = factory();

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoBrowserDeps = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    function requireFn(source, name, label) {
        if (typeof source[name] !== 'function') {
            throw new TypeError(`Не передана функция ${label || name}`);
        }
        return source[name];
    }

    function createDeps(parts = {}) {
        const extract = parts.extract;
        const snapshot = parts.snapshot;
        const storage = parts.storage;

        if (!extract || typeof extract !== 'object') throw new TypeError('Не передан модуль разбора Кинопоиска');
        if (!snapshot || typeof snapshot !== 'object') throw new TypeError('Не передан модуль снимка');
        if (!storage || typeof storage !== 'object') throw new TypeError('Не передан модуль хранилища');

        const readCache = requireFn(storage, 'getCache', 'storage.getCache');
        const writeCache = requireFn(storage, 'setCache', 'storage.setCache');

        return {
            fetchHtml: requireFn(parts, 'fetchHtml'),
            parseHtml: requireFn(parts, 'parseHtml'),
            classify: requireFn(extract, 'detectPage', 'extract.detectPage'),
            findUserId: requireFn(extract, 'findUserId', 'extract.findUserId'),
            readTotal: requireFn(extract, 'readTotal', 'extract.readTotal'),
            buildPageUrl: requireFn(extract, 'buildPageUrl', 'extract.buildPageUrl'),
            extractWatchlist: requireFn(extract, 'extractWatchlistPage', 'extract.extractWatchlistPage'),
            extractRatings: requireFn(extract, 'extractRatingsPage', 'extract.extractRatingsPage'),
            extractFilmDetails: requireFn(extract, 'extractFilmDetails', 'extract.extractFilmDetails'),
            filmKey: requireFn(extract, 'filmKey', 'extract.filmKey'),
            buildWatchlistPayload: requireFn(extract, 'buildWatchlistPayload', 'extract.buildWatchlistPayload'),
            buildRatingsPayload: requireFn(extract, 'buildRatingsPayload', 'extract.buildRatingsPayload'),
            buildSnapshot: requireFn(snapshot, 'buildSnapshot', 'snapshot.buildSnapshot'),
            snapshotStats: requireFn(snapshot, 'snapshotStats', 'snapshot.snapshotStats'),
            isAuthUrl: typeof extract.isAuthUrl === 'function' ? extract.isAuthUrl : () => false,
            isCaptchaUrl: typeof extract.isCaptchaUrl === 'function' ? extract.isCaptchaUrl : () => false,
            getCache: name => readCache.call(storage, name),
            setCache: (name, value) => writeCache.call(storage, name, value),
            sleep: typeof parts.sleep === 'function' ? parts.sleep : undefined,
            now: typeof parts.now === 'function' ? parts.now : () => Date.now(),
            onProgress: typeof parts.onProgress === 'function' ? parts.onProgress : undefined,
            shouldSkipEnrich: typeof parts.shouldSkipEnrich === 'function' ? parts.shouldSkipEnrich : undefined
        };
    }

    return { createDeps };
});

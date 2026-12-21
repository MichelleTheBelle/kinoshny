// KinoSnapshot v1 — единый формат обмена данными Кинопоиска между
// устройствами (компьютер → телефон). Работает в браузере (window.KinoLogic.snapshot)
// и в Node (require) — его используют приложение, экспорт синхронизации и тесты.
//
// Структура:
// {
//   format: 'kinoshny-snapshot',
//   schemaVersion: 1,
//   exportedAt: '<ISO>',
//   source: 'sync' | 'export' | ...,
//   watchlist?: { updatedAt, source, expectedTotal, complete, films: [...] },
//   ratings?:   { updatedAt, source, total, ratings: [...] }
// }
// Секции необязательны по отдельности, но хотя бы одна должна быть непустой.
(function (root, factory) {
    const api = factory();

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoLogic = root.KinoLogic || {};
        root.KinoLogic.snapshot = api;
    }
})(typeof self !== 'undefined' ? self : this, function () {
    const FORMAT = 'kinoshny-snapshot';
    const SCHEMA_VERSION = 1;
    const EXPORT_FILENAME = 'kinoshny-snapshot.json';
    const COMPLETE_TOLERANCE = 5;

    function isObject(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function cleanText(value) {
        return String(value ?? '').replace(/\s+/g, ' ').trim();
    }

    function cleanStrings(value) {
        const list = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(',') : []);
        return list
            .map(item => cleanText(item))
            // Год, случайно попавший в жанры/страны/режиссёров, не сохраняем.
            .filter(item => Boolean(item) && !/^\d{4}$/.test(item));
    }

    function positiveNumber(value) {
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? number : null;
    }

    function isoTime(now) {
        if (now instanceof Date && Number.isFinite(now.getTime())) return now.toISOString();
        if (typeof now === 'string' && Number.isFinite(Date.parse(now))) return new Date(now).toISOString();
        return new Date().toISOString();
    }

    function normalizeWatchlistFilm(item) {
        if (!isObject(item)) return null;

        const name = cleanText(item.name);
        if (!name) return null;

        return {
            ...item,
            kpId: positiveNumber(item.kpId),
            name,
            year: cleanText(item.year),
            director: cleanText(item.director),
            duration: cleanText(item.duration),
            kpRating: positiveNumber(item.kpRating),
            genres: cleanStrings(item.genres),
            countries: cleanStrings(item.countries)
        };
    }

    function normalizeRating(item) {
        if (!isObject(item)) return null;

        const kpId = positiveNumber(item.kpId);
        const rating = Number(item.rating);
        if (!kpId || !Number.isFinite(rating) || rating < 1 || rating > 10) return null;

        return {
            ...item,
            kpId,
            rating,
            type: item.type === 'series' ? 'series' : 'film',
            name: cleanText(item.name),
            genres: cleanStrings(item.genres),
            directors: cleanStrings(item.directors)
        };
    }

    function normalizeWatchlistChanges(value) {
        if (!isObject(value)) return null;

        const counts = {};
        for (const field of ['added', 'removed', 'changed']) {
            const number = Number(value[field]);
            if (!Number.isFinite(number) || number < 0) return null;
            counts[field] = Math.floor(number);
        }

        return {
            comparedAt: typeof value.comparedAt === 'string' ? value.comparedAt : '',
            ...counts
        };
    }

    function normalizeWatchlistPayload(value) {
        if (!isObject(value) || !Array.isArray(value.films)) return null;

        const films = value.films.map(normalizeWatchlistFilm).filter(Boolean);
        if (films.length === 0) return null;

        const declaredTotal = Number(value.expectedTotal);
        const expectedTotal = Number.isFinite(declaredTotal) && declaredTotal >= films.length
            ? Math.floor(declaredTotal)
            : films.length;
        // Явный complete имеет приоритет: partial-снимок нельзя выдавать за полный
        // из-за допуска на пару нераспознанных карточек. Допуск применяется только
        // к старым данным без поля complete.
        const complete = value.complete === true
            ? true
            : value.complete === false
                ? false
                : films.length >= expectedTotal - COMPLETE_TOLERANCE;

        const watchlist = {
            updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
            source: typeof value.source === 'string' ? value.source : '',
            expectedTotal,
            complete,
            films
        };

        const changes = normalizeWatchlistChanges(value.changes);
        if (changes) watchlist.changes = changes;

        return watchlist;
    }

    function normalizeRatingsPayload(value) {
        if (!isObject(value) || !Array.isArray(value.ratings)) return null;

        const ratings = value.ratings.map(normalizeRating).filter(Boolean);
        if (ratings.length === 0) return null;

        return {
            updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
            source: typeof value.source === 'string' ? value.source : '',
            total: ratings.length,
            ratings
        };
    }

    // Собирает снимок из payload'ов того же вида, что пишут sync/update.js
    // и sync/ratings.js. Если данных нет ни там, ни там — возвращает null.
    function buildSnapshot(options = {}) {
        const watchlist = normalizeWatchlistPayload(options.watchlist);
        const ratings = normalizeRatingsPayload(options.ratings);
        if (!watchlist && !ratings) return null;

        const snapshot = {
            format: FORMAT,
            schemaVersion: SCHEMA_VERSION,
            exportedAt: isoTime(options.now),
            source: cleanText(options.source) || 'export'
        };

        if (watchlist) snapshot.watchlist = watchlist;
        if (ratings) snapshot.ratings = ratings;
        return snapshot;
    }

    function failure(code, error) {
        return { ok: false, code, error };
    }

    function validateSnapshot(value) {
        if (!isObject(value) || value.format !== FORMAT) {
            return failure('NOT_SNAPSHOT', 'Это не файл снимка «Киношного».');
        }

        if (value.schemaVersion !== SCHEMA_VERSION) {
            return failure(
                'UNSUPPORTED_VERSION',
                `Неподдерживаемая версия снимка (${value.schemaVersion ?? 'не указана'}). Нужна версия ${SCHEMA_VERSION}.`
            );
        }

        const hasWatchlist = value.watchlist !== undefined && value.watchlist !== null;
        const hasRatings = value.ratings !== undefined && value.ratings !== null;
        if (!hasWatchlist && !hasRatings) {
            return failure('NO_DATA', 'В снимке нет данных.');
        }

        const watchlist = hasWatchlist ? normalizeWatchlistPayload(value.watchlist) : null;
        if (hasWatchlist && !watchlist) {
            return failure('BAD_WATCHLIST', 'В снимке нет корректного списка «Буду смотреть».');
        }

        const ratings = hasRatings ? normalizeRatingsPayload(value.ratings) : null;
        if (hasRatings && !ratings) {
            return failure('BAD_RATINGS', 'В снимке нет корректных оценок.');
        }

        const snapshot = {
            format: FORMAT,
            schemaVersion: SCHEMA_VERSION,
            exportedAt: typeof value.exportedAt === 'string' ? value.exportedAt : '',
            source: typeof value.source === 'string' ? value.source : ''
        };

        if (watchlist) snapshot.watchlist = watchlist;
        if (ratings) snapshot.ratings = ratings;

        return { ok: true, snapshot };
    }

    function parseSnapshot(text) {
        if (typeof text !== 'string' || !text.trim()) {
            return failure('INVALID_JSON', 'Файл пустой или не является JSON.');
        }

        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            return failure('INVALID_JSON', 'Файл не является корректным JSON.');
        }

        return validateSnapshot(parsed);
    }

    function snapshotStats(snapshot) {
        const watchlist = snapshot && snapshot.watchlist;
        const ratings = snapshot && snapshot.ratings;

        return {
            hasWatchlist: Boolean(watchlist),
            hasRatings: Boolean(ratings),
            films: watchlist && Array.isArray(watchlist.films) ? watchlist.films.length : 0,
            ratings: ratings && Array.isArray(ratings.ratings) ? ratings.ratings.length : 0,
            complete: Boolean(watchlist && watchlist.complete)
        };
    }

    return {
        FORMAT,
        SCHEMA_VERSION,
        EXPORT_FILENAME,
        buildSnapshot,
        validateSnapshot,
        parseSnapshot,
        snapshotStats,
        normalizeWatchlistPayload,
        normalizeRatingsPayload
    };
});

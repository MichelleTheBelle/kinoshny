// Работа с файлами данных: чтение/запись JS-обёрток window.KINOPOISK_*,
// сборка payload, сравнение прошлых и новых списков. Вынесено из update.js
// и ratings.js, чтобы переиспользовать в сервере и тестировать отдельно.

const fs = require('fs');
const path = require('path');

// Достаёт JSON из файла вида: window.KINOPOISK_WATCHLIST = {...};
function parseDataScript(content) {
    if (typeof content !== 'string') return null;

    const start = content.indexOf('{');
    const end = content.lastIndexOf('}');
    if (start === -1 || end <= start) return null;

    try {
        return JSON.parse(content.slice(start, end + 1));
    } catch {
        return null;
    }
}

function readDataFile(filePath) {
    try {
        return parseDataScript(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

function readPreviousList(filePath, arrayKey) {
    const data = readDataFile(filePath);
    return data && Array.isArray(data[arrayKey]) ? data[arrayKey] : null;
}

// Экранируем </script>, чтобы данные нельзя было «закрыть» из названия фильма.
function serializeDataScript(globalName, payload) {
    return `window.${globalName} = ${JSON.stringify(payload, null, 2).replace(/<\//g, '<\\/')};\n`;
}

function writeScriptFile(filePath, content) {
    const tmpPath = filePath + '.tmp';
    fs.writeFileSync(tmpPath, content, 'utf8');

    try {
        fs.rmSync(filePath, { force: true });
    } catch {
        // файла могло не быть
    }

    fs.renameSync(tmpPath, filePath);
    return filePath;
}

function cleanList(values) {
    return (Array.isArray(values) ? values : [])
        .filter(value => value && !/^\d{4}$/.test(value));
}

function summarizeChanges(report) {
    if (!report || typeof report !== 'object' || Array.isArray(report)) return null;

    const count = value => {
        if (Array.isArray(value)) return value.length;
        const number = Number(value);
        return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
    };

    const added = count(report.added);
    const removed = count(report.removed);
    const changed = count(report.changed);
    if (added === null || removed === null || changed === null) return null;

    return {
        comparedAt: typeof report.comparedAt === 'string' ? report.comparedAt : '',
        added,
        removed,
        changed
    };
}

function buildWatchlistPayload(films, meta = {}, options = {}) {
    const updatedAt = options.updatedAt ||
        (options.now instanceof Date ? options.now.toISOString() : new Date().toISOString());
    const payload = {
        updatedAt,
        source: options.source || '',
        expectedTotal: Number.isFinite(meta.expectedTotal) ? meta.expectedTotal : films.length,
        complete: meta.complete !== false,
        films: films.map(item => {
            const { directorTruncated, genresTruncated, ...rest } = item;
            // Страховка: год, случайно попавший в жанры или страны, в файл не пишем.
            return {
                ...rest,
                genres: cleanList(rest.genres),
                countries: cleanList(rest.countries)
            };
        })
    };

    // Сводка сравнения с прошлым films-data.js — чтобы приложение показывало
    // реальные изменения синхронизации, а не размер заново загруженного списка.
    const changes = summarizeChanges(meta.changes);
    if (changes) payload.changes = changes;

    return payload;
}

function sortRatingsForOutput(ratings) {
    return ratings.slice().sort((a, b) => {
        if (a.ratedAt === b.ratedAt) return b.kpId - a.kpId;
        return a.ratedAt < b.ratedAt ? 1 : -1;
    });
}

function buildRatingsPayload(ratings, options = {}) {
    const updatedAt = options.updatedAt ||
        (options.now instanceof Date ? options.now.toISOString() : new Date().toISOString());
    const ordered = sortRatingsForOutput(ratings);

    return {
        updatedAt,
        source: options.source || '',
        total: ordered.length,
        ratings: ordered
    };
}

function filmKey(item) {
    return item.kpId ? `kp:${item.kpId}` : `${String(item.name).toLowerCase()}|${item.year || ''}`;
}

// Сравнивает прошлый films-data.js с только что собранным списком.
function compareFilms(previous, current) {
    if (!Array.isArray(previous)) return null;

    const fields = ['name', 'year', 'director', 'duration', 'type', 'genres', 'countries'];
    const prevMap = new Map(previous.map(item => [filmKey(item), item]));
    const currMap = new Map(current.map(item => [filmKey(item), item]));

    const added = [];
    const changed = [];

    for (const [key, item] of currMap) {
        const old = prevMap.get(key);

        if (!old) {
            added.push(item);
            continue;
        }

        const diff = {};

        for (const field of fields) {
            // Страны появились позже: при первом запуске не считаем изменением
            // отсутствие поля у всех старых фильмов.
            if (field === 'countries' && old.countries === undefined) continue;

            const previousValue = Array.isArray(old[field]) ? old[field].join(', ') : String(old[field] ?? '');
            const currentValue = Array.isArray(item[field]) ? item[field].join(', ') : String(item[field] ?? '');

            if (previousValue !== currentValue) {
                diff[field] = { from: previousValue, to: currentValue };
            }
        }

        if (Object.keys(diff).length > 0) {
            changed.push({ key, name: item.name, year: item.year, kpId: item.kpId || null, fields: diff });
        }
    }

    const removed = [];
    for (const [key, item] of prevMap) {
        if (!currMap.has(key)) removed.push(item);
    }

    return {
        comparedAt: new Date().toISOString(),
        previousTotal: previous.length,
        currentTotal: current.length,
        added,
        removed,
        changed
    };
}

// Сравнивает прошлый ratings-data.js с новым: новые оценки, удалённые,
// изменённые значения и дочитанные жанры/режиссёры.
function compareRatings(previous, current) {
    if (!Array.isArray(previous)) return null;

    const prevMap = new Map(previous.map(item => [item.kpId, item]));
    const currMap = new Map(current.map(item => [item.kpId, item]));
    const added = [];
    const changed = [];

    for (const [kpId, item] of currMap) {
        const old = prevMap.get(kpId);

        if (!old) {
            added.push(item);
            continue;
        }

        const diff = {};

        if (old.rating !== item.rating) diff.rating = { from: old.rating, to: item.rating };

        const oldGenres = Array.isArray(old.genres) ? old.genres.join(', ') : '';
        const newGenres = Array.isArray(item.genres) ? item.genres.join(', ') : '';
        if (oldGenres !== newGenres) diff.genres = { from: oldGenres, to: newGenres };

        const oldDirectors = Array.isArray(old.directors) ? old.directors.join(', ') : '';
        const newDirectors = Array.isArray(item.directors) ? item.directors.join(', ') : '';
        if (oldDirectors !== newDirectors) diff.directors = { from: oldDirectors, to: newDirectors };

        if (Object.keys(diff).length > 0) {
            changed.push({ kpId, name: item.name, year: item.year, fields: diff });
        }
    }

    const removed = [];
    for (const [kpId, item] of prevMap) {
        if (!currMap.has(kpId)) removed.push(item);
    }

    return {
        comparedAt: new Date().toISOString(),
        previousTotal: previous.length,
        currentTotal: current.length,
        added,
        removed,
        changed
    };
}

module.exports = {
    parseDataScript,
    readDataFile,
    readPreviousList,
    serializeDataScript,
    writeScriptFile,
    cleanList,
    buildWatchlistPayload,
    buildRatingsPayload,
    sortRatingsForOutput,
    filmKey,
    summarizeChanges,
    compareFilms,
    compareRatings
};

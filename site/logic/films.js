// Логика списка фильмов: нормализация, слияние с «Буду смотреть», фильтры,
// сортировки, импорт/экспорт и восстановление из localStorage.
// Чистые функции без DOM — используются страницей Фильмы.html и тестами.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(require('./core.js'));
    } else {
        root.KinoLogic = root.KinoLogic || {};
        root.KinoLogic.films = factory(root.KinoLogic.core);
    }
})(typeof self !== 'undefined' ? self : this, function (core) {
    const { normalizeText } = core.utils;
    const { normalizeSearchText } = core;

    function sameValue(a, b) {
        return String(a ?? '') === String(b ?? '');
    }

    function normalizeList(value) {
        const list = Array.isArray(value) ? value : String(value ?? '').split(',');
        return list
            .map(item => normalizeText(String(item ?? '')))
            // Год, случайно попавший в жанры/страны, не показываем.
            .filter(item => Boolean(item) && !/^\d{4}$/.test(item));
    }

    // Жанры и страны храним массивом строк; строку «драма, триллер» тоже
    // понимаем — так старые импортированные файлы и ручные данные не ломаются.
    function normalizeGenres(value) {
        return normalizeList(value);
    }

    function genresKey(value) {
        return normalizeGenres(value).join('|');
    }

    function normalizeCountries(value) {
        return normalizeList(value);
    }

    function countriesKey(value) {
        return normalizeCountries(value).join('|');
    }

    // Ключ «этот фильм удалён пользователем»: название + год, без режиссёра,
    // чтобы совпадать с данными из «Буду смотреть», где режиссёра может не быть.
    function deletionKey(film) {
        return `${normalizeText(String(film && film.name != null ? film.name : '')).toLowerCase()}|${String(film && film.year != null ? film.year : '').trim()}`;
    }

    // Ключ для сверки с «Буду смотреть»: kpId, иначе название + год.
    function syncKey(item) {
        if (Number(item.kpId) > 0) return `kp:${Number(item.kpId)}`;
        return `${normalizeText(String(item.name ?? '')).toLowerCase()}|${String(item.year ?? '').trim()}`;
    }

    function findFilmIndex(films, name, year, director) {
        return films.findIndex(film =>
            sameValue(film.name, name) &&
            sameValue(film.year, year) &&
            sameValue(film.director, director)
        );
    }

    // Мягкое сопоставление для данных с Кинопоиска: по kpId, затем по
    // названию и году, не требуя совпадения режиссёра (там его может не быть).
    function findFilmIndexFlexible(films, film) {
        if (film.kpId) {
            const byKpId = films.findIndex(existing => Number(existing.kpId) === Number(film.kpId));
            if (byKpId !== -1) return byKpId;
        }

        return films.findIndex(existing =>
            sameValue(existing.name, normalizeText(film.name)) &&
            sameValue(existing.year, film.year) &&
            (!film.director || !existing.director || sameValue(existing.director, film.director))
        );
    }

    // Добавляет фильм или дописывает/обновляет ему данные.
    // store: { films: [], nextId: number } — мутируется.
    // options.manual: true — добавлен вручную/импортом, такие фильмы не удаляем
    // при синхронизации, даже если их нет в «Буду смотреть».
    // Возвращает 'added', 'updated', 'duplicate' или null для пустого названия.
    function addOrUpdateFilm(store, film, options = {}) {
        const flexible = options.flexible === true;
        const manual = options.manual === true;
        const name = normalizeText(film && film.name);
        if (!name) return null;

        const films = store.films;
        const year = String(film.year ?? '').trim();
        const director = String(film.director ?? '').trim();
        const duration = String(film.duration ?? '').trim();
        const genres = normalizeGenres(film.genres);
        const countries = normalizeCountries(film.countries);
        const kpId = Number(film.kpId) || null;
        const kpRating = Number(film.kpRating) > 0 ? Number(film.kpRating) : null;

        const existingIndex = flexible
            ? findFilmIndexFlexible(films, { name, year, director, kpId })
            : findFilmIndex(films, name, year, director);

        if (existingIndex !== -1) {
            const existing = films[existingIndex];
            let changed = false;

            if (manual && !existing.manual) {
                existing.manual = true;
            }

            if (kpId && !existing.kpId) {
                existing.kpId = kpId;
                changed = true;
            }

            if (director && !sameValue(existing.director, director)) {
                existing.director = director;
                changed = true;
            }

            if (year && !existing.year) {
                existing.year = year;
                changed = true;
            }

            if (genres.length > 0 && genresKey(existing.genres) !== genresKey(genres)) {
                existing.genres = genres;
                changed = true;
            }

            if (countries.length > 0 && countriesKey(existing.countries) !== countriesKey(countries)) {
                existing.countries = countries;
                changed = true;
            }

            if (kpRating !== null && Number(existing.kpRating) !== kpRating) {
                existing.kpRating = kpRating;
                changed = true;
            }

            if (duration && !sameValue(existing.duration, duration)) {
                existing.duration = duration;
                return 'updated';
            }

            return changed ? 'updated' : 'duplicate';
        }

        const entry = {
            id: store.nextId++,
            kpId,
            name,
            year,
            director,
            duration,
            genres,
            countries,
            kpRating
        };

        if (manual) entry.manual = true;

        films.unshift(entry);

        return 'added';
    }

    // Сливает список из «Буду смотреть» с фильмами приложения.
    // Удаляет исчезнувшие фильмы только при полной синхронизации; ручные
    // (manual) и удалённые пользователем фильмы не возвращаются.
    function mergeWatchlist(store, list, meta = {}, options = {}) {
        const deletedKeys = options.deletedKeys || new Set();
        const stats = { added: 0, updated: 0, skippedDeleted: 0, removed: 0 };
        const incomingKeys = new Set();

        for (const item of list || []) {
            if (!item || !item.name) continue;
            incomingKeys.add(syncKey(item));

            if (deletedKeys.has(deletionKey(item))) {
                stats.skippedDeleted++;
                continue;
            }

            const result = addOrUpdateFilm(store, item, { flexible: true });

            if (result === 'added') stats.added++;
            if (result === 'updated') stats.updated++;
        }

        // Удаляем только при полной синхронизации: если часть страниц
        // Кинопоиска не отдалась, пропавшие фильмы — ложные. Явный complete:false
        // не переопределяем допуском (он нужен только старым данным без поля).
        const expectedTotal = Number(meta.expectedTotal) || 0;
        const complete = meta.complete === true
            ? true
            : meta.complete === false
                ? false
                : expectedTotal > 0 && (list || []).length >= expectedTotal - 5;

        if (!complete) return stats;

        const kept = [];

        for (const film of store.films) {
            if (incomingKeys.has(syncKey(film))) {
                film.watchlist = true;
                kept.push(film);
                continue;
            }

            // Старые записи без флага считаем пришедшими из списка, если у них
            // есть kpId: форма ручного добавления kpId не заполняет.
            const legacyWatchlist = film.watchlist === undefined && Number(film.kpId) > 0;

            if (!film.manual && (film.watchlist === true || legacyWatchlist)) {
                stats.removed++;
                continue;
            }

            kept.push(film);
        }

        store.films = kept;
        return stats;
    }

    // Сводка сравнения из films-data.js / снимка (added/removed/changed).
    function normalizeSyncChanges(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

        const changes = {};
        for (const field of ['added', 'removed', 'changed']) {
            const number = Number(value[field]);
            if (!Number.isFinite(number) || number < 0) return null;
            changes[field] = Math.floor(number);
        }

        return {
            comparedAt: typeof value.comparedAt === 'string' ? value.comparedAt : '',
            ...changes
        };
    }

    // Текст статуса загрузки списка. Изменения берём из сводки синхронизации:
    // после перезагрузки страницы полный список загружается заново, поэтому
    // локальный mergeWatchlist видит все фильмы как добавленные.
    function describeSync(result) {
        if (!result || !result.found) return '';

        const { data, stats, source } = result;
        const date = core.formatDate((data && data.updatedAt) || result.savedAt) || 'дата неизвестна';
        const prefix = source === 'snapshot' ? 'Снимок Кинопоиска' : 'Автообновление';
        const parts = [`${prefix}: ${date}`];
        const changes = normalizeSyncChanges(data && data.changes);

        if (changes) {
            if (changes.added) parts.push(`добавлено ${changes.added}`);
            if (changes.changed) parts.push(`обновлено ${changes.changed}`);
            if (changes.removed) parts.push(`убрано ${changes.removed} (нет в «Буду смотреть»)`);
        }

        if (stats && stats.skippedDeleted) parts.push(`пропущено удалённых ${stats.skippedDeleted}`);

        return parts.join(', ') + '.';
    }

    // ---------- Фильтры и сортировки ----------

    function normalizeNumber(value) {
        const n = Number(value);
        return Number.isFinite(n) ? n : 0;
    }

    function compareBySortOptions(a, b, options) {
        if (options.duration) {
            const diff = normalizeNumber(a.duration) - normalizeNumber(b.duration);
            if (diff !== 0) return options.duration === 'asc' ? diff : -diff;
        }

        if (options.year) {
            const diff = normalizeNumber(a.year) - normalizeNumber(b.year);
            if (diff !== 0) return options.year === 'asc' ? diff : -diff;
        }

        return 0;
    }

    // Число из поля фильтра или null для пустого/некорректного значения.
    function parseInputNumber(value) {
        if (value === null || value === undefined) return null;
        const text = String(value).trim().replace(',', '.');
        if (!text) return null;

        const number = Number(text);
        return Number.isFinite(number) ? number : null;
    }

    function matchesRange(value, from, to) {
        if (from === null && to === null) return true;

        const number = parseInputNumber(value);
        if (number === null) return false;
        if (from !== null && number < from) return false;
        if (to !== null && number > to) return false;
        return true;
    }

    function toValueSet(value) {
        if (value instanceof Set) return value;
        if (Array.isArray(value)) return new Set(value);
        return new Set();
    }

    // Возвращает отфильтрованный (и при необходимости отсортированный) список.
    // Фильтры: query (поиск по названию), yearFrom/yearTo, durationFrom/durationTo,
    // ratingFrom/ratingTo, director, genres, countries (Set или массив,
    // совпадение по «ИЛИ»), yearSort, durationSort ('asc' | 'desc').
    function filterFilms(films, filters = {}) {
        const query = normalizeSearchText(filters.query ?? filters.title ?? '');
        const yearFrom = parseInputNumber(filters.yearFrom);
        const yearTo = parseInputNumber(filters.yearTo);
        const durationFrom = parseInputNumber(filters.durationFrom);
        const durationTo = parseInputNumber(filters.durationTo);
        const ratingFrom = parseInputNumber(filters.ratingFrom);
        const ratingTo = parseInputNumber(filters.ratingTo);
        const director = normalizeSearchText(filters.director ?? '');
        const genres = toValueSet(filters.genres);
        const countries = toValueSet(filters.countries);
        const yearSort = filters.yearSort || '';
        const durationSort = filters.durationSort || '';

        let result = films.filter(film => {
            if (query && !normalizeSearchText(film.name ?? '').includes(query)) {
                return false;
            }

            if (!matchesRange(film.year, yearFrom, yearTo)) return false;
            if (!matchesRange(film.duration, durationFrom, durationTo)) return false;
            if (!matchesRange(film.kpRating, ratingFrom, ratingTo)) return false;

            if (director && !normalizeSearchText(film.director ?? '').includes(director)) {
                return false;
            }

            if (genres.size > 0) {
                const filmGenres = normalizeGenres(film.genres);
                if (!filmGenres.some(genre => genres.has(genre))) return false;
            }

            if (countries.size > 0) {
                const filmCountries = normalizeCountries(film.countries);
                if (!filmCountries.some(country => countries.has(country))) return false;
            }

            return true;
        });

        if (yearSort || durationSort) {
            result = [...result].sort((a, b) => compareBySortOptions(a, b, {
                year: yearSort,
                duration: durationSort
            }));
        }

        return result;
    }

    // Собирает значения по всем фильмам: популярные сверху, затем по алфавиту.
    function collectValueCounts(films, getValues) {
        const counts = new Map();

        for (const film of films) {
            for (const value of getValues(film)) {
                counts.set(value, (counts.get(value) || 0) + 1);
            }
        }

        const sorted = [...counts.entries()].sort((a, b) =>
            b[1] - a[1] || a[0].localeCompare(b[0], 'ru')
        );

        // Массивы, а не Map — так результат можно сравнить в тестах и передать
        // в renderMultiMenu без изменений.
        return sorted;
    }

    function multiSummary(selected, allLabel, prefix) {
        const values = [...selected];

        if (values.length === 0) return allLabel;
        if (values.length === 1) return `${prefix}: ${values[0]}`;
        return `${prefix}: ${values[0]} +${values.length - 1}`;
    }

    // ---------- Импорт / экспорт / localStorage ----------

    function normalizeImportedFilm(item) {
        if (typeof item === 'string') {
            return { name: item, year: '', director: '', duration: '', genres: [], countries: [] };
        }

        const source = item && typeof item === 'object' ? item : {};

        return {
            name: source.name ?? '',
            year: source.year ?? '',
            director: source.director ?? '',
            duration: source.duration ?? '',
            genres: normalizeGenres(source.genres),
            countries: normalizeCountries(source.countries),
            kpId: source.kpId ?? null,
            kpRating: Number(source.kpRating) > 0 ? Number(source.kpRating) : null,
            manual: source.manual === true
        };
    }

    // Разбирает содержимое импортируемого файла .json или .txt.
    // Возвращает { ok: true, films } или { ok: false, error }.
    function parseImportedFilms(fileName, content) {
        const name = String(fileName || '');

        if (name.endsWith('.json')) {
            let parsed;

            try {
                parsed = JSON.parse(content);
            } catch (error) {
                return { ok: false, error: 'Ошибка импорта: ' + error.message };
            }

            if (!Array.isArray(parsed)) {
                return { ok: false, error: 'JSON должен содержать массив фильмов.' };
            }

            return { ok: true, films: parsed.map(normalizeImportedFilm) };
        }

        if (name.endsWith('.txt')) {
            const films = String(content ?? '')
                .split('\n')
                .map(line => line.trim())
                .filter(Boolean)
                .map(line => normalizeImportedFilm(line));

            return { ok: true, films };
        }

        return { ok: false, error: 'Поддерживаются только файлы .txt и .json' };
    }

    function buildExportData(films) {
        return films.map(film => ({
            name: film.name,
            year: film.year,
            director: film.director,
            duration: film.duration,
            genres: normalizeGenres(film.genres),
            countries: normalizeCountries(film.countries),
            kpId: film.kpId ?? null,
            kpRating: Number(film.kpRating) > 0 ? Number(film.kpRating) : null
        }));
    }

    // В localStorage храним только ручные фильмы: полный список приходит из
    // снимка/файлов, а копия на 4000 фильмов переполняет хранилище.
    function collectManualFilms(films) {
        return (Array.isArray(films) ? films : []).filter(film => film && film.manual === true);
    }

    // Загружает ручные фильмы из нового ключа manualFilms, а для старых
    // пользователей мигрирует их из полного сохранённого списка films.
    function restoreStoredManualFilms(manualRaw, legacyRaw, startId = 0) {
        const parseList = raw => {
            if (typeof raw !== 'string' || !raw) return null;
            try {
                const parsed = JSON.parse(raw);
                return Array.isArray(parsed) ? parsed : null;
            } catch {
                return null;
            }
        };

        const manualParsed = parseList(manualRaw);
        const useLegacy = manualParsed === null;
        const legacyParsed = useLegacy ? parseList(legacyRaw) : null;
        const source = useLegacy ? legacyParsed : manualParsed;
        const migrated = useLegacy && typeof legacyRaw === 'string' && legacyRaw !== '';

        if (!source) {
            return {
                films: [],
                nextId: Number.isFinite(startId) ? startId : 0,
                migrated
            };
        }

        const restored = restoreStoredFilms(source, startId);
        return {
            films: collectManualFilms(restored.films),
            nextId: restored.nextId,
            migrated
        };
    }

    // Восстанавливает фильмы из localStorage: чинит id, отбрасывает мусор,
    // поддерживает старый формат, где элементом была просто строка с названием.
    function restoreStoredFilms(list, startId = 0) {
        let nextId = Number.isFinite(startId) ? startId : 0;
        const usedIds = new Set();

        const films = list.map(item => {
            const source = typeof item === 'string' ? { name: item } : (item || {});

            let id = source.id;
            if (!Number.isInteger(id) || usedIds.has(id)) {
                id = nextId++;
            } else if (id >= nextId) {
                nextId = id + 1;
            }
            usedIds.add(id);

            return {
                id,
                kpId: source.kpId ?? null,
                name: source.name ?? '',
                year: source.year ?? '',
                director: source.director ?? '',
                duration: source.duration ?? '',
                genres: normalizeGenres(source.genres),
                countries: normalizeCountries(source.countries),
                kpRating: Number(source.kpRating) > 0 ? Number(source.kpRating) : null,
                manual: source.manual === true ? true : undefined,
                watchlist: source.watchlist === true ? true : undefined
            };
        });

        return { films, nextId };
    }

    return {
        sameValue,
        normalizeGenres,
        genresKey,
        normalizeCountries,
        countriesKey,
        deletionKey,
        syncKey,
        findFilmIndex,
        findFilmIndexFlexible,
        addOrUpdateFilm,
        mergeWatchlist,
        normalizeSyncChanges,
        describeSync,
        normalizeNumber,
        compareBySortOptions,
        parseInputNumber,
        matchesRange,
        filterFilms,
        collectValueCounts,
        multiSummary,
        normalizeImportedFilm,
        parseImportedFilms,
        buildExportData,
        collectManualFilms,
        restoreStoredFilms,
        restoreStoredManualFilms
    };
});

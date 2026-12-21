const test = require('node:test');
const assert = require('node:assert/strict');
const films = require('../site/logic/films.js');

function makeStore(initial = []) {
    return {
        films: initial.map((film, index) => ({ id: index, ...film })),
        nextId: initial.length
    };
}

test('normalizeGenres / normalizeCountries понимают строку и массив, убирают годы', () => {
    assert.deepEqual(films.normalizeGenres('драма, триллер, 2020'), ['драма', 'триллер']);
    assert.deepEqual(films.normalizeGenres(['  боевик ', '', '1999', 'комедия']), ['боевик', 'комедия']);
    assert.deepEqual(films.normalizeGenres(null), []);
    assert.deepEqual(films.normalizeCountries('США, СССР, 1984'), ['США', 'СССР']);
    assert.equal(films.genresKey(['драма', 'триллер']), 'драма|триллер');
    assert.equal(films.countriesKey('США, Канада'), 'США|Канада');
});

test('deletionKey и syncKey', () => {
    assert.equal(films.deletionKey({ name: '  Фильм   Тест ', year: 2020 }), 'фильм тест|2020');
    assert.equal(films.deletionKey(null), '|');
    assert.equal(films.syncKey({ kpId: 123, name: 'X' }), 'kp:123');
    assert.equal(films.syncKey({ name: ' Фильм  Тест ', year: 2020 }), 'фильм тест|2020');
});

test('addOrUpdateFilm: добавление, дубликаты, обновление, kpId, manual', () => {
    const store = makeStore();

    assert.equal(films.addOrUpdateFilm(store, { name: '   ' }), null);

    const first = films.addOrUpdateFilm(store, { name: 'Первый', year: 2001, duration: 100 });
    assert.equal(first, 'added');
    assert.equal(store.films.length, 1);
    assert.equal(store.films[0].id, 0);
    assert.equal(store.nextId, 1);
    assert.equal(store.films[0].kpId, null);
    assert.equal(store.films[0].kpRating, null);
    assert.deepEqual(store.films[0].genres, []);
    assert.deepEqual(store.films[0].countries, []);

    const second = films.addOrUpdateFilm(store, { name: 'Второй', year: 2002 });
    assert.equal(second, 'added');
    assert.deepEqual(store.films.map(film => film.name), ['Второй', 'Первый']);

    assert.equal(films.addOrUpdateFilm(store, { name: 'Первый', year: 2001, duration: 100 }), 'duplicate');
    assert.equal(films.addOrUpdateFilm(store, { name: 'Первый', year: 2001, duration: 120 }), 'updated');
    assert.equal(store.films[1].duration, '120');

    // Ручное добавление помечает существующий фильм как manual.
    films.addOrUpdateFilm(store, { name: 'Второй', year: 2002 }, { manual: true });
    assert.equal(store.films[0].manual, true);

    // Гибкое сопоставление по kpId обновляет поля.
    const changed = films.addOrUpdateFilm(store, {
        kpId: 555,
        name: 'Первый',
        year: 2001,
        director: 'Режиссёр',
        duration: 130,
        genres: 'драма, 2020',
        countries: 'США, СССР',
        kpRating: 7.9
    }, { flexible: true });
    assert.equal(changed, 'updated');
    const updated = store.films.find(film => film.kpId === 555);
    assert.equal(updated.duration, '130');
    assert.equal(updated.director, 'Режиссёр');
    assert.deepEqual(updated.genres, ['драма']);
    assert.deepEqual(updated.countries, ['США', 'СССР']);
    assert.equal(updated.kpRating, 7.9);

    // Повторный проход с теми же данными через kpId — duplicate, без дубля фильма.
    const count = store.films.length;
    assert.equal(films.addOrUpdateFilm(store, {
        kpId: 555,
        name: 'Другое название',
        year: 2001,
        director: 'Режиссёр',
        duration: 130,
        genres: ['драма'],
        countries: ['США', 'СССР'],
        kpRating: 7.9
    }, { flexible: true }), 'duplicate');
    assert.equal(store.films.length, count);
});

test('findFilmIndexFlexible: по kpId, затем по названию и году', () => {
    const store = makeStore([
        { name: 'Фильм', year: '2000', director: 'Иванов', kpId: 10 }
    ]);
    assert.equal(films.findFilmIndexFlexible(store.films, { kpId: 10, name: 'Что угодно', year: '1999' }), 0);
    assert.equal(films.findFilmIndexFlexible(store.films, { name: ' Фильм ', year: '2000', director: '' }), 0);
    assert.equal(films.findFilmIndexFlexible(store.films, { name: 'Фильм', year: '2001', director: '' }), -1);
    assert.equal(films.findFilmIndexFlexible(store.films, { name: 'Фильм', year: '2000', director: 'Петров' }), -1);
});

test('mergeWatchlist: добавление, обновление и пропуск удалённых', () => {
    const store = makeStore([
        { name: 'Старый', year: '1990', watchlist: true, kpId: 1 },
        { name: 'Ручной', year: '1991', manual: true, kpId: null },
        { name: 'Удалённый', year: '1992', watchlist: true, kpId: 3 }
    ]);
    const deletedKeys = new Set([films.deletionKey({ name: 'Удалённый', year: 1992 })]);
    const list = [
        { kpId: 1, name: 'Старый', year: '1990', director: 'Новый режиссёр', genres: ['драма'], countries: ['США'] },
        { kpId: 4, name: 'Новый', year: '2020', genres: ['комедия'], countries: ['Франция'] },
        { kpId: 5, name: 'Удалённый', year: '1992' }
    ];

    const stats = films.mergeWatchlist(store, list, { complete: false, expectedTotal: 100 }, { deletedKeys });

    assert.equal(stats.skippedDeleted, 1);
    assert.equal(stats.added, 1);
    assert.equal(stats.updated, 1);
    assert.equal(stats.removed, 0);
    assert.ok(store.films.some(film => film.kpId === 4));
    assert.ok(!store.films.some(film => film.kpId === 5)); // удалённый не вернулся
    assert.equal(store.films.find(film => film.kpId === 1).director, 'Новый режиссёр');
});

test('mergeWatchlist: удаление только при полной синхронизации', () => {
    const store = makeStore([
        { name: 'Остаётся', year: '2000', watchlist: true, kpId: 1 },
        { name: 'Пропал из списка', year: '2001', watchlist: true, kpId: 2 },
        { name: 'Старая запись без флага', year: '2002', kpId: 3 },
        { name: 'Ручной', year: '2003', manual: true, kpId: null },
        { name: 'Ручной с kpId', year: '2004', manual: true, kpId: 4 }
    ]);
    const list = [
        { kpId: 1, name: 'Остаётся', year: '2000' },
        { kpId: 4, name: 'Ручной с kpId', year: '2004' }
    ];

    // Полная синхронизация (complete: true).
    const stats = films.mergeWatchlist(store, list, { complete: true });

    assert.equal(stats.removed, 2); // kp 2 и legacy kp 3
    assert.deepEqual(store.films.map(film => film.name).sort(), [
        'Остаётся',
        'Ручной',
        'Ручной с kpId'
    ].sort());
    assert.equal(store.films.find(film => film.kpId === 1).watchlist, true);

    // Неполная синхронизация (expectedTotal большой, а пришло мало) — ничего не удаляем.
    const store2 = makeStore([
        { name: 'Watchlist', year: '2000', watchlist: true, kpId: 1 },
        { name: 'Пропал', year: '2001', watchlist: true, kpId: 2 }
    ]);
    const stats2 = films.mergeWatchlist(store2, [{ kpId: 1, name: 'Watchlist', year: '2000' }], { expectedTotal: 100 });
    assert.equal(stats2.removed, 0);
    assert.equal(store2.films.length, 2);

    // Небольшое расхождение (1–2 карточки) считается полной синхронизацией
    // для старых данных без явного complete.
    const store3 = makeStore([
        { name: 'A', year: '2000', watchlist: true, kpId: 1 },
        { name: 'B', year: '2001', watchlist: true, kpId: 2 }
    ]);
    const stats3 = films.mergeWatchlist(store3, [{ kpId: 1, name: 'A', year: '2000' }], { expectedTotal: 2 });
    assert.equal(stats3.removed, 1);
    assert.equal(store3.films.length, 1);

    // Явный complete:false не переопределяется допуском: ничего не удаляем.
    const store4 = makeStore([
        { name: 'A', year: '2000', watchlist: true, kpId: 1 },
        { name: 'B', year: '2001', watchlist: true, kpId: 2 }
    ]);
    const stats4 = films.mergeWatchlist(
        store4,
        [{ kpId: 1, name: 'A', year: '2000' }],
        { expectedTotal: 2, complete: false }
    );
    assert.equal(stats4.removed, 0);
    assert.equal(store4.films.length, 2);
});

test('describeSync показывает изменения из сводки синхронизации, а не локальный merge', () => {
    const data = {
        updatedAt: '2026-12-21T07:06:09.397Z',
        changes: { comparedAt: '2026-12-21T07:06:09.397Z', added: 0, removed: 0, changed: 0 }
    };
    const unchanged = films.describeSync({
        found: true,
        source: 'legacy',
        data,
        stats: { added: 4001, updated: 0, removed: 0, skippedDeleted: 0 }
    });
    assert.match(unchanged, /^Автообновление: /);
    assert.equal(unchanged.includes('добавлено'), false);
    assert.equal(unchanged.includes('обновлено'), false);

    const changed = films.describeSync({
        found: true,
        source: 'legacy',
        data: {
            updatedAt: data.updatedAt,
            changes: { added: 2, removed: 1, changed: 3 }
        },
        stats: { added: 4001, updated: 0, removed: 0, skippedDeleted: 4 }
    });
    assert.match(changed, /добавлено 2/);
    assert.match(changed, /обновлено 3/);
    assert.match(changed, /убрано 1 \(нет в «Буду смотреть»\)/);
    assert.match(changed, /пропущено удалённых 4/);

    // Старый films-data.js без сводки: не показываем весь список как добавленный.
    const legacy = films.describeSync({
        found: true,
        source: 'legacy',
        data: { updatedAt: data.updatedAt },
        stats: { added: 4001, updated: 0, removed: 0, skippedDeleted: 0 }
    });
    assert.equal(legacy.includes('добавлено'), false);

    const fromSnapshot = films.describeSync({
        found: true,
        source: 'snapshot',
        data,
        stats: {}
    });
    assert.match(fromSnapshot, /^Снимок Кинопоиска: /);
    assert.equal(fromSnapshot.includes('добавлено'), false);
    assert.equal(films.describeSync({ found: false }), '');
});

test('filterFilms: диапазоны года, длительности, рейтинга КП', () => {
    const list = [
        { name: 'A', year: '2000', duration: '90', kpRating: 7.0 },
        { name: 'B', year: '2005', duration: '120', kpRating: 8.0 },
        { name: 'C', year: '2010', duration: '150', kpRating: 6.5 },
        { name: 'D', year: '', duration: '', kpRating: null },
        { name: 'E', year: '2003', duration: '100', kpRating: null }
    ];

    assert.equal(films.filterFilms(list, {}).length, 5);
    assert.deepEqual(films.filterFilms(list, { yearFrom: 2000, yearTo: 2005 }).map(f => f.name), ['A', 'B', 'E']);
    assert.deepEqual(films.filterFilms(list, { yearFrom: '2001' }).map(f => f.name), ['B', 'C', 'E']);
    assert.deepEqual(films.filterFilms(list, { durationFrom: 90, durationTo: 120 }).map(f => f.name), ['A', 'B', 'E']);
    assert.deepEqual(films.filterFilms(list, { ratingFrom: 7, ratingTo: 8 }).map(f => f.name), ['A', 'B']);
    assert.deepEqual(films.filterFilms(list, { ratingTo: 7.5 }).map(f => f.name), ['A', 'C']);
    // Пустые значения не проходят фильтр по диапазону.
    assert.ok(!films.filterFilms(list, { ratingFrom: 1 }).some(f => f.name === 'E'));
    assert.ok(!films.filterFilms(list, { yearTo: 2030 }).some(f => f.name === 'D'));
    // Границы включительно и запятая в числе.
    assert.deepEqual(films.filterFilms(list, { ratingFrom: '6,5', ratingTo: '7,0' }).map(f => f.name), ['A', 'C']);
});

test('filterFilms: режиссёр, жанры и страны по ИЛИ', () => {
    const list = [
        { name: 'A', director: 'Кристофер Нолан', genres: ['драма', 'фантастика'], countries: ['США', 'Великобритания'] },
        { name: 'B', director: 'Акира Куросава', genres: ['драма'], countries: ['Япония'] },
        { name: 'C', director: 'Пит Доктер', genres: ['мультфильм', 'комедия'], countries: ['США'] },
        { name: 'D', director: '', genres: 'триллер, 2020', countries: 'Франция, 1999' }
    ];

    assert.deepEqual(films.filterFilms(list, { director: ' нолан ' }).map(f => f.name), ['A']);
    assert.deepEqual(films.filterFilms(list, { genres: ['драма', 'комедия'] }).map(f => f.name), ['A', 'B', 'C']);
    assert.deepEqual(films.filterFilms(list, { genres: new Set(['мультфильм', 'триллер']) }).map(f => f.name), ['C', 'D']);
    assert.deepEqual(films.filterFilms(list, { countries: new Set(['Япония', 'Франция']) }).map(f => f.name), ['B', 'D']);
    assert.deepEqual(films.filterFilms(list, { genres: ['драма'], countries: ['США'] }).map(f => f.name), ['A']);
    assert.deepEqual(films.filterFilms(list, { genres: ['нет такого'] }), []);
});

test('filterFilms: режиссёр ищется без учёта регистра и ё/е', () => {
    const list = [
        { name: 'A', director: 'Пётр Иванов' },
        { name: 'B', director: 'Иван Петров' }
    ];

    assert.deepEqual(films.filterFilms(list, { director: 'петр иванов' }).map(f => f.name), ['A']);
    assert.deepEqual(films.filterFilms(list, { director: 'ПЁТР ИВАНОВ' }).map(f => f.name), ['A']);
    assert.deepEqual(films.filterFilms(list, { director: 'ПЕТР' }).map(f => f.name), ['A', 'B']);
    assert.deepEqual(films.filterFilms(list, { director: 'иван' }).map(f => f.name), ['A', 'B']);
});

test('filterFilms: поиск по названию без учёта регистра и ё/е', () => {
    const list = [
        { name: 'Ёлки', year: '2010', director: 'Тимур Бекмамбетов' },
        { name: 'Елки 2', year: '2011', director: 'Тимур Бекмамбетов' },
        { name: 'Матрица', year: '1999', director: 'Вачовски' }
    ];

    assert.deepEqual(films.filterFilms(list, { query: 'елки' }).map(f => f.name), ['Ёлки', 'Елки 2']);
    assert.deepEqual(films.filterFilms(list, { query: 'ЁЛКИ 2' }).map(f => f.name), ['Елки 2']);
    assert.deepEqual(films.filterFilms(list, { query: '  матрица  ' }).map(f => f.name), ['Матрица']);
    assert.deepEqual(films.filterFilms(list, { query: 'нет такого' }), []);
    assert.deepEqual(films.filterFilms(list, { query: 'елки', yearFrom: 2011 }).map(f => f.name), ['Елки 2']);
});

test('filterFilms: сортировка сначала по длительности, затем по году', () => {
    const list = [
        { name: 'A', year: '2001', duration: '100' },
        { name: 'B', year: '2000', duration: '90' },
        { name: 'C', year: '2005', duration: '100' },
        { name: 'D', year: '1990', duration: '120' },
        { name: 'E', year: '', duration: '' }
    ];

    assert.deepEqual(films.filterFilms(list, { durationSort: 'asc' }).map(f => f.name), ['E', 'B', 'A', 'C', 'D']);
    assert.deepEqual(films.filterFilms(list, { durationSort: 'asc', yearSort: 'desc' }).map(f => f.name), ['E', 'B', 'C', 'A', 'D']);
    assert.deepEqual(films.filterFilms(list, { yearSort: 'asc' }).map(f => f.name), ['E', 'D', 'B', 'A', 'C']);
    assert.deepEqual(films.filterFilms(list, { durationSort: 'desc' }).map(f => f.name), ['D', 'A', 'C', 'B', 'E']);
});

test('collectValueCounts и multiSummary', () => {
    const list = [
        { genres: ['драма', 'комедия'] },
        { genres: ['драма'] },
        { genres: ['боевик'] },
        { genres: ['комедия'] }
    ];
    const counts = films.collectValueCounts(list, film => film.genres);
    assert.deepEqual(counts, [['драма', 2], ['комедия', 2], ['боевик', 1]]);
    assert.deepEqual(films.collectValueCounts(list, film => film.genres).map(([v]) => v).sort(), ['боевик', 'драма', 'комедия']);
    // При равенстве — по алфавиту (ru).
    assert.ok(counts.findIndex(([v]) => v === 'драма') < counts.findIndex(([v]) => v === 'комедия'));

    assert.equal(films.multiSummary(new Set(), 'Все жанры', 'Жанры'), 'Все жанры');
    assert.equal(films.multiSummary(new Set(['драма']), 'Все жанры', 'Жанры'), 'Жанры: драма');
    assert.equal(films.multiSummary(new Set(['драма', 'комедия']), 'Все жанры', 'Жанры'), 'Жанры: драма +1');
});

test('parseInputNumber', () => {
    assert.equal(films.parseInputNumber(''), null);
    assert.equal(films.parseInputNumber('  '), null);
    assert.equal(films.parseInputNumber(null), null);
    assert.equal(films.parseInputNumber('abc'), null);
    assert.equal(films.parseInputNumber('7,5'), 7.5);
    assert.equal(films.parseInputNumber('0'), 0);
    assert.equal(films.parseInputNumber(2000), 2000);
});

test('parseImportedFilms: JSON, txt и ошибки', () => {
    const json = JSON.stringify([
        'Просто строка',
        {
            name: 'Фильм',
            year: 2020,
            duration: 120,
            genres: 'драма, 2020',
            countries: ['США', '1999'],
            kpId: 5,
            kpRating: '7.5',
            manual: true
        },
        { name: 'Без рейтинга', kpRating: 0 }
    ]);
    const parsed = films.parseImportedFilms('films.json', json);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.films.length, 3);
    assert.deepEqual(parsed.films[0], { name: 'Просто строка', year: '', director: '', duration: '', genres: [], countries: [] });
    assert.deepEqual(parsed.films[1].genres, ['драма']);
    assert.deepEqual(parsed.films[1].countries, ['США']);
    assert.equal(parsed.films[1].kpRating, 7.5);
    assert.equal(parsed.films[1].manual, true);
    assert.equal(parsed.films[2].kpRating, null);

    const txt = films.parseImportedFilms('list.txt', '  Первый  \n\n Второй\r\n');
    assert.equal(txt.ok, true);
    assert.deepEqual(txt.films.map(film => film.name), ['Первый', 'Второй']);

    assert.equal(films.parseImportedFilms('bad.json', '{oops').ok, false);
    assert.match(films.parseImportedFilms('bad.json', '{oops').error, /^Ошибка импорта:/);
    assert.deepEqual(films.parseImportedFilms('obj.json', '{"name":"x"}'), { ok: false, error: 'JSON должен содержать массив фильмов.' });
    assert.equal(films.parseImportedFilms('file.csv', 'a,b').ok, false);
    assert.match(films.parseImportedFilms('file.csv', 'a,b').error, /Поддерживаются только файлы \.txt и \.json/);
});

test('buildExportData отдаёт только нужные поля', () => {
    const exported = films.buildExportData([
        {
            id: 3,
            kpId: 10,
            name: 'Фильм',
            year: '2020',
            director: 'Режиссёр',
            duration: '120',
            genres: 'драма, 2020',
            countries: ['США'],
            kpRating: '8.1',
            manual: true,
            watchlist: true
        },
        { name: 'Без рейтинга' }
    ]);

    assert.deepEqual(exported[0], {
        name: 'Фильм',
        year: '2020',
        director: 'Режиссёр',
        duration: '120',
        genres: ['драма'],
        countries: ['США'],
        kpId: 10,
        kpRating: 8.1
    });
    assert.equal('id' in exported[0], false);
    assert.equal('manual' in exported[0], false);
    assert.equal(exported[1].kpId, null);
    assert.equal(exported[1].kpRating, null);
    assert.deepEqual(exported[1].genres, []);
});

test('restoreStoredFilms чинит id и понимает старый формат', () => {
    const restored = films.restoreStoredFilms([
        'Старое название',
        { id: 5, name: 'С id', genres: 'драма', countries: 'США', kpRating: '7.2', manual: true, watchlist: true },
        { id: 5, name: 'Дубль id' },
        { id: 'плохой', name: 'Плохой id' }
    ], 10);

    assert.equal(restored.nextId, 13);
    assert.deepEqual(restored.films.map(film => film.id), [10, 5, 11, 12]);
    assert.equal(restored.films[0].name, 'Старое название');
    assert.deepEqual(restored.films[0].genres, []);
    assert.equal(restored.films[1].kpRating, 7.2);
    assert.deepEqual(restored.films[1].genres, ['драма']);
    assert.deepEqual(restored.films[1].countries, ['США']);
    assert.equal(restored.films[1].manual, true);
    assert.equal(restored.films[1].watchlist, true);
    assert.equal(restored.films[2].manual, undefined);
    assert.equal(restored.films[3].id, 12);
});

test('localStorage-хранилище: только ручные фильмы и миграция старого полного списка', () => {
    const legacy = JSON.stringify([
        { id: 1, name: 'Из watchlist', year: '2000', kpId: 10 },
        { id: 2, name: 'Ручной', year: '2001', manual: true, director: 'Реж' },
        { id: 3, name: 'Ещё ручной', year: '', manual: true }
    ]);

    const migrated = films.restoreStoredManualFilms(null, legacy, 5);
    assert.equal(migrated.migrated, true);
    assert.deepEqual(migrated.films.map(film => film.name), ['Ручной', 'Ещё ручной']);
    assert.ok(migrated.films.every(film => film.manual === true));
    assert.ok(migrated.nextId >= 4);

    // Новый ключ имеет приоритет и не возвращает старый полный список.
    const manualRaw = JSON.stringify([{ id: 7, name: 'Новый ручной', manual: true }]);
    const fresh = films.restoreStoredManualFilms(manualRaw, legacy, 8);
    assert.equal(fresh.migrated, false);
    assert.deepEqual(fresh.films.map(film => film.name), ['Новый ручной']);

    const empty = films.restoreStoredManualFilms('[]', legacy, 8);
    assert.equal(empty.migrated, false);
    assert.deepEqual(empty.films, []);

    // Ручные фильмы переживают полную синхронизацию и остаются в хранимом наборе.
    const store = makeStore([{ name: 'Ручной', year: '2001', manual: true }]);
    films.mergeWatchlist(store, [{ kpId: 1, name: 'Из watchlist', year: '2000' }], { complete: true });
    assert.deepEqual(films.collectManualFilms(store.films).map(film => film.name), ['Ручной']);
});

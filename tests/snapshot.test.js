const test = require('node:test');
const assert = require('node:assert/strict');
const snapshot = require('../site/logic/snapshot.js');

const WATCHLIST = {
    updatedAt: '2026-05-01T10:00:00.000Z',
    source: 'https://www.kinopoisk.ru/user/1/',
    expectedTotal: 2,
    complete: true,
    films: [
        {
            kpId: '101',
            name: '  Фильм   один ',
            year: 2020,
            director: ' Режиссёр ',
            duration: '120',
            kpRating: '7.8',
            genres: 'драма, 2020, , триллер',
            countries: ['Россия', '1999', ''],
            extraField: 'keep'
        },
        { name: 'Фильм два', genres: null, countries: null }
    ]
};

const RATINGS = {
    updatedAt: '2026-05-02T10:00:00.000Z',
    source: 'https://www.kinopoisk.ru/user/1/votes/',
    ratings: [
        { kpId: 201, rating: '8', ratedAt: '2024-01-01T00:00:00.000Z', name: ' A ', genres: ['драма', '2021'], directors: 'Иванов, 1990', type: 'series' },
        { kpId: 202, rating: 9, name: 'B', type: 'other' },
        { kpId: 0, rating: 8, name: 'без id' },
        { kpId: 203, rating: 11, name: 'слишком высоко' },
        { kpId: 204, rating: 'abc', name: 'не число' }
    ]
};

test('buildSnapshot собирает KinoSnapshot v1 из payload-ов и нормализует поля', () => {
    const built = snapshot.buildSnapshot({
        watchlist: WATCHLIST,
        ratings: RATINGS,
        source: '  sync  ',
        now: '2026-05-03T12:00:00.000Z'
    });

    assert.equal(built.format, 'kinoshny-snapshot');
    assert.equal(built.schemaVersion, 1);
    assert.equal(built.exportedAt, '2026-05-03T12:00:00.000Z');
    assert.equal(built.source, 'sync');

    assert.equal(built.watchlist.updatedAt, WATCHLIST.updatedAt);
    assert.equal(built.watchlist.expectedTotal, 2);
    assert.equal(built.watchlist.complete, true);
    assert.equal(built.watchlist.films.length, 2);

    const first = built.watchlist.films[0];
    assert.equal(first.kpId, 101);
    assert.equal(first.name, 'Фильм один');
    assert.equal(first.year, '2020');
    assert.equal(first.director, 'Режиссёр');
    assert.equal(first.duration, '120');
    assert.equal(first.kpRating, 7.8);
    assert.deepEqual(first.genres, ['драма', 'триллер']);
    assert.deepEqual(first.countries, ['Россия']);
    assert.equal(first.extraField, 'keep');

    const second = built.watchlist.films[1];
    assert.equal(second.kpId, null);
    assert.deepEqual(second.genres, []);
    assert.deepEqual(second.countries, []);

    assert.equal(built.ratings.total, 2);
    assert.equal(built.ratings.ratings.length, 2);
    assert.deepEqual(built.ratings.ratings[0], {
        kpId: 201,
        rating: 8,
        ratedAt: '2024-01-01T00:00:00.000Z',
        name: 'A',
        genres: ['драма'],
        directors: ['Иванов'],
        type: 'series'
    });
    assert.equal(built.ratings.ratings[1].type, 'film');

    const stats = snapshot.snapshotStats(built);
    assert.deepEqual(stats, { hasWatchlist: true, hasRatings: true, films: 2, ratings: 2, complete: true });
});

test('normalizeWatchlistPayload сохраняет сводку изменений и отбрасывает некорректную', () => {
    const withChanges = snapshot.normalizeWatchlistPayload({
        films: [{ kpId: 1, name: 'A' }],
        changes: { comparedAt: '2026-05-01T09:59:00.000Z', added: 1, removed: 2, changed: '3' }
    });
    assert.deepEqual(withChanges.changes, {
        comparedAt: '2026-05-01T09:59:00.000Z',
        added: 1,
        removed: 2,
        changed: 3
    });

    const built = snapshot.buildSnapshot({
        watchlist: {
            films: [{ kpId: 1, name: 'A' }],
            changes: { added: 0, removed: 0, changed: 0 }
        }
    });
    assert.deepEqual(built.watchlist.changes, { comparedAt: '', added: 0, removed: 0, changed: 0 });
    assert.equal(snapshot.validateSnapshot(built).snapshot.watchlist.changes.added, 0);

    for (const changes of [
        null,
        [],
        { added: -1, removed: 0, changed: 0 },
        { added: 1, removed: 'нет', changed: 0 },
        { added: 1 }
    ]) {
        const normalized = snapshot.normalizeWatchlistPayload({
            films: [{ kpId: 1, name: 'A' }],
            changes
        });
        assert.equal('changes' in normalized, false);
    }
});

test('buildSnapshot допускает одну секцию и возвращает null без данных', () => {
    const onlyRatings = snapshot.buildSnapshot({ ratings: RATINGS, source: 'export' });
    assert.equal(onlyRatings.watchlist, undefined);
    assert.ok(onlyRatings.ratings);
    assert.deepEqual(snapshot.snapshotStats(onlyRatings), {
        hasWatchlist: false, hasRatings: true, films: 0, ratings: 2, complete: false
    });

    const onlyWatchlist = snapshot.buildSnapshot({ watchlist: WATCHLIST });
    assert.equal(onlyWatchlist.ratings, undefined);
    assert.equal(onlyWatchlist.source, 'export');
    assert.ok(onlyWatchlist.exportedAt);

    assert.equal(snapshot.buildSnapshot({}), null);
    assert.equal(snapshot.buildSnapshot({ watchlist: { films: [] } }), null);
    assert.equal(snapshot.buildSnapshot({ ratings: { ratings: [{ kpId: 1, rating: 99 }] } }), null);
    assert.equal(snapshot.buildSnapshot({ watchlist: 'нет', ratings: null }), null);
});

test('complete: явный false не переопределяется допуском, а старые данные без поля используют допуск', () => {
    const films = Array.from({ length: 96 }, (_, index) => ({ kpId: index + 1, name: `Фильм ${index}` }));

    // Явный partial-снимок остаётся неполным даже при расхождении в пару карточек.
    const explicitIncomplete = snapshot.normalizeWatchlistPayload({ expectedTotal: 100, complete: false, films });
    assert.equal(explicitIncomplete.expectedTotal, 100);
    assert.equal(explicitIncomplete.complete, false);

    // Старый формат без complete по-прежнему допускает пару нераспознанных карточек.
    const legacyTolerance = snapshot.normalizeWatchlistPayload({ expectedTotal: 100, films });
    assert.equal(legacyTolerance.expectedTotal, 100);
    assert.equal(legacyTolerance.complete, true);

    const incomplete = snapshot.normalizeWatchlistPayload({ expectedTotal: 200, complete: false, films });
    assert.equal(incomplete.complete, false);

    const forced = snapshot.normalizeWatchlistPayload({ expectedTotal: 200, complete: true, films });
    assert.equal(forced.complete, true);

    const explicitAll = snapshot.normalizeWatchlistPayload({ expectedTotal: 96, complete: false, films });
    assert.equal(explicitAll.complete, false);

    const small = snapshot.normalizeWatchlistPayload({ expectedTotal: 999999, films: [{ name: 'Один' }] });
    assert.equal(small.expectedTotal, 999999);
    assert.equal(small.complete, false);

    const clamped = snapshot.normalizeWatchlistPayload({ expectedTotal: 0, films: [{ name: 'Один' }] });
    assert.equal(clamped.expectedTotal, 1);
    assert.equal(clamped.complete, true);
});

test('parseSnapshot: валидный JSON, ошибки формата, версии, пустых секций и JSON', () => {
    const built = snapshot.buildSnapshot({ watchlist: WATCHLIST, ratings: RATINGS });
    const parsed = snapshot.parseSnapshot(JSON.stringify(built));

    assert.equal(parsed.ok, true);
    assert.equal(parsed.snapshot.format, 'kinoshny-snapshot');
    assert.equal(parsed.snapshot.watchlist.films[0].name, 'Фильм один');
    assert.equal(parsed.snapshot.ratings.ratings.length, 2);

    const cases = [
        ['', 'INVALID_JSON'],
        ['   ', 'INVALID_JSON'],
        ['{oops', 'INVALID_JSON'],
        [JSON.stringify([]), 'NOT_SNAPSHOT'],
        [JSON.stringify({ format: 'other', schemaVersion: 1, watchlist: WATCHLIST }), 'NOT_SNAPSHOT'],
        [JSON.stringify({ format: 'kinoshny-snapshot' }), 'UNSUPPORTED_VERSION'],
        [JSON.stringify({ format: 'kinoshny-snapshot', schemaVersion: 2, watchlist: WATCHLIST }), 'UNSUPPORTED_VERSION'],
        [JSON.stringify({ format: 'kinoshny-snapshot', schemaVersion: 1 }), 'NO_DATA'],
        [JSON.stringify({ format: 'kinoshny-snapshot', schemaVersion: 1, watchlist: { films: [] } }), 'BAD_WATCHLIST'],
        [JSON.stringify({ format: 'kinoshny-snapshot', schemaVersion: 1, watchlist: { films: [null, { name: '' }] } }), 'BAD_WATCHLIST'],
        [JSON.stringify({ format: 'kinoshny-snapshot', schemaVersion: 1, ratings: { ratings: [] } }), 'BAD_RATINGS'],
        [JSON.stringify({ format: 'kinoshny-snapshot', schemaVersion: 1, ratings: { ratings: [{ kpId: -1, rating: 5 }] } }), 'BAD_RATINGS'],
        // Одна секция битая — снимок не принимается частично.
        [JSON.stringify({ format: 'kinoshny-snapshot', schemaVersion: 1, watchlist: WATCHLIST, ratings: {} }), 'BAD_RATINGS']
    ];

    for (const [text, code] of cases) {
        const result = snapshot.parseSnapshot(text);
        assert.equal(result.ok, false, code);
        assert.equal(result.code, code);
        assert.equal(typeof result.error, 'string');
        assert.ok(result.error.length > 0);
    }
});

test('validateSnapshot сохраняет формальные поля и отбрасывает лишнее', () => {
    const value = {
        format: 'kinoshny-snapshot',
        schemaVersion: 1,
        exportedAt: '2026-01-01T00:00:00.000Z',
        source: 'sync',
        secret: 'drop-me',
        watchlist: {
            updatedAt: 123,
            source: null,
            films: [{ name: 'X', secret: 'keep-extra' }]
        }
    };

    const result = snapshot.validateSnapshot(value);
    assert.equal(result.ok, true);
    assert.equal(result.snapshot.exportedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(result.snapshot.watchlist.updatedAt, '');
    assert.equal(result.snapshot.watchlist.source, '');
    assert.equal(result.snapshot.watchlist.films[0].secret, 'keep-extra');
    assert.equal('ratings' in result.snapshot, false);
    assert.equal('secret' in result.snapshot, false);
});

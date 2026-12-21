const test = require('node:test');
const assert = require('node:assert/strict');
const extract = require('../sync/extract.js');
const dataFiles = require('../sync/data-files.js');

test('buildPageUrl добавляет limit/perpage и page', () => {
    const url = extract.buildPageUrl('https://www.kinopoisk.ru/user/1/votes/?a=b', 3, 200, 'perpage');
    const parsed = new URL(url);

    assert.equal(parsed.searchParams.get('a'), 'b');
    assert.equal(parsed.searchParams.get('perpage'), '200');
    assert.equal(parsed.searchParams.get('page'), '3');

    const list = new URL(extract.buildPageUrl('https://www.kinopoisk.ru/my/1/', 2, 50));
    assert.equal(list.searchParams.get('limit'), '50');
    assert.equal(list.searchParams.get('page'), '2');
});

test('readTotal понимает «N из M» с пробелами и не падает без разметки', () => {
    const html = '<div class="pagesFromTo">1—200 из 4 004</div>';
    assert.equal(extract.readTotal(html), 4004);
    assert.equal(extract.readTotal('<span class="pagesFromTo">1 из 15</span>'), 15);
    assert.equal(extract.readTotal(''), null);
    assert.equal(extract.readTotal('<div>нет разметки</div>'), null);
});

test('extractFilmDetails достаёт режиссёров и жанры из JSON-LD и пропускает служебные блоки', () => {
    const html = `
        <script type="application/ld+json">{"@type":"BreadcrumbList","itemListElement":[]}</script>
        <script type="application/ld+json">
            {
                "@type": "Movie",
                "director": [{"@type": "Person", "name": "Кристофер Нолан"}],
                "genre": ["фантастика", "триллер"]
            }
        </script>
    `;

    assert.deepEqual(extract.extractFilmDetails(html), {
        ok: true,
        directors: ['Кристофер Нолан'],
        genres: ['фантастика', 'триллер']
    });

    const arrayHtml = `<script type='application/ld+json'>[{"@type":["TVSeries"],"director":{"name":"Один"},"genre":{"name":"драма"}}]</script>`;
    assert.deepEqual(extract.extractFilmDetails(arrayHtml), {
        ok: true,
        directors: ['Один'],
        genres: ['драма']
    });

    // Битый JSON и отсутствие блока — ok: false без исключения.
    assert.deepEqual(extract.extractFilmDetails('<script type="application/ld+json">{oops</script>'), {
        ok: false,
        directors: [],
        genres: []
    });
    assert.deepEqual(extract.extractFilmDetails('<html></html>'), {
        ok: false,
        directors: [],
        genres: []
    });
});

test('parseDataScript / serializeDataScript: чтение и безопасная запись', () => {
    assert.equal(dataFiles.parseDataScript('no data'), null);
    assert.equal(dataFiles.parseDataScript(null), null);
    assert.deepEqual(dataFiles.parseDataScript('window.X = {"a": 1};'), { a: 1 });

    const payload = { films: [{ name: 'Закрывающий </script> тег' }] };
    const script = dataFiles.serializeDataScript('KINOPOISK_WATCHLIST', payload);
    assert.ok(script.includes('</script>') === false);
    assert.deepEqual(dataFiles.parseDataScript(script), payload);
});

test('buildWatchlistPayload чистит жанры/страны, убирает технические поля и годы', () => {
    const now = new Date('2026-05-01T10:00:00.000Z');
    const payload = dataFiles.buildWatchlistPayload([
        {
            kpId: 1,
            name: 'Фильм',
            year: '2020',
            genres: ['драма', '2020', ''],
            countries: ['США', '1999', null],
            directorTruncated: true,
            genresTruncated: true,
            extra: 'keep'
        }
    ], { expectedTotal: 5, complete: false }, { now, source: 'https://kp' });

    assert.deepEqual(payload, {
        updatedAt: '2026-05-01T10:00:00.000Z',
        source: 'https://kp',
        expectedTotal: 5,
        complete: false,
        films: [{
            kpId: 1,
            name: 'Фильм',
            year: '2020',
            genres: ['драма'],
            countries: ['США'],
            extra: 'keep'
        }]
    });

    const fallback = dataFiles.buildWatchlistPayload([{ name: 'A', genres: 'не массив', countries: null }]);
    assert.equal(fallback.complete, true);
    assert.equal(fallback.expectedTotal, 1);
    assert.deepEqual(fallback.films[0].genres, []);
    assert.deepEqual(fallback.films[0].countries, []);
    assert.ok(!Number.isNaN(Date.parse(fallback.updatedAt)));
});

test('buildWatchlistPayload сохраняет сводку изменений синхронизации без полных списков', () => {
    const now = new Date('2026-05-01T10:00:00.000Z');
    const report = {
        comparedAt: '2026-05-01T09:59:00.000Z',
        previousTotal: 3,
        currentTotal: 3,
        added: [{ kpId: 4, name: 'Новый' }],
        removed: [{ kpId: 2, name: 'Старый' }, { kpId: 3, name: 'Ещё старый' }],
        changed: []
    };
    const payload = dataFiles.buildWatchlistPayload(
        [{ kpId: 1, name: 'Фильм' }],
        { expectedTotal: 1, complete: true, changes: report },
        { now, source: 'https://kp' }
    );

    assert.deepEqual(payload.changes, {
        comparedAt: '2026-05-01T09:59:00.000Z',
        added: 1,
        removed: 2,
        changed: 0
    });
    assert.equal(Array.isArray(payload.changes.added), false);
    assert.equal('previousTotal' in payload.changes, false);
    assert.equal('changes' in dataFiles.buildWatchlistPayload([{ name: 'A' }], {}), false);
    assert.equal('changes' in dataFiles.buildWatchlistPayload([{ name: 'A' }], {
        changes: { comparedAt: '', added: -1, removed: 0, changed: 0 }
    }), false);
});

test('buildRatingsPayload сортирует по дате оценки, затем по kpId', () => {
    const ratings = [
        { kpId: 1, rating: 7, ratedAt: '2020-01-01T00:00:00.000Z' },
        { kpId: 2, rating: 8, ratedAt: '2021-01-01T00:00:00.000Z' },
        { kpId: 3, rating: 9, ratedAt: '2021-01-01T00:00:00.000Z' },
        { kpId: 4, rating: 6, ratedAt: '' }
    ];
    const payload = dataFiles.buildRatingsPayload(ratings, {
        now: new Date('2026-05-01T10:00:00.000Z'),
        source: 'https://kp/votes'
    });

    assert.equal(payload.updatedAt, '2026-05-01T10:00:00.000Z');
    assert.equal(payload.source, 'https://kp/votes');
    assert.equal(payload.total, 4);
    assert.deepEqual(payload.ratings.map(item => item.kpId), [3, 2, 1, 4]);
});

test('compareFilms: добавленные, изменённые, удалённые; страны не сравниваются у старых записей', () => {
    const previous = [
        { kpId: 1, name: 'A', year: '2000', genres: ['драма'] },
        { kpId: 2, name: 'B', year: '2001', genres: ['комедия'] },
        { kpId: 3, name: 'C', year: '2002', genres: ['триллер'] }
    ];
    const current = [
        { kpId: 1, name: 'A', year: '2000', genres: ['драма'], countries: ['США'] },
        { kpId: 2, name: 'B', year: '2001', genres: ['комедия', 'драма'], countries: ['Франция'] },
        { kpId: 4, name: 'D', year: '2003', genres: [], countries: ['Япония'] }
    ];

    const report = dataFiles.compareFilms(previous, current);

    assert.equal(report.previousTotal, 3);
    assert.equal(report.currentTotal, 3);
    assert.deepEqual(report.added.map(item => item.kpId), [4]);
    assert.deepEqual(report.removed.map(item => item.kpId), [3]);
    // Для A страны новые (в старой записи поля не было) — не изменение.
    assert.equal(report.changed.some(item => item.kpId === 1), false);
    // Для B изменились жанры; страны у старой записи тоже отсутствуют.
    const changedB = report.changed.find(item => item.kpId === 2);
    assert.deepEqual(Object.keys(changedB.fields), ['genres']);
    assert.equal(changedB.fields.genres.from, 'комедия');
    assert.equal(changedB.fields.genres.to, 'комедия, драма');

    // Если страны были в старой записи, их изменение засчитывается.
    const withCountries = dataFiles.compareFilms(
        [{ kpId: 1, name: 'A', year: '2000', countries: ['США'] }],
        [{ kpId: 1, name: 'A', year: '2000', countries: ['США', 'Канада'] }]
    );
    assert.equal(withCountries.changed.length, 1);
    assert.deepEqual(withCountries.changed[0].fields.countries, {
        from: 'США',
        to: 'США, Канада'
    });

    assert.equal(dataFiles.compareFilms(null, current), null);
});

test('filmKey и fallback по названию/году', () => {
    assert.equal(dataFiles.filmKey({ kpId: 42 }), 'kp:42');
    assert.equal(dataFiles.filmKey({ name: 'Фильм', year: '2020' }), 'фильм|2020');
    assert.equal(dataFiles.filmKey({ name: 'Фильм' }), 'фильм|');
});

test('compareRatings: изменения оценки, жанров и режиссёров', () => {
    const previous = [
        { kpId: 1, rating: 7, name: 'A', year: '2000', genres: ['драма'], directors: ['Иванов'] },
        { kpId: 2, rating: 8, name: 'B', year: '2001', genres: ['драма'], directors: ['Петров'] },
        { kpId: 3, rating: 6, name: 'C', year: '2002', genres: [], directors: [] }
    ];
    const current = [
        { kpId: 1, rating: 9, name: 'A', year: '2000', genres: ['драма', 'триллер'], directors: ['Иванов'] },
        { kpId: 2, rating: 8, name: 'B', year: '2001', genres: ['драма'], directors: ['Петров', 'Сидоров'] },
        { kpId: 4, rating: 10, name: 'D', year: '2003', genres: [], directors: [] }
    ];

    const report = dataFiles.compareRatings(previous, current);

    assert.equal(report.previousTotal, 3);
    assert.equal(report.currentTotal, 3);
    assert.deepEqual(report.added.map(item => item.kpId), [4]);
    assert.deepEqual(report.removed.map(item => item.kpId), [3]);

    const changed1 = report.changed.find(item => item.kpId === 1);
    assert.deepEqual(changed1.fields, {
        rating: { from: 7, to: 9 },
        genres: { from: 'драма', to: 'драма, триллер' }
    });

    const changed2 = report.changed.find(item => item.kpId === 2);
    assert.deepEqual(changed2.fields, {
        directors: { from: 'Петров', to: 'Петров, Сидоров' }
    });

    assert.equal(dataFiles.compareRatings(null, current), null);
});

test('writeScriptFile и readDataFile работают с временным файлом', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kino-data-'));

    try {
        const file = path.join(dir, 'test-data.js');
        dataFiles.writeScriptFile(file, dataFiles.serializeDataScript('TEST_DATA', { films: [{ name: 'X' }] }));

        assert.deepEqual(dataFiles.readDataFile(file), { films: [{ name: 'X' }] });
        assert.deepEqual(dataFiles.readPreviousList(file, 'films'), [{ name: 'X' }]);
        assert.equal(dataFiles.readPreviousList(file, 'ratings'), null);
        assert.equal(dataFiles.readDataFile(path.join(dir, 'missing.js')), null);
        assert.ok(!fs.existsSync(file + '.tmp'));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const test = require('node:test');
const assert = require('node:assert/strict');
const forecast = require('../site/logic/forecast.js');

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

function rated(kpId, rating, extra = {}) {
    return {
        kpId,
        name: `Фильм ${kpId}`,
        rating,
        ratedAt: new Date(NOW).toISOString(),
        genres: extra.genres || [],
        directors: extra.directors || [],
        year: extra.year || '2000',
        kpRating: extra.kpRating ?? null,
        type: extra.type || 'film'
    };
}

function sampleRatings() {
    const list = [];

    for (let i = 0; i < 36; i++) {
        const high = i % 2 === 0;
        list.push(rated(100 + i, high ? 9 : 5, {
            genres: high ? ['драма', 'триллер'] : ['комедия'],
            directors: high ? ['Иван Петров'] : ['Пётр Иванов'],
            year: high ? '2015' : '1985',
            kpRating: high ? 7.8 : 5.8
        }));
    }

    return list;
}

test('buildModel собирает статистику жанров, режиссёров, десятилетий и КП', () => {
    const ratings = sampleRatings();
    const model = forecast.buildModel(ratings, 7, NOW);

    assert.equal(model.mu, 7);
    assert.equal(model.genres.get('драма').count, 18);
    assert.equal(model.directors.get('иван петров').count, 18);
    assert.equal(model.decades.get('2010').count,18);
    assert.equal(model.decades.get('1980').count, 18);
    assert.equal(model.points, 36);
    assert.ok(model.slope > 0);
    assert.ok(model.correlation > 0.9);
});

test('deviation и вклады жанра/режиссёра/десятилетия/КП', () => {
    const ratings = sampleRatings();
    const model = forecast.buildModel(ratings, 7, NOW);

    // «Драма» встречается только у оценок 9 при средней 7: отклонение положительное.
    const genre = forecast.genreDeviation(model, { genres: ['драма'] });
    assert.ok(genre.value > 0);
    assert.equal(genre.support, 18);
    assert.equal(genre.matched, 1);

    // Неизвестный жанр ничего не даёт.
    assert.equal(forecast.genreDeviation(model, { genres: ['вестерн'] }).value, 0);
    assert.equal(forecast.genreDeviation(model, {}).value, 0);

    const director = forecast.directorDeviation(model, { director: 'Иван Петров' });
    assert.ok(director.value > 0);
    assert.equal(director.best.name, 'Иван Петров');

    // Несколько режиссёров усредняются.
    const both = forecast.directorDeviation(model, { director: 'Иван Петров, Пётр Иванов' });
    assert.ok(Math.abs(both.value) < 0.2);
    assert.equal(both.support, 36);

    const decade = forecast.decadeDeviation(model, { year: '2015' });
    assert.ok(decade.value > 0);
    assert.equal(decade.decade, 2010);
    assert.equal(forecast.decadeDeviation(model, { year: 'неизвестно' }).value, 0);

    const kp = forecast.kpDeviation(model, { kpRating: 8 });
    assert.ok(kp.predicted > 7);
    assert.ok(kp.value > 0);
    assert.equal(forecast.kpDeviation(model, {}).value, 0);
});

test('kpDeviation молчит при слабой корреляции или малом числе точек', () => {
    const model = forecast.buildModel(sampleRatings(), 7, NOW);
    const weak = { ...model, correlation: 0 };
    assert.equal(forecast.kpDeviation(weak, { kpRating: 9 }).value, 0);

    // Без kpRating в оценках регрессия не строится.
    const none = forecast.buildModel([rated(1, 8), rated(2, 7)], 7.5, NOW);
    assert.equal(none.points, 0);
    assert.equal(forecast.kpDeviation(none, { kpRating: 9 }).value, 0);
});

test('predictFilm: прогноз в диапазоне 1–10, вероятность и факторы', () => {
    const ratings = sampleRatings();
    const mu = 7;
    const model = forecast.buildModel(ratings, mu, NOW);
    model.residualSigma = 1.2;

    const good = forecast.predictFilm(model, {
        kpId: 1,
        name: 'Хороший',
        genres: ['драма'],
        director: 'Иван Петров',
        year: '2015',
        kpRating: 8,
        type: 'film'
    });

    assert.ok(good.predicted > 7);
    assert.ok(good.predicted <= 10);
    assert.ok(good.probability >= 1 && good.probability <= 99);
    assert.ok(good.probability > 50);
    assert.ok(good.factors.some(factor => factor.text.includes('драма')));
    assert.ok(good.factors.some(factor => factor.text.includes('КП 8.0 →')));
    assert.ok(good.factors.length <= 4);
    assert.ok(good.support > 0);

    const bad = forecast.predictFilm(model, {
        kpId: 2,
        name: 'Слабый',
        genres: ['комедия'],
        director: 'Пётр Иванов',
        year: '1985',
        kpRating: 5.8,
        type: 'series'
    });

    assert.ok(bad.predicted < 7);
    assert.ok(bad.predicted >= 1);
    assert.ok(bad.probability < 50);

    // Экстремальные данные всё равно зажимаются в 1–10.
    const extreme = forecast.predictFilm({ ...model, mu: 20 }, { genres: [] });
    assert.ok(extreme.predicted <= 10);
    const low = forecast.predictFilm({ ...model, mu: -5 }, { genres: [] });
    assert.ok(low.predicted >= 1);
});

test('crossValidate проверяет прогноз на скрытых оценках', () => {
    assert.equal(forecast.crossValidate(sampleRatings().slice(0, 19), 5, NOW), null);

    const result = forecast.crossValidate(sampleRatings(), 5, NOW);
    assert.equal(result.count, 36);
    assert.ok(result.mae >= 0);
    assert.ok(result.rmse >= result.mae);
    assert.ok(result.within1 >= 0 && result.within1 <= 1);
    // На синтетике с оценками 5 и 9 ошибка около балла, но не катастрофическая.
    assert.ok(result.mae < 2);
    assert.ok(result.rmse < 2);
});

test('findSimilar ищет оценённые 8+ фильмы по жанрам/режиссёру и кэширует', () => {
    const ratings = [
        rated(1, 9, { genres: ['драма', 'фантастика'], directors: ['Кристофер Нолан'], year: '2010', kpRating: 8.5 }),
        rated(2, 8, { genres: ['драма'], directors: ['Другой'], year: '2005', kpRating: 7.8 }),
        rated(3, 7, { genres: ['драма', 'фантастика'], directors: ['Кристофер Нолан'], year: '2010', kpRating: 8.5 }),
        rated(4, 10, { genres: ['комедия'], directors: ['Кто-то'], year: '2000', kpRating: 7.0 })
    ];

    const film = {
        kpId: 999,
        name: 'Новый',
        genres: ['драма', 'фантастика'],
        director: 'Кристофер Нолан',
        year: '2014',
        kpRating: 8.4,
        type: 'film'
    };

    const cache = new Map();
    const result = forecast.findSimilar(film, ratings, { cache });

    assert.deepEqual(result.map(item => item.kpId), [1, 2]);
    assert.ok(result[0].rating >= 8);

    // Из кэша возвращается тот же массив.
    const cacheKey = String(forecast.filmKey(film));
    assert.ok(cache.has(cacheKey));
    assert.equal(forecast.findSimilar(film, ratings, { cache }), cache.get(cacheKey));
    // Без кэша результат тот же по составу, но новый массив.
    assert.deepEqual(forecast.findSimilar(film, ratings), result);

    // Фильм без общих жанров/режиссёра не находит ничего.
    assert.deepEqual(forecast.findSimilar({ name: 'Документалка', genres: ['документальное'], year: '2020' }, ratings), []);
    // Тот же kpId не считается похожим на самого себя.
    assert.ok(!forecast.findSimilar({ ...film, kpId: 1 }, ratings).some(item => item.kpId === 1));
    // Учитывается лимит.
    assert.equal(forecast.findSimilar(film, ratings, { limit: 1 }).length, 1);
});

test('buildForecast: исключает уже оценённые и сортирует по убыванию прогноза', () => {
    const ratings = sampleRatings();
    const films = [
        { kpId: 100, name: 'Уже оценён', genres: ['драма'], year: '2015' },
        { kpId: 501, name: 'Слабый', genres: ['комедия'], director: 'Пётр Иванов', year: '1985', kpRating: 5.8 },
        { kpId: 502, name: 'Сильный', genres: ['драма'], director: 'Иван Петров', year: '2015', kpRating: 8.0 },
        { kpId: 503, name: 'Средний', genres: [], year: '2000' }
    ];

    const result = forecast.buildForecast({ ratings, films, now: NOW });

    assert.ok(result.model);
    assert.ok(result.accuracy);
    assert.equal(result.model.residualSigma, Math.max(1, result.accuracy.rmse));
    assert.ok(result.ratedKeys.has(100));
    assert.equal(result.forecast.length, 3);
    assert.ok(!result.forecast.some(item => item.film.kpId === 100));
    assert.equal(result.forecast[0].film.kpId, 502);
    assert.equal(result.forecast[result.forecast.length - 1].film.kpId, 501);
    for (let i = 1; i < result.forecast.length; i++) {
        assert.ok(result.forecast[i - 1].predicted >= result.forecast[i].predicted);
    }

    // Без оценок — пустой результат без падения.
    const empty = forecast.buildForecast({ ratings: [], films });
    assert.equal(empty.model, null);
    assert.equal(empty.accuracy, null);
    assert.deepEqual(empty.forecast, []);
    assert.equal(empty.ratedKeys.size, 0);
});

test('buildForecast: sigma не меньше 1 и есть запасное значение без проверки', () => {
    const ratings = sampleRatings().slice(0, 10); // мало для кросс-валидации
    const result = forecast.buildForecast({ ratings, films: [], now: NOW });

    assert.equal(result.accuracy, null);
    assert.equal(result.model.residualSigma, 1.4);

    const custom = forecast.buildForecast({ ratings, films: [], now: NOW, fallbackSigma: 2.5, residualMin: 0.5 });
    assert.equal(custom.model.residualSigma, 2.5);
});

test('statEntries фильтрует по числу оценок и сортирует по средней', () => {
    const map = new Map();
    forecast.addToStat(map, 'a', 8);
    forecast.addToStat(map, 'a', 6);
    forecast.addToStat(map, 'b', 9);
    forecast.addToStat(map, 'b', 9);
    forecast.addToStat(map, 'c', 10);
    forecast.addToStat(map, '', 10); // пустой ключ игнорируется

    assert.equal(map.size, 3);
    assert.deepEqual(forecast.statEntries(map, 2), [
        { key: 'a', label: 'a', count: 2, avg: 7 },
        { key: 'b', label: 'b', count: 2, avg: 9 }
    ].sort((x, y) => y.avg - x.avg || y.count - x.count));
    assert.deepEqual(forecast.statEntries(map, 1).map(entry => entry.key), ['c', 'b', 'a']);
    assert.equal(map.get('a').wsum, 14);
});

test('forecastMatches и ratingsMatches фильтруют по строке, жанру, баллу', () => {
    const item = {
        predicted: 8.2,
        film: { name: 'Начало', nameEng: 'Inception', director: 'Кристофер Нолан', genres: ['Фантастика', 'Триллер'] }
    };

    assert.equal(forecast.forecastMatches(item, {}), true);
    assert.equal(forecast.forecastMatches(item, { minScore: 8.5 }), false);
    assert.equal(forecast.forecastMatches(item, { genre: 'фантастика' }), true);
    assert.equal(forecast.forecastMatches(item, { genre: 'драма' }), false);
    assert.equal(forecast.forecastMatches(item, { query: 'inception' }), true);
    assert.equal(forecast.forecastMatches(item, { query: 'нолан' }), true);
    assert.equal(forecast.forecastMatches(item, { query: 'нет' }), false);

    const ratedItem = {
        rating: 8,
        name: 'Начало',
        nameEng: 'Inception',
        genres: ['Фантастика'],
        directors: ['Кристофер Нолан']
    };

    assert.equal(forecast.ratingsMatches(ratedItem, {}), true);
    assert.equal(forecast.ratingsMatches(ratedItem, { ratingFilter: '8' }), true);
    assert.equal(forecast.ratingsMatches(ratedItem, { ratingFilter: '7' }), false);
    assert.equal(forecast.ratingsMatches({ ...ratedItem, rating: 4 }, { ratingFilter: 'low' }), true);
    assert.equal(forecast.ratingsMatches({ ...ratedItem, rating: 5 }, { ratingFilter: 'low' }), false);
    assert.equal(forecast.ratingsMatches(ratedItem, { genre: 'фантастика', query: 'нолан' }), true);
    assert.equal(forecast.ratingsMatches(ratedItem, { genre: 'драма' }), false);
});

test('поиск в прогнозе и оценках нормализует регистр, ё/е и пробелы', () => {
    const forecastItem = {
        predicted: 8.0,
        film: {
            name: 'Ёжик в тумане',
            nameEng: 'Hedgehog in the Fog',
            director: 'Юрий Норштейн',
            genres: ['Мультфильм']
        }
    };

    assert.equal(forecast.forecastMatches(forecastItem, { query: 'ЕЖИК' }), true);
    assert.equal(forecast.forecastMatches(forecastItem, { query: '  ёжик   в  тумане ' }), true);
    assert.equal(forecast.forecastMatches(forecastItem, { query: 'норштейн' }), true);
    assert.equal(forecast.forecastMatches(forecastItem, { query: 'ежик в тумане' }), true);
    assert.equal(forecast.forecastMatches(forecastItem, { query: 'ёж' }), true);
    assert.equal(forecast.forecastMatches(forecastItem, { query: 'еж' }), true);
    assert.equal(forecast.forecastMatches(forecastItem, { query: 'медведь' }), false);

    const ratedItem = {
        rating: 9,
        name: 'Ёлка',
        nameEng: 'Tree',
        genres: ['Драма'],
        directors: ['Пётр Иванов']
    };

    assert.equal(forecast.ratingsMatches(ratedItem, { query: 'елка' }), true);
    assert.equal(forecast.ratingsMatches(ratedItem, { query: 'ЁЛКА' }), true);
    assert.equal(forecast.ratingsMatches(ratedItem, { query: 'петр' }), true);
    assert.equal(forecast.ratingsMatches(ratedItem, { query: 'ПЁТР   ИВАНОВ' }), true);
    assert.equal(forecast.ratingsMatches(ratedItem, { query: 'драма' }), true);
    assert.equal(forecast.ratingsMatches(ratedItem, { query: 'комедия' }), false);
});

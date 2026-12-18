// Модель прогноза оценок, проверка точности (кросс-валидация) и подбор
// похожих оценённых фильмов. Чистые функции без DOM и глобального состояния —
// используются страницей Оценки.html и тестами.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(require('./core.js'));
    } else {
        root.KinoLogic = root.KinoLogic || {};
        root.KinoLogic.forecast = factory(root.KinoLogic.core);
    }
})(typeof self !== 'undefined' ? self : this, function (core) {
    const { mean, clamp, normalCdf, normalizeKey, normalizeSearchText, ratingWeight, weightedMean } = core;

    const FORECAST_GENRE_MIN = 4;
    const FORECAST_DIRECTOR_MIN = 3;
    const SIMILAR_LIMIT = 3;

    // count/sum — обычные статистика и средняя для страницы «Статистика»;
    // weight/wsum — взвешенные по свежести значения для модели прогноза.
    function addToStat(map, key, rating, label, weight = 1) {
        if (!key) return;
        let entry = map.get(key);

        if (!entry) {
            entry = { count: 0, sum: 0, wsum: 0, weight: 0, label: label || key };
            map.set(key, entry);
        }

        entry.count++;
        entry.sum += rating;
        entry.wsum += rating * weight;
        entry.weight += weight;
    }

    function buildModel(ratings, mu, now = Date.now()) {
        const genres = new Map();
        const directors = new Map();
        const decades = new Map();

        for (const item of ratings) {
            const weight = ratingWeight(item, now);

            for (const genre of item.genres || []) {
                addToStat(genres, normalizeKey(genre), item.rating, genre, weight);
            }

            for (const director of item.directors || []) {
                addToStat(directors, normalizeKey(director), item.rating, director, weight);
            }

            const year = Number(item.year);
            if (year > 1880 && year < 2100) {
                const decade = Math.floor(year / 10) * 10;
                addToStat(decades, String(decade), item.rating, `${decade}-е`, weight);
            }
        }

        // Взвешенная регрессия «оценка пользователя ~ рейтинг Кинопоиска».
        const points = ratings
            .filter(item => Number(item.kpRating) > 0)
            .map(item => ({ x: Number(item.kpRating), y: item.rating, w: ratingWeight(item, now) }));

        let slope = 0;
        let intercept = mu;
        let correlation = 0;

        if (points.length >= 30) {
            const totalWeight = points.reduce((sum, point) => sum + point.w, 0);
            const meanX = points.reduce((sum, point) => sum + point.w * point.x, 0) / totalWeight;
            const meanY = points.reduce((sum, point) => sum + point.w * point.y, 0) / totalWeight;
            let cov = 0;
            let varX = 0;
            let varY = 0;

            for (const point of points) {
                cov += point.w * (point.x - meanX) * (point.y - meanY);
                varX += point.w * (point.x - meanX) ** 2;
                varY += point.w * (point.y - meanY) ** 2;
            }

            if (varX > 0 && varY > 0) {
                slope = cov / varX;
                intercept = meanY - slope * meanX;
                correlation = cov / Math.sqrt(varX * varY);
            }
        }

        return { mu, genres, directors, decades, slope, intercept, correlation, points: points.length };
    }

    // Отклонение от средней с усадкой: редкие жанры/режиссёры не завышают прогноз.
    // Суммы взвешены по свежести оценок, поэтому «вес» записи — entry.weight.
    function deviation(model, map, key, shrink) {
        const entry = map.get(key);
        if (!entry || !entry.count) return null;

        const weight = entry.weight || entry.count;
        const weightedSum = Number.isFinite(entry.wsum) ? entry.wsum : entry.sum;

        return (weightedSum - model.mu * weight) / (weight + shrink);
    }

    function genreDeviation(model, film) {
        const values = [];
        let support = 0;

        for (const genre of film.genres || []) {
            const key = normalizeKey(genre);
            const entry = model.genres.get(key);
            const value = deviation(model, model.genres, key, 5);

            if (value !== null) {
                values.push(value);
                support += entry.count;
            }
        }

        return { value: values.length ? mean(values) : 0, support, matched: values.length };
    }

    function directorDeviation(model, film) {
        const names = String(film.director || '')
            .split(',')
            .map(value => value.trim())
            .filter(Boolean);

        const values = [];
        let support = 0;
        let best = null;

        for (const name of names) {
            const key = normalizeKey(name);
            const entry = model.directors.get(key);
            const value = deviation(model, model.directors, key, 3);

            if (value !== null) {
                values.push(value);
                support += entry.count;

                if (!best || Math.abs(value) > Math.abs(best.value)) {
                    best = { name, value, count: entry.count };
                }
            }
        }

        return {
            value: values.length ? mean(values) : 0,
            support,
            best
        };
    }

    function decadeDeviation(model, film) {
        const year = Number(film.year);
        if (!(year > 1880 && year < 2100)) return { value: 0, support: 0, decade: null };

        const decade = Math.floor(year / 10) * 10;
        const entry = model.decades.get(String(decade));
        const value = deviation(model, model.decades, String(decade), 8);

        return {
            value: value || 0,
            support: entry ? entry.count : 0,
            decade
        };
    }

    function kpDeviation(model, film) {
        const kpRating = Number(film.kpRating);

        if (!(kpRating > 0) || !(model.slope > 0) || !(model.correlation > 0.05)) {
            return { value: 0, predicted: null, rating: kpRating || null };
        }

        const predicted = clamp(model.intercept + model.slope * kpRating, 1, 10);
        return {
            value: (predicted - model.mu) * clamp(model.correlation * 1.5, 0, 1),
            predicted,
            rating: kpRating
        };
    }

    function filmKey(film) {
        return Number(film.kpId) || `${normalizeKey(film.name)}|${film.year || ''}`;
    }

    // Прогноз: средняя + вклад жанров, режиссёра, десятилетия и рейтинга КП.
    function predictFilm(model, film) {
        const genre = genreDeviation(model, film);
        const director = directorDeviation(model, film);
        const decade = decadeDeviation(model, film);
        const kp = kpDeviation(model, film);

        const predicted = clamp(
            model.mu
                + genre.value * 0.55
                + director.value * 0.30
                + decade.value * 0.10
                + kp.value * 0.35,
            1,
            10
        );

        const sigma = model.residualSigma || 1.4;
        const probability = clamp((1 - normalCdf((7.5 - predicted) / sigma)) * 100, 1, 99);

        const factors = [];

        if (genre.matched) {
            const strongest = (film.genres || [])
                .map(genreName => ({
                    name: genreName,
                    value: deviation(model, model.genres, normalizeKey(genreName), 5)
                }))
                .filter(entry => entry.value !== null)
                .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))[0];

            if (strongest && Math.abs(strongest.value) >= 0.15) {
                factors.push({ text: `${strongest.name} ${strongest.value > 0 ? '+' : '−'}${Math.abs(strongest.value).toFixed(1)}`, dir: strongest.value > 0 ? 'up' : 'down' });
            }
        }

        if (director.best && Math.abs(director.best.value) >= 0.2) {
            factors.push({
                text: `${director.best.name} ${director.best.value > 0 ? '+' : '−'}${Math.abs(director.best.value).toFixed(1)}`,
                dir: director.best.value > 0 ? 'up' : 'down'
            });
        }

        if (kp.predicted !== null) {
            factors.push({ text: `КП ${kp.rating.toFixed(1)} → ${kp.predicted.toFixed(1)}`, dir: 'flat' });
        }

        if (decade.decade && Math.abs(decade.value) >= 0.25) {
            factors.push({
                text: `${decade.decade}-е ${decade.value > 0 ? '+' : '−'}${Math.abs(decade.value).toFixed(1)}`,
                dir: decade.value > 0 ? 'up' : 'down'
            });
        }

        const support = genre.support + director.support * 2 + decade.support;

        return {
            film,
            predicted: Math.round(predicted * 10) / 10,
            probability: Math.round(probability),
            factors: factors.slice(0, 4),
            support,
            match: genre.matched + (director.best ? 1 : 0)
        };
    }

    // Честная проверка точности: k фолдов, модель обучается на (k-1)/k оценок
    // и предсказывает оставшуюся часть, которую не видела.
    function crossValidate(ratings, folds = 5, now = Date.now()) {
        if (ratings.length < 20) return null;

        const buckets = Array.from({ length: folds }, () => []);
        ratings.forEach((item, index) => buckets[index % folds].push(item));

        const predictions = [];

        for (let fold = 0; fold < folds; fold++) {
            const train = [];

            for (let other = 0; other < folds; other++) {
                if (other !== fold) train.push(...buckets[other]);
            }

            if (!train.length) continue;

            const model = buildModel(train, weightedMean(train, now), now);

            for (const item of buckets[fold]) {
                predictions.push({
                    actual: item.rating,
                    predicted: predictFilm(model, item).predicted
                });
            }
        }

        if (!predictions.length) return null;

        const errors = predictions.map(point => point.predicted - point.actual);
        const mae = mean(errors.map(Math.abs));
        const rmse = Math.sqrt(mean(errors.map(error => error * error)));
        const within1 = predictions.filter(point => Math.abs(point.predicted - point.actual) <= 1).length / predictions.length;

        return {
            count: predictions.length,
            mae,
            rmse,
            within1
        };
    }

    // Ищет среди оценок 8+ фильмы, похожие на данный: жанры, режиссёр,
    // близость года и рейтинга Кинопоиска. Результат можно кэшировать.
    function findSimilar(film, ratings, options = {}) {
        const limit = options.limit || SIMILAR_LIMIT;
        const cache = options.cache;
        const key = String(filmKey(film));
        if (cache && cache.has(key)) return cache.get(key);

        const genres = new Set((film.genres || []).map(normalizeKey).filter(Boolean));
        const directors = new Set(
            String(film.director || '')
                .split(',')
                .map(normalizeKey)
                .filter(Boolean)
        );
        const year = Number(film.year);
        const kpRating = Number(film.kpRating);
        const filmType = film.type || 'film';

        const candidates = [];

        for (const rated of ratings) {
            if (rated.rating < 8) continue;
            if (Number(rated.kpId) === Number(film.kpId)) continue;

            let overlap = 0;
            for (const genre of rated.genres || []) {
                if (genres.has(normalizeKey(genre))) overlap++;
            }

            let sameDirector = false;
            if (directors.size) {
                for (const director of rated.directors || []) {
                    if (directors.has(normalizeKey(director))) {
                        sameDirector = true;
                        break;
                    }
                }
            }

            if (!overlap && !sameDirector) continue;

            let score = overlap * 2 + (sameDirector ? 5 : 0);

            const ratedYear = Number(rated.year);
            if (year > 0 && ratedYear > 0) {
                const diff = Math.abs(year - ratedYear);
                if (diff <= 3) score += 1.2;
                else if (diff <= 10) score += 0.6;
                else if (Math.floor(year / 10) === Math.floor(ratedYear / 10)) score += 0.3;
            }

            const ratedKp = Number(rated.kpRating);
            if (kpRating > 0 && ratedKp > 0) {
                score += Math.max(0, 1 - Math.abs(kpRating - ratedKp) / 10) * 1.5;
            }

            if (filmType === (rated.type || 'film')) score += 0.4;
            if (score < 3) continue;

            candidates.push({ rated, score });
        }

        candidates.sort((a, b) =>
            b.score - a.score ||
            b.rated.rating - a.rated.rating ||
            String(b.rated.ratedAt).localeCompare(String(a.rated.ratedAt))
        );

        const result = candidates.slice(0, limit).map(entry => entry.rated);
        if (cache) cache.set(key, result);
        return result;
    }

    // Собирает всё для страницы прогноза: модель, точность и отсортированный
    // прогноз по фильмам, которых ещё нет среди оценок.
    function buildForecast(options = {}) {
        const ratings = options.ratings || [];
        const films = options.films || [];
        const folds = options.folds || 5;
        const now = options.now ?? Date.now();
        const residualMin = options.residualMin ?? 1.0;
        const fallbackSigma = options.fallbackSigma ?? 1.4;

        if (!ratings.length) {
            return { model: null, accuracy: null, forecast: [], ratedKeys: new Set() };
        }

        const mu = weightedMean(ratings, now);
        const model = buildModel(ratings, mu, now);
        const accuracy = crossValidate(ratings, folds, now);

        // Ширина разброса для вероятностей — ошибка кросс-проверки, а не
        // подгонка на тех же оценках, по которым модель строилась.
        model.residualSigma = Math.max(residualMin, accuracy ? accuracy.rmse : fallbackSigma);

        const ratedKeys = new Set(ratings.map(item => Number(item.kpId)).filter(Boolean));

        const forecast = films
            .filter(film => !ratedKeys.has(Number(film.kpId)))
            .map(film => predictFilm(model, film))
            .sort((a, b) => b.predicted - a.predicted);

        return { model, accuracy, forecast, ratedKeys };
    }

    // Записи для вкладки «Статистика»: только ключи с достаточным числом оценок.
    function statEntries(map, minCount) {
        const entries = [];

        for (const [key, value] of map.entries()) {
            if (value.count < minCount) continue;

            entries.push({
                key,
                label: value.label || key,
                count: value.count,
                avg: value.sum / value.count
            });
        }

        entries.sort((a, b) => b.avg - a.avg || b.count - a.count);
        return entries;
    }

    function forecastMatches(item, filters = {}) {
        const { query: rawQuery = '', genre: rawGenre = '', minScore = 0 } = filters;
        const query = normalizeSearchText(rawQuery);
        const genre = normalizeKey(rawGenre);

        if (item.predicted < minScore) return false;

        if (genre) {
            const hasGenre = (item.film.genres || []).some(value => normalizeKey(value) === genre);
            if (!hasGenre) return false;
        }

        if (!query) return true;

        const haystack = normalizeSearchText([
            item.film.name,
            item.film.nameEng,
            item.film.director,
            ...(item.film.genres || [])
        ].join(' '));

        return haystack.includes(query);
    }

    function ratingsMatches(item, filters = {}) {
        const { query: rawQuery = '', genre: rawGenre = '', ratingFilter = '' } = filters;
        const query = normalizeSearchText(rawQuery);
        const genre = normalizeKey(rawGenre);
        const genres = item.genres || [];
        const directors = item.directors || [];

        if (ratingFilter) {
            if (ratingFilter === 'low') {
                if (item.rating > 4) return false;
            } else if (item.rating !== Number(ratingFilter)) {
                return false;
            }
        }

        if (genre) {
            const hasGenre = genres.some(value => normalizeKey(value) === genre);
            if (!hasGenre) return false;
        }

        if (!query) return true;

        const haystack = normalizeSearchText([
            item.name,
            item.nameEng,
            ...directors,
            ...genres
        ].join(' '));

        return haystack.includes(query);
    }

    return {
        FORECAST_GENRE_MIN,
        FORECAST_DIRECTOR_MIN,
        SIMILAR_LIMIT,
        addToStat,
        buildModel,
        deviation,
        genreDeviation,
        directorDeviation,
        decadeDeviation,
        kpDeviation,
        filmKey,
        predictFilm,
        crossValidate,
        findSimilar,
        buildForecast,
        statEntries,
        forecastMatches,
        ratingsMatches
    };
});

// Страница «Мои оценки»: DOM и состояние. Модель прогноза, проверка точности
// и подбор похожих фильмов — в logic/forecast.js.
const Core = window.KinoLogic.core;
const Forecast = window.KinoLogic.forecast;
const { escapeHtml, debounce } = window.KinoUtils;
const SEARCH_DEBOUNCE_MS = 180;
const FILTERS_STORAGE_KEY = 'ratingsFilters';
const FILTER_CONTROL_IDS = [
    'fcSearch', 'fcGenre', 'fcSort', 'fcMin',
    'rtSearch', 'rtGenre', 'rtRating', 'rtSort'
];

const debouncedForecastRender = debounce(renderForecast, SEARCH_DEBOUNCE_MS);
const debouncedRatingsRender = debounce(renderRatingsList, SEARCH_DEBOUNCE_MS);

function scheduleForecastRender() {
    debouncedForecastRender();
}

function scheduleRatingsRender() {
    debouncedRatingsRender();
}

const state = {
    tab: 'forecast',
    ratings: [],
    films: [],
    ratingsMeta: null,
    filmsMeta: null,
    ratingsSource: 'none',
    filmsSource: 'none',
    model: null,
    accuracy: null,
    similarCache: new Map(),
    ratedKeys: new Set(),
    forecast: [],
    forecastShown: 60,
    ratingsShown: 150,
    pendingGenres: null
};

const FORECAST_GENRE_MIN = Forecast.FORECAST_GENRE_MIN;
const FORECAST_DIRECTOR_MIN = Forecast.FORECAST_DIRECTOR_MIN;
const RATING_HALF_LIFE_YEARS = Core.RATING_HALF_LIFE_YEARS;
const MIN_RATING_WEIGHT = Core.MIN_RATING_WEIGHT;
const YEAR_MS = Core.YEAR_MS;
const SIMILAR_LIMIT = Forecast.SIMILAR_LIMIT;

// ---------- Утилиты (делегируют в logic/core.js) ----------

const mean = Core.mean;
const median = Core.median;
const std = Core.std;
const clamp = Core.clamp;
const normalizeKey = Core.normalizeKey;

function ratingWeight(item) {
    return Core.ratingWeight(item);
}

function weightedMean(items) {
    return Core.weightedMean(items);
}

function formatDate(iso) {
    return Core.formatDate(iso);
}

function formatDateShort(iso) {
    return Core.formatDateShort(iso);
}

function setStatus(text, isError = false) {
    const node = document.getElementById('syncStatus');
    if (!node) return;

    node.textContent = text;
    node.classList.toggle('error', isError);
}

// ---------- Сохранение фильтров и поиска ----------

function loadSavedFilters() {
    try {
        const raw = localStorage.getItem(FILTERS_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function saveFilters() {
    try {
        const data = {};
        for (const id of FILTER_CONTROL_IDS) {
            const node = document.getElementById(id);
            if (node) data[id] = node.value;
        }
        localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify(data));
    } catch {
        // localStorage недоступен или переполнен — фильтры просто не запомнятся
    }
}

function restoreFilters() {
    const saved = loadSavedFilters();

    // Жанры восстанавливаются после заполнения списка жанров из оценок.
    state.pendingGenres = {
        fcGenre: typeof saved.fcGenre === 'string' ? saved.fcGenre : null,
        rtGenre: typeof saved.rtGenre === 'string' ? saved.rtGenre : null
    };

    for (const id of FILTER_CONTROL_IDS) {
        if (id === 'fcGenre' || id === 'rtGenre') continue;
        const node = document.getElementById(id);
        if (!node || typeof saved[id] !== 'string') continue;
        node.value = saved[id];
    }
}

function setupFilterPersistence() {
    for (const id of FILTER_CONTROL_IDS) {
        const node = document.getElementById(id);
        if (!node) continue;
        node.addEventListener('input', saveFilters);
        node.addEventListener('change', saveFilters);
    }
}

// ---------- Загрузка данных ----------

function applyRatingsPayload(payload, source) {
    if (payload && Array.isArray(payload.ratings)) {
        state.ratings = payload.ratings
            .filter(item => item && item.kpId && Number(item.rating) >= 1 && Number(item.rating) <= 10)
            .map(item => ({
                ...item,
                rating: Number(item.rating),
                genres: Array.isArray(item.genres) ? item.genres : [],
                directors: Array.isArray(item.directors) ? item.directors : []
            }));
        state.ratingsMeta = payload;
        state.ratingsSource = source || 'none';
    } else {
        state.ratings = [];
        state.ratingsMeta = null;
        state.ratingsSource = 'none';
    }
}

function applyFilmsPayload(payload, source) {
    if (payload && Array.isArray(payload.films)) {
        state.films = payload.films.filter(item => item && item.name);
        state.filmsMeta = payload;
        state.filmsSource = source || 'none';
    } else {
        state.films = [];
        state.filmsMeta = null;
        state.filmsSource = 'none';
    }
}

// Источник данных выбирает KinoDataSource: снимок из IndexedDB на статическом
// хостинге (GitHub Pages) или файлы ratings-data.js / films-data.js на локальном
// сервере и по file://.
async function loadAll(silent = false) {
    const reloadBtn = document.getElementById('reloadBtn');
    if (reloadBtn) reloadBtn.disabled = true;

    if (!silent) setStatus('Читаю данные…');

    let loaded = null;
    try {
        loaded = window.KinoDataSource ? await window.KinoDataSource.loadAll() : null;
    } catch (error) {
        setStatus('Не удалось прочитать данные: ' + error.message, true);
    }

    const ratings = loaded ? loaded.ratings : { payload: null, source: 'none' };
    const films = loaded ? loaded.watchlist : { payload: null, source: 'none' };

    applyRatingsPayload(ratings.payload, ratings.source);
    applyFilmsPayload(films.payload, films.source);

    if (reloadBtn) reloadBtn.disabled = false;

    buildAll();
}

async function reloadAll() {
    await loadAll();
}

// Снимок, импортированный из файла, применяется сразу, без перезагрузки.
if (window.KinoSnapshotUI) {
    window.KinoSnapshotUI.setApplyHandler(snapshot => {
        if (!snapshot) return;

        if (snapshot.ratings) applyRatingsPayload(snapshot.ratings, 'snapshot');
        if (snapshot.watchlist) applyFilmsPayload(snapshot.watchlist, 'snapshot');

        debouncedForecastRender.cancel();
        debouncedRatingsRender.cancel();
        buildAll();
    });
}

// ---------- Модель (делегирует в logic/forecast.js) ----------

function buildModel(ratings, mu) {
    return Forecast.buildModel(ratings, mu);
}

function deviation(map, key, shrink) {
    return Forecast.deviation(state.model, map, key, shrink);
}

function genreDeviation(film) {
    return Forecast.genreDeviation(state.model, film);
}

function directorDeviation(film) {
    return Forecast.directorDeviation(state.model, film);
}

function decadeDeviation(film) {
    return Forecast.decadeDeviation(state.model, film);
}

function kpDeviation(film) {
    return Forecast.kpDeviation(state.model, film);
}

function filmKey(film) {
    return Forecast.filmKey(film);
}

function predictFilm(film) {
    return Forecast.predictFilm(state.model, film);
}

function crossValidate(ratings, folds = 5) {
    return Forecast.crossValidate(ratings, folds);
}

function findSimilar(film) {
    return Forecast.findSimilar(film, state.ratings, { cache: state.similarCache });
}

// ---------- Построение ----------

function buildAll() {
    const ratings = state.ratings;
    debouncedForecastRender.cancel();
    debouncedRatingsRender.cancel();

    if (!ratings.length) {
        state.model = null;
        state.accuracy = null;
        state.similarCache = new Map();
        state.ratedKeys = new Set();
        state.forecast = [];
        setStatus('Оценки не загружены. Импортируйте снимок Кинопоиска (.json) или запустите синхронизацию на компьютере.', true);
        renderKpis();
        renderForecast();
        renderRatingsList();
        renderStats();
        return;
    }

    const result = Forecast.buildForecast({ ratings, films: state.films });

    state.model = result.model;
    state.accuracy = result.accuracy;
    state.ratedKeys = result.ratedKeys;
    state.forecast = result.forecast;
    state.similarCache = new Map();

    const ratingsDate = formatDate(state.ratingsMeta?.updatedAt) || 'дата неизвестна';
    const filmsDate = formatDate(state.filmsMeta?.updatedAt);
    const ratingsMark = state.ratingsSource === 'snapshot' ? ' · снимок' : '';
    const parts = [`Оценки: ${ratings.length} · ${ratingsDate}${ratingsMark}`];

    if (state.films.length) {
        const filmsMark = state.filmsSource === 'snapshot' ? ' · снимок' : '';
        parts.push(`«Буду смотреть»: ${state.films.length}${filmsDate ? ` · ${filmsDate}` : ''}${filmsMark}`);
    } else {
        parts.push('«Буду смотреть» не загружен — прогноз недоступен');
    }

    setStatus(parts.join(' · '));

    fillGenreControls();
    renderKpis();
    renderForecast();
    renderRatingsList();
    renderStats();
    renderForecastSummary();
}

function fillGenreControls() {
    const counts = new Map();

    for (const item of state.ratings) {
        for (const genre of item.genres) {
            const key = normalizeKey(genre);
            counts.set(key, (counts.get(key) || 0) + 1);
        }
    }

    const options = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([key, count]) => {
            const label = key.charAt(0).toUpperCase() + key.slice(1);
            return `<option value="${escapeHtml(key)}">${escapeHtml(label)} (${count})</option>`;
        })
        .join('');

    for (const id of ['fcGenre', 'rtGenre']) {
        const select = document.getElementById(id);
        if (!select) continue;

        const pending = state.pendingGenres && typeof state.pendingGenres[id] === 'string'
            ? state.pendingGenres[id]
            : null;
        const current = pending !== null ? pending : select.value;
        select.innerHTML = `<option value="">Все жанры</option>${options}`;
        select.value = [...select.options].some(option => option.value === current) ? current : '';
        if (state.pendingGenres) state.pendingGenres[id] = null;
    }

    saveFilters();
}

function renderKpis() {
    const node = document.getElementById('kpiGrid');
    if (!node) return;

    if (!state.ratings.length) {
        node.innerHTML = '';
        return;
    }

    const values = state.ratings.map(item => item.rating);
    const avg = mean(values);
    const med = median(values);
    const freshAverage = weightedMean(state.ratings);
    const liked = values.filter(value => value >= 8).length;
    const percent = Math.round((liked / values.length) * 100);

    node.innerHTML = `
        <div class="kpi">
            <div class="kpi-label">Всего оценок</div>
            <div class="kpi-value">${state.ratings.length}</div>
            <div class="kpi-note">в профиле Кинопоиска</div>
        </div>
        <div class="kpi">
            <div class="kpi-label">Средняя оценка</div>
            <div class="kpi-value">${avg.toFixed(2)}<small> / 10</small></div>
            <div class="kpi-note">медиана ${med.toFixed(1)} · с учётом свежести ${freshAverage.toFixed(2)}</div>
        </div>
        <div class="kpi">
            <div class="kpi-label">Оценки 8–10</div>
            <div class="kpi-value">${percent}<small>%</small></div>
            <div class="kpi-note">${liked} фильмов понравились</div>
        </div>
        <div class="kpi">
            <div class="kpi-label">Оценки 1–5</div>
            <div class="kpi-value">${values.filter(value => value <= 5).length}</div>
            <div class="kpi-note">${Math.round(values.filter(value => value <= 5).length / values.length * 100)}% от всех</div>
        </div>
    `;
}

function scoreClass(value) {
    if (value >= 8) return 'high';
    if (value >= 7) return 'good';
    if (value >= 5.5) return 'mid';
    return 'low';
}

function renderForecastSummary() {
    const node = document.getElementById('forecastSummary');
    if (!node) return;

    if (!state.forecast.length) {
        node.innerHTML = '';
        return;
    }

    const values = state.forecast.map(item => item.predicted);
    const avg = mean(values);
    const likely = state.forecast.filter(item => item.predicted >= 8).length;
    const accuracy = state.accuracy;
    const filmIds = new Set(
        state.films
            .map(film => Number(film.kpId))
            .filter(id => id > 0)
    );
    const excluded = state.ratings.length && filmIds.size
        ? state.ratings.filter(item => filmIds.has(Number(item.kpId))).length
        : 0;

    node.innerHTML = `
        <span class="summary-pill">Фильмов в прогнозе: <b>${state.forecast.length}</b></span>
        <span class="summary-pill">Средний прогноз: <b>${avg.toFixed(2)}</b></span>
        <span class="summary-pill">С прогнозом 8+: <b>${likely}</b></span>
        ${accuracy ? `<span class="summary-pill">Проверка: <b>±${accuracy.mae.toFixed(2)}</b> балла · в ±1 <b>${Math.round(accuracy.within1 * 100)}%</b></span>` : ''}
        ${excluded ? `<span class="summary-pill">Уже оценено и пропущено: <b>${excluded}</b></span>` : ''}
    `;
}

function forecastMatches(item, query, genre, minScore) {
    return Forecast.forecastMatches(item, { query, genre, minScore });
}

function renderForecast() {
    const list = document.getElementById('forecastList');
    const counter = document.getElementById('fcCounter');
    const moreWrap = document.getElementById('fcMoreWrap');
    if (!list) return;

    if (!state.ratings.length) {
        list.innerHTML = '<div class="empty">Нет данных об оценках. <b>Импортируйте снимок Кинопоиска</b> (кнопка «Импорт снимка») или запустите синхронизацию на компьютере.</div>';
        if (counter) counter.textContent = '';
        if (moreWrap) moreWrap.innerHTML = '';
        return;
    }

    if (!state.films.length) {
        list.innerHTML = '<div class="empty">Нет данных «Буду смотреть». <b>Импортируйте снимок Кинопоиска</b> с фильмами или запустите синхронизацию.</div>';
        if (counter) counter.textContent = '';
        if (moreWrap) moreWrap.innerHTML = '';
        return;
    }

    const query = document.getElementById('fcSearch').value.trim();
    const genre = document.getElementById('fcGenre').value;
    const minScore = Number(document.getElementById('fcMin').value) || 0;
    const sort = document.getElementById('fcSort').value;

    const filtered = state.forecast.filter(item => forecastMatches(item, query, genre, minScore));

    const sorters = {
        'pred-desc': (a, b) => b.predicted - a.predicted,
        'pred-asc': (a, b) => a.predicted - b.predicted,
        'year-desc': (a, b) => Number(b.film.year || 0) - Number(a.film.year || 0),
        'year-asc': (a, b) => Number(a.film.year || 0) - Number(b.film.year || 0),
        'kp-desc': (a, b) => Number(b.film.kpRating || 0) - Number(a.film.kpRating || 0),
        name: (a, b) => String(a.film.name).localeCompare(String(b.film.name), 'ru')
    };

    filtered.sort(sorters[sort] || sorters['pred-desc']);

    state.forecastShown = Math.min(state.forecastShown, Math.max(60, filtered.length));

    const visible = filtered.slice(0, state.forecastShown);

    list.innerHTML = visible.map(item => {
        const film = item.film;
        const genres = (film.genres || []).slice(0, 4)
            .map(value => `<span class="chip">${escapeHtml(value)}</span>`)
            .join('');
        const meta = [
            film.director ? `реж. ${escapeHtml(film.director)}` : '',
            film.duration ? `${film.duration} мин` : '',
            Number(film.kpRating) > 0 ? `КП ${Number(film.kpRating).toFixed(1)}` : ''
        ].filter(Boolean).join(' · ');
        const factors = item.factors
            .map(factor => `<span class="factor ${factor.dir}">${escapeHtml(factor.text)}</span>`)
            .join('');
        const similar = findSimilar(film);
        const similarHtml = similar.length
            ? `<div class="similar">Похоже на: ${similar.map(rated => {
                const ratedHref = `https://www.kinopoisk.ru/${rated.type || 'film'}/${rated.kpId}/`;
                return `<a href="${ratedHref}" target="_blank" rel="noopener" title="${escapeHtml(rated.name)} — ваша оценка ${rated.rating}">${escapeHtml(rated.name)} <b>${rated.rating}</b></a>`;
            }).join(', ')}</div>`
            : '';
        const href = film.kpId ? `https://www.kinopoisk.ru/${film.type || 'film'}/${film.kpId}/` : '';
        const title = href
            ? `<a href="${href}" target="_blank" rel="noopener">${escapeHtml(film.name)}</a>`
            : escapeHtml(film.name);

        return `
            <article class="forecast-card">
                <div class="score ${scoreClass(item.predicted)}">
                    <b>${item.predicted.toFixed(1)}</b>
                    <small>прогноз</small>
                </div>
                <div>
                    <div class="fc-title">${title}${film.year ? ` <span class="year">(${escapeHtml(film.year)})</span>` : ''}</div>
                    ${meta ? `<div class="fc-meta">${meta}</div>` : ''}
                    ${genres ? `<div class="chips">${genres}</div>` : ''}
                    ${factors ? `<div class="factors">${factors}</div>` : ''}
                    ${similarHtml}
                </div>
                <div class="prob">
                    <b>${item.probability}%</b>
                    <small>шанс, что<br>оценка 8+</small>
                </div>
            </article>
        `;
    }).join('');

    if (counter) {
        counter.textContent = `Показано ${visible.length} из ${filtered.length}`;
    }

    if (moreWrap) {
        if (visible.length < filtered.length) {
            moreWrap.innerHTML = `<button class="btn btn-light" onclick="showMoreForecast()">Показать ещё ${Math.min(60, filtered.length - visible.length)}</button>`;
        } else {
            moreWrap.innerHTML = '';
        }
    }
}

function showMoreForecast() {
    state.forecastShown += 60;
    renderForecast();
}

function ratingsMatches(item, query, genre, ratingFilter) {
    return Forecast.ratingsMatches(item, { query, genre, ratingFilter });
}

function renderRatingsList() {
    const list = document.getElementById('ratingsList');
    const counter = document.getElementById('rtCounter');
    const moreWrap = document.getElementById('rtMoreWrap');
    if (!list) return;

    if (!state.ratings.length) {
        list.innerHTML = '<div class="empty">Оценки не загружены. <b>Импортируйте снимок Кинопоиска</b> (кнопка «Импорт снимка»).</div>';
        if (counter) counter.textContent = '';
        if (moreWrap) moreWrap.innerHTML = '';
        return;
    }

    const query = document.getElementById('rtSearch').value.trim();
    const genre = document.getElementById('rtGenre').value;
    const ratingFilter = document.getElementById('rtRating').value;
    const sort = document.getElementById('rtSort').value;

    const filtered = state.ratings.filter(item => ratingsMatches(item, query, genre, ratingFilter));

    const sorters = {
        'date-desc': (a, b) => String(b.ratedAt).localeCompare(String(a.ratedAt)),
        'date-asc': (a, b) => String(a.ratedAt).localeCompare(String(b.ratedAt)),
        'rating-desc': (a, b) => b.rating - a.rating || String(b.ratedAt).localeCompare(String(a.ratedAt)),
        'rating-asc': (a, b) => a.rating - b.rating || String(a.ratedAt).localeCompare(String(b.ratedAt)),
        name: (a, b) => String(a.name).localeCompare(String(b.name), 'ru'),
        'year-desc': (a, b) => Number(b.year || 0) - Number(a.year || 0)
    };

    filtered.sort(sorters[sort] || sorters['date-desc']);

    state.ratingsShown = Math.min(Math.max(state.ratingsShown, 150), Math.max(150, filtered.length));
    const visible = filtered.slice(0, state.ratingsShown);

    list.innerHTML = visible.map(item => {
        const href = `https://www.kinopoisk.ru/${item.type || 'film'}/${item.kpId}/`;
        const genres = item.genres.slice(0, 4).join(', ');
        const directors = item.directors.slice(0, 2).join(', ');
        const meta = [
            directors ? `реж. ${escapeHtml(directors)}` : '',
            genres ? escapeHtml(genres) : ''
        ].filter(Boolean).join(' · ');
        const kp = Number(item.kpRating) > 0 ? `<b>${Number(item.kpRating).toFixed(1)}</b>` : '—';

        return `
            <div class="rated-row">
                <div class="vote-badge vote-${item.rating}">${item.rating}</div>
                <div>
                    <div class="rr-title">
                        <a href="${href}" target="_blank" rel="noopener">${escapeHtml(item.name)}</a>
                        ${item.year ? `<span class="year">(${escapeHtml(item.year)})</span>` : ''}
                    </div>
                    ${meta ? `<div class="rr-meta">${meta}</div>` : ''}
                </div>
                <div class="rr-kp">КП ${kp}</div>
                <div class="rr-date">${escapeHtml(formatDateShort(item.ratedAt))}</div>
            </div>
        `;
    }).join('');

    if (counter) {
        counter.textContent = `Показано ${visible.length} из ${filtered.length}`;
    }

    if (moreWrap) {
        if (visible.length < filtered.length) {
            moreWrap.innerHTML = `<button class="btn btn-light" onclick="showMoreRatings()">Показать ещё ${Math.min(150, filtered.length - visible.length)}</button>`;
        } else {
            moreWrap.innerHTML = '';
        }
    }
}

function showMoreRatings() {
    state.ratingsShown += 150;
    renderRatingsList();
}

function renderStats() {
    if (!state.ratings.length) {
        document.getElementById('distChart').innerHTML = '<div class="empty">Нет данных</div>';
        document.getElementById('genreStats').innerHTML = '';
        document.getElementById('directorStats').innerHTML = '';
        document.getElementById('decadeStats').innerHTML = '';
        document.getElementById('accuracyStats').innerHTML = '';
        return;
    }

    // Распределение 1–10.
    const counts = Array.from({ length: 10 }, () => 0);
    for (const item of state.ratings) counts[item.rating - 1]++;

    const maxCount = Math.max(...counts, 1);
    const total = state.ratings.length;
    const rows = [];

    for (let rating = 10; rating >= 1; rating--) {
        const count = counts[rating - 1];
        const width = Math.max(1, Math.round((count / maxCount) * 100));

        rows.push(`
            <div class="dist-row">
                <div class="dist-label">${rating}</div>
                <div class="bar-track"><div class="bar-fill v${rating}" style="width:${width}%"></div></div>
                <div class="dist-value">${count} · ${Math.round(count / total * 100)}%</div>
            </div>
        `);
    }

    document.getElementById('distChart').innerHTML = rows.join('');

    renderRankList('genreStats', statEntries(state.model.genres, FORECAST_GENRE_MIN), {
        countLabel: 'фильмов',
        max: 14
    });

    renderRankList('directorStats', statEntries(state.model.directors, FORECAST_DIRECTOR_MIN), {
        countLabel: 'фильмов',
        max: 14
    });

    // Десятилетия показываем по порядку (свежие сверху), иначе редкие
    // десятилетия с 2–3 фильмами выбиваются в топ по средней оценке.
    const decades = statEntries(state.model.decades, 5)
        .sort((a, b) => Number(b.key) - Number(a.key));

    renderRankList('decadeStats', decades, {
        countLabel: 'фильмов',
        max: 20
    });

    renderAccuracy();
}

function renderAccuracy() {
    const node = document.getElementById('accuracyStats');
    if (!node) return;

    const accuracy = state.accuracy;

    if (!accuracy) {
        node.innerHTML = '<div class="empty">Недостаточно оценок для проверки</div>';
        return;
    }

    node.innerHTML = `
        <div class="accuracy-grid">
            <div class="accuracy-item"><b>${accuracy.mae.toFixed(2)}</b><span>средняя ошибка, баллов (MAE)</span></div>
            <div class="accuracy-item"><b>${accuracy.rmse.toFixed(2)}</b><span>RMSE, баллов</span></div>
            <div class="accuracy-item"><b>${Math.round(accuracy.within1 * 100)}%</b><span>попаданий в ±1 балл</span></div>
            <div class="accuracy-item"><b>${accuracy.count}</b><span>проверенных оценок</span></div>
        </div>
        <div class="accuracy-note">
            Чем меньше MAE и RMSE, тем точнее прогноз. Проверка честная: каждая оценка
            предсказывается моделью, которая её не видела.
        </div>
    `;
}

function statEntries(map, minCount) {
    return Forecast.statEntries(map, minCount);
}

function renderRankList(elementId, entries, options = {}) {
    const node = document.getElementById(elementId);
    if (!node) return;

    if (!entries.length) {
        node.innerHTML = '<div class="empty">Мало данных для статистики</div>';
        return;
    }

    const visible = entries.slice(0, options.max || 12);
    const maxAvg = 10;
    const minAvg = 1;

    node.innerHTML = visible.map(entry => {
        const label = options.label ? options.label(entry.label) : entry.label;
        const percent = Math.round(((entry.avg - minAvg) / (maxAvg - minAvg)) * 100);

        return `
            <div class="rank-row">
                <div class="rank-name" title="${escapeHtml(label)}">${escapeHtml(label)}<span class="muted">${entry.count} ${options.countLabel || ''}</span></div>
                <div class="rank-score">
                    <div class="rank-bar"><span style="width:${percent}%"></span></div>
                    ${entry.avg.toFixed(2)}
                </div>
            </div>
        `;
    }).join('');
}

function switchTab(tab, options = {}) {
    const panel = document.getElementById(`tab-${tab}`);
    if (!panel) return;

    state.tab = tab;

    for (const button of document.querySelectorAll('.tab-btn')) {
        const active = button.dataset.tab === tab;
        button.classList.toggle('active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
        button.tabIndex = active ? 0 : -1;

        if (active && options.focus) button.focus();
    }

    for (const current of document.querySelectorAll('.tab-panel')) {
        const active = current.id === `tab-${tab}`;
        current.classList.toggle('active', active);
        current.hidden = !active;
    }
}

// Клавиатурная навигация по вкладкам: стрелки, Home, End.
function setupTabs() {
    const tablist = document.querySelector('.tabs[role="tablist"]');
    if (!tablist) return;

    tablist.addEventListener('keydown', event => {
        const current = event.target.closest ? event.target.closest('.tab-btn') : null;
        if (!current || !tablist.contains(current)) return;

        const tabs = [...tablist.querySelectorAll('.tab-btn')];
        const index = tabs.indexOf(current);
        let next = null;

        if (event.key === 'ArrowRight') next = tabs[(index + 1) % tabs.length];
        else if (event.key === 'ArrowLeft') next = tabs[(index - 1 + tabs.length) % tabs.length];
        else if (event.key === 'Home') next = tabs[0];
        else if (event.key === 'End') next = tabs[tabs.length - 1];
        else return;

        event.preventDefault();
        switchTab(next.dataset.tab, { focus: true });
    });
}

// ---------- Локальный сервер (если страница открыта через http://) ----------

async function setupServerTools() {
    const button = document.getElementById('syncNowBtn');
    if (!button || !window.KinoServer) return;

    if (await window.KinoServer.isAvailable()) {
        button.style.display = '';
    }
}

async function syncNow() {
    if (!window.KinoServer) return;

    const button = document.getElementById('syncNowBtn');
    const reloadBtn = document.getElementById('reloadBtn');
    if (button) button.disabled = true;
    if (reloadBtn) reloadBtn.disabled = true;

    setStatus('Синхронизация с Кинопоиском запущена…');

    try {
        try {
            await window.KinoServer.startSync('all');
        } catch (error) {
            if (error.status !== 409) throw error;
        }

        const sync = await window.KinoServer.waitForSync({
            onUpdate: status => {
                if (status.sync && status.sync.running) {
                    setStatus('Синхронизация идёт… Это может занять несколько минут.');
                }
            }
        });

        if (sync.exitCode === 0) {
            await loadAll();
        } else {
            setStatus(`Синхронизация завершилась с ошибкой (код ${sync.exitCode}). Подробности: sync\\ratings-last-run.log.`, true);
        }
    } catch (error) {
        setStatus('Сервер недоступен: ' + error.message, true);
    } finally {
        if (button) button.disabled = false;
        if (reloadBtn) reloadBtn.disabled = false;
    }
}

async function init() {
    switchTab(state.tab);
    setupTabs();
    restoreFilters();
    setupFilterPersistence();
    await loadAll();
    setupServerTools();
}

init();

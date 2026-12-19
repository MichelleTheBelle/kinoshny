// Страница «Выбор фильма»: DOM и состояние. Вся бизнес-логика — в logic/films.js.
const Core = window.KinoLogic.core;
const Films = window.KinoLogic.films;
const { escapeHtml, normalizeText, debounce } = window.KinoUtils;

let films = [];
let filmIdCounter = 0;
let deletedFilmKeys = loadDeletedKeys();
const selectedGenres = new Set();
const selectedCountries = new Set();
let genreMenuSignature = '';
let countryMenuSignature = '';
const FILTER_DEBOUNCE_MS = 150;
const FILTERS_STORAGE_KEY = 'filmsFilters';
const FILTER_CONTROLS = {
    query: 'filterSearch',
    yearFrom: 'filterYearFrom',
    yearTo: 'filterYearTo',
    durationFrom: 'filterDurationFrom',
    durationTo: 'filterDurationTo',
    ratingFrom: 'filterRatingFrom',
    ratingTo: 'filterRatingTo',
    director: 'filterDirector',
    yearSort: 'filterYearSort',
    durationSort: 'filterDurationSort'
};
let filtersReady = false;
let watchlistReady = false;

function showToast(message, type = 'info') {
    if (window.KinoUI) window.KinoUI.toast(message, { type });
}

// Адаптер, чтобы чистые функции из logic/films.js работали с текущими
// переменными страницы (films и filmIdCounter).
const filmStore = {
    get films() { return films; },
    set films(value) { films = value; },
    get nextId() { return filmIdCounter; },
    set nextId(value) { filmIdCounter = value; }
};

function sameValue(a, b) {
    return Films.sameValue(a, b);
}

function normalizeGenres(value) {
    return Films.normalizeGenres(value);
}

function genresKey(value) {
    return Films.genresKey(value);
}

function normalizeCountries(value) {
    return Films.normalizeCountries(value);
}

function countriesKey(value) {
    return Films.countriesKey(value);
}

function deletionKey(film) {
    return Films.deletionKey(film);
}

function loadDeletedKeys() {
    try {
        const parsed = JSON.parse(localStorage.getItem('deletedFilmKeys') || '[]');
        return new Set(Array.isArray(parsed) ? parsed : []);
    } catch (e) {
        return new Set();
    }
}

function saveDeletedKeys() {
    try {
        localStorage.setItem('deletedFilmKeys', JSON.stringify([...deletedFilmKeys]));
    } catch {
        // localStorage недоступен или переполнен — список удалённых не сохранится
    }
}

function readFilterField(id) {
    const node = document.getElementById(id);
    return node ? node.value : '';
}

function saveFilters() {
    if (!filtersReady) return;

    try {
        const data = {};
        for (const [key, id] of Object.entries(FILTER_CONTROLS)) {
            data[key] = readFilterField(id);
        }
        data.genres = [...selectedGenres];
        data.countries = [...selectedCountries];
        localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify(data));
    } catch {
        // localStorage недоступен или переполнен — фильтры просто не запомнятся
    }
}

function restoreFilters() {
    try {
        const raw = localStorage.getItem(FILTERS_STORAGE_KEY);
        if (!raw) return;

        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

        for (const [key, id] of Object.entries(FILTER_CONTROLS)) {
            const node = document.getElementById(id);
            if (node && typeof parsed[key] === 'string') node.value = parsed[key];
        }

        if (Array.isArray(parsed.genres)) {
            selectedGenres.clear();
            for (const value of parsed.genres) {
                if (typeof value === 'string' && value) selectedGenres.add(value);
            }
        }

        if (Array.isArray(parsed.countries)) {
            selectedCountries.clear();
            for (const value of parsed.countries) {
                if (typeof value === 'string' && value) selectedCountries.add(value);
            }
        }
    } catch {
        // повреждённый JSON или недоступный localStorage — оставляем фильтры пустыми
    }
}

function findFilmIndex(name, year, director) {
    return Films.findFilmIndex(films, name, year, director);
}

function findFilmIndexFlexible(film) {
    return Films.findFilmIndexFlexible(films, film);
}

function addOrUpdateFilm(film, options) {
    return Films.addOrUpdateFilm(filmStore, film, options || {});
}

function addFilm() {
    const filmInput = document.getElementById('filmInput');
    const yearInput = document.getElementById('yearInput');
    const directorInput = document.getElementById('directorInput');
    const durationInput = document.getElementById('durationInput');

    const name = filmInput.value.trim();
    const year = yearInput.value.trim();
    const director = directorInput.value.trim();
    const duration = durationInput.value.trim();

    if (!name) {
        showToast('Введите название фильма!', 'warning');
        return;
    }

    const result = addOrUpdateFilm({ name, year, director, duration }, { manual: true });

    if (result === 'duplicate') {
        showToast('Такой фильм уже есть в списке!', 'warning');
        return;
    }

    if (result === 'updated') {
        showToast(`Фильм "${name}" обновлён (длительность: ${duration} мин.)`, 'success');
    }

    // Явное добавление вручную отменяет прежнее удаление.
    deletedFilmKeys.delete(deletionKey({ name, year }));
    saveDeletedKeys();

    filmInput.value = '';
    yearInput.value = '';
    directorInput.value = '';
    durationInput.value = '';

    renderFilms();
    hideResult();
    saveToLocalStorage();
}

function removeFilm(id) {
    const film = films.find(item => item.id === id);

    if (film) {
        deletedFilmKeys.add(deletionKey(film));
        saveDeletedKeys();
    }

    films = films.filter(film => film.id !== id);
    renderFilms();
    hideResult();
    saveToLocalStorage();
}

function hideResult() {
    document.getElementById('result').classList.remove('show');
}

function compareBySortOptions(a, b, options) {
    return Films.compareBySortOptions(a, b, options);
}

function resetFilters() {
    for (const id of [
        'filterSearch',
        'filterYearFrom', 'filterYearTo',
        'filterDurationFrom', 'filterDurationTo',
        'filterRatingFrom', 'filterRatingTo',
        'filterDirector'
    ]) {
        document.getElementById(id).value = '';
    }

    document.getElementById('filterYearSort').value = '';
    document.getElementById('filterDurationSort').value = '';
    selectedGenres.clear();
    selectedCountries.clear();

    for (const id of ['genreMulti', 'countryMulti']) {
        const details = document.getElementById(id);
        if (details) details.open = false;
    }

    debouncedRender.cancel();
    renderFilms();
}

function readNumberInput(id) {
    const input = document.getElementById(id);
    if (!input) return null;

    return Films.parseInputNumber(input.value);
}

const debouncedRender = debounce(renderFilms, FILTER_DEBOUNCE_MS);

function scheduleRender() {
    saveFilters();
    debouncedRender();
}

function getFilteredFilms() {
    return Films.filterFilms(films, {
        query: readFilterField('filterSearch'),
        yearFrom: readNumberInput('filterYearFrom'),
        yearTo: readNumberInput('filterYearTo'),
        durationFrom: readNumberInput('filterDurationFrom'),
        durationTo: readNumberInput('filterDurationTo'),
        ratingFrom: readNumberInput('filterRatingFrom'),
        ratingTo: readNumberInput('filterRatingTo'),
        director: document.getElementById('filterDirector').value,
        genres: selectedGenres,
        countries: selectedCountries,
        yearSort: document.getElementById('filterYearSort').value,
        durationSort: document.getElementById('filterDurationSort').value
    });
}

function formatTotalWatchTime(totalMinutes) {
    return Core.formatTotalWatchTime(totalMinutes);
}

function getPlural(number, one, few, many) {
    return Core.getPlural(number, one, few, many);
}

// Собирает значения по всем фильмам: популярные сверху.
function collectValueCounts(getValues) {
    return Films.collectValueCounts(films, getValues);
}

function updateMultiSummary(node, selected, allLabel, prefix) {
    if (!node) return;
    node.textContent = Films.multiSummary(selected, allLabel, prefix);
}

function renderMultiMenu(menu, entries, selected, toggleHandler) {
    menu.innerHTML = entries.length
        ? entries.map(([value, count]) => `
            <label class="multi-option">
                <input type="checkbox" value="${escapeHtml(value)}" onchange="${toggleHandler}(this)">
                <span title="${escapeHtml(value)}">${escapeHtml(value)}</span>
                <small>${count}</small>
            </label>
        `).join('')
        : '<div class="multi-empty">Пока ничего нет</div>';

    for (const input of menu.querySelectorAll('input[type="checkbox"]')) {
        input.checked = selected.has(input.value);
    }
}

// Меню жанров: список перестраивается, только когда меняются сами
// данные, а отмеченные галочки просто синхронизируются.
function updateGenreMenu() {
    const menu = document.getElementById('genreMenu');
    const summary = document.getElementById('genreSummary');
    if (!menu || !summary) return;

    const entries = collectValueCounts(film => normalizeGenres(film.genres));
    const available = new Set(entries.map(([value]) => value));

    if (watchlistReady) {
        for (const value of [...selectedGenres]) {
            if (!available.has(value)) selectedGenres.delete(value);
        }
    }

    const signature = entries.map(([value, count]) => `${value}:${count}`).join('|');
    if (signature !== genreMenuSignature) {
        genreMenuSignature = signature;
        renderMultiMenu(menu, entries, selectedGenres, 'toggleGenre');
    }

    for (const input of menu.querySelectorAll('input[type="checkbox"]')) {
        input.checked = selectedGenres.has(input.value);
    }

    updateMultiSummary(summary, selectedGenres, 'Все жанры', 'Жанры');
}

function updateCountryMenu() {
    const menu = document.getElementById('countryMenu');
    const summary = document.getElementById('countrySummary');
    if (!menu || !summary) return;

    const entries = collectValueCounts(film => normalizeCountries(film.countries));
    const available = new Set(entries.map(([value]) => value));

    if (watchlistReady) {
        for (const value of [...selectedCountries]) {
            if (!available.has(value)) selectedCountries.delete(value);
        }
    }

    const signature = entries.map(([value, count]) => `${value}:${count}`).join('|');
    if (signature !== countryMenuSignature) {
        countryMenuSignature = signature;
        renderMultiMenu(menu, entries, selectedCountries, 'toggleCountry');
    }

    for (const input of menu.querySelectorAll('input[type="checkbox"]')) {
        input.checked = selectedCountries.has(input.value);
    }

    updateMultiSummary(summary, selectedCountries, 'Все страны', 'Страны');
}

function toggleGenre(input) {
    if (input.checked) {
        selectedGenres.add(input.value);
    } else {
        selectedGenres.delete(input.value);
    }

    updateMultiSummary(document.getElementById('genreSummary'), selectedGenres, 'Все жанры', 'Жанры');
    renderFilms();
}

function toggleCountry(input) {
    if (input.checked) {
        selectedCountries.add(input.value);
    } else {
        selectedCountries.delete(input.value);
    }

    updateMultiSummary(document.getElementById('countrySummary'), selectedCountries, 'Все страны', 'Страны');
    renderFilms();
}

function renderFilms() {
    const list = document.getElementById('filmList');
    const totalWatchTime = document.getElementById('totalWatchTime');
    updateGenreMenu();
    updateCountryMenu();
    saveFilters();
    const filteredFilms = getFilteredFilms();

    const totalMinutes = filteredFilms.reduce((total, film) => {
        return total + (Number(film.duration) || 0);
    }, 0);

    totalWatchTime.innerHTML = `
        Общее оставшееся время на просмотр:
        <strong>${formatTotalWatchTime(totalMinutes)}</strong>
    `;

    if (filteredFilms.length === 0) {
        list.innerHTML = `<li class="empty-message">Фильмы не найдены.</li>`;
        return;
    }

    list.innerHTML = `
        ${filteredFilms.map((film) => {
            const genres = normalizeGenres(film.genres);
            const countries = normalizeCountries(film.countries);
            const tags = [
                ...genres.map(genre => `<span class="genre-chip">${escapeHtml(genre)}</span>`),
                ...countries.map(country => `<span class="country-chip">${escapeHtml(country)}</span>`)
            ].join('');

            return `
            <li class="film-item">
                <span class="film-name">
                    ${escapeHtml(film.name)}
                    <span class="film-meta">
                        ${film.year ? `(${escapeHtml(film.year)})` : ''}
                        ${film.director ? ` — ${escapeHtml(film.director)}` : ''}
                        ${Number(film.kpRating) > 0 ? `<span class="kp-rating"> · КП ${Number(film.kpRating).toFixed(1)}</span>` : ''}
                        ${tags ? `<br><span class="film-genres">${tags}</span>` : ''}
                        ${film.duration ? `<br>Длительность: ${escapeHtml(film.duration)} мин.` : ''}
                    </span>
                </span>
                <button class="delete-btn" onclick="removeFilm(${film.id})">Удалить</button>
            </li>
        `;
        }).join('')}
    `;
}

function randomFilm() {
    if (films.length === 0) {
        showToast('Список фильмов пуст!', 'warning');
        return;
    }

    const pool = getFilteredFilms();
    if (pool.length === 0) {
        hideResult();
        showToast('По выбранным фильтрам ничего не найдено — измените фильтры или поиск.', 'warning');
        return;
    }

    const selectedFilm = pool[Math.floor(Math.random() * pool.length)];

    const resultDiv = document.getElementById('result');
    const genres = normalizeGenres(selectedFilm.genres);
    const countries = normalizeCountries(selectedFilm.countries);

    resultDiv.innerHTML = `🎬 <strong>${escapeHtml(selectedFilm.name)}</strong>${selectedFilm.year ? ` (${escapeHtml(selectedFilm.year)})` : ''}${selectedFilm.director ? `<br>Режиссер: ${escapeHtml(selectedFilm.director)}` : ''}${Number(selectedFilm.kpRating) > 0 ? `<br>Рейтинг КП: ${Number(selectedFilm.kpRating).toFixed(1)}` : ''}${genres.length > 0 ? `<br>Жанры: ${escapeHtml(genres.join(', '))}` : ''}${countries.length > 0 ? `<br>Страны: ${escapeHtml(countries.join(', '))}` : ''}${selectedFilm.duration ? `<br>Длительность: ${escapeHtml(selectedFilm.duration)} мин.` : ''}`;
    resultDiv.classList.add('show');
}

function openImportModal() {
    document.getElementById('importFile').click();
}

function importFilms(event) {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();

    reader.onload = function(e) {
        const content = e.target.result;

        try {
            const parsed = Films.parseImportedFilms(file.name, content);

            if (!parsed.ok) {
                showToast(parsed.error, 'error');
                return;
            }

            const importedFilms = parsed.films;
            let addedCount = 0;
            let updatedCount = 0;

            // Идём с конца: addOrUpdateFilm добавляет в начало, так что итоговый
            // порядок совпадёт с порядком фильмов в файле.
            for (let i = importedFilms.length - 1; i >= 0; i--) {
                const result = addOrUpdateFilm(importedFilms[i], { manual: importedFilms[i].manual === true });

                if (result === 'added') addedCount++;
                if (result === 'updated') updatedCount++;

                // Явный импорт отменяет прежнее удаление этих фильмов.
                if (importedFilms[i].name) {
                    deletedFilmKeys.delete(deletionKey(importedFilms[i]));
                }
            }

            saveDeletedKeys();

            const messages = [];
            if (addedCount > 0) messages.push(`Добавлено: ${addedCount}`);
            if (updatedCount > 0) messages.push(`Обновлено: ${updatedCount}`);

            showToast(
                messages.length > 0 ? `Импорт завершён. ${messages.join(', ')}.` : 'Новых фильмов не найдено.',
                messages.length > 0 ? 'success' : 'info'
            );

            renderFilms();
            hideResult();
            saveToLocalStorage();
        } catch (error) {
            showToast('Ошибка импорта: ' + error.message, 'error');
        }
    };

    reader.readAsText(file);
    event.target.value = '';
}

function exportFilms() {
    if (films.length === 0) {
        showToast('Список фильмов пуст.', 'warning');
        return;
    }

    const exportData = Films.buildExportData(films);
    const content = JSON.stringify(exportData, null, 2);
    const blob = new Blob([content], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = 'films-list.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function formatSyncDate(iso) {
    return Core.formatDate(iso);
}

function updateSyncStatus(message, isError = false) {
    const status = document.getElementById('syncStatus');
    if (!status) return;

    status.textContent = message;
    status.classList.toggle('error', isError);
}

function describeSync(result) {
    if (!result || !result.found) {
        if (result && result.reason === 'empty') {
            return 'Список «Буду смотреть» пуст — данные не применены.';
        }
        if (films.length > 0) {
            if (result && result.reason === 'server-offline') {
                return `Показаны сохранённые фильмы из браузера (${films.length}). Локальный сервер не запущен — запустите server.cmd и нажмите «Обновить».`;
            }
            return `Показаны сохранённые фильмы из браузера (${films.length}). Свежие данные не загружены — импортируйте снимок Кинопоиска (.json) или запустите синхронизацию на компьютере.`;
        }
        return 'Данных «Буду смотреть» пока нет. Импортируйте снимок Кинопоиска (.json) или запустите синхронизацию на компьютере.';
    }

    const { data, stats, source } = result;
    const date = formatSyncDate((data && data.updatedAt) || result.savedAt) || 'дата неизвестна';
    const prefix = source === 'snapshot' ? 'Снимок Кинопоиска' : 'Автообновление';
    const parts = [`${prefix}: ${date}`];

    if (stats) {
        if (stats.added) parts.push(`добавлено ${stats.added}`);
        if (stats.updated) parts.push(`обновлено ${stats.updated}`);
        if (stats.removed) parts.push(`убрано ${stats.removed} (нет в «Буду смотреть»)`);
        if (stats.skippedDeleted) parts.push(`пропущено удалённых ${stats.skippedDeleted}`);
    }

    return parts.join(', ') + '.';
}

// Ключ для сверки с «Буду смотреть»: kpId, иначе название + год.
function syncKey(item) {
    return Films.syncKey(item);
}

function mergeWatchlist(list, meta = {}) {
    return Films.mergeWatchlist(filmStore, list, meta, { deletedKeys: deletedFilmKeys });
}

// Применяет список из «Буду смотреть» (файл или снимок) к локальному списку:
// новые фильмы добавляются, исчезнувшие убираются только при полной синхронизации,
// ручные и удалённые пользователем фильмы сохраняются.
function applyWatchlist(data, source = 'legacy', savedAt = '', missingReason = 'missing') {
    if (!data || !Array.isArray(data.films)) {
        return { found: false, reason: missingReason, data, source, savedAt };
    }

    watchlistReady = true;

    if (data.films.length === 0) {
        return { found: false, reason: 'empty', data, source, savedAt };
    }

    const stats = mergeWatchlist(data.films, data);
    renderFilms();
    saveToLocalStorage();

    return { found: true, data, stats, source, savedAt: savedAt || data.updatedAt || '' };
}

async function loadWatchlist() {
    if (!window.KinoDataSource) return { found: false, reason: 'missing', source: 'none' };

    try {
        const loaded = await window.KinoDataSource.loadWatchlist();
        return applyWatchlist(loaded.payload, loaded.source, loaded.savedAt, loaded.reason);
    } catch (error) {
        showToast('Не удалось прочитать данные: ' + error.message, 'error');
        return { found: false, reason: 'error', source: 'none' };
    }
}

async function refreshWatchlist() {
    updateSyncStatus('Читаю данные…');

    const result = await loadWatchlist();
    updateSyncStatus(describeSync(result), !result.found && result.reason !== 'empty' && films.length === 0);
}

// Снимок, импортированный из файла, применяется сразу, без перезагрузки.
if (window.KinoSnapshotUI) {
    window.KinoSnapshotUI.setApplyHandler(snapshot => {
        if (!snapshot || !snapshot.watchlist) {
            showToast('В снимке нет списка «Буду смотреть» — фильмы не изменились.', 'info');
            return;
        }

        const result = applyWatchlist(snapshot.watchlist, 'snapshot', snapshot.exportedAt || '');
        updateSyncStatus(describeSync(result), !result.found && result.reason !== 'empty' && films.length === 0);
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
    if (button) button.disabled = true;

    updateSyncStatus('Синхронизация с Кинопоиском запущена…');

    try {
        try {
            await window.KinoServer.startSync('all');
        } catch (error) {
            // 409 — синхронизация уже идёт (например, из соседней вкладки).
            if (error.status !== 409) throw error;
        }

        const sync = await window.KinoServer.waitForSync({
            onUpdate: state => {
                if (state.sync && state.sync.running) {
                    updateSyncStatus('Синхронизация идёт… Это может занять несколько минут.');
                }
            }
        });

        if (sync.exitCode === 0) {
            await refreshWatchlist();
        } else {
            updateSyncStatus(`Синхронизация завершилась с ошибкой (код ${sync.exitCode}). Подробности: sync\\last-run.log.`, true);
        }
    } catch (error) {
        updateSyncStatus('Сервер недоступен: ' + error.message, true);
    } finally {
        if (button) button.disabled = false;
    }
}

let storageWarningShown = false;

function saveToLocalStorage() {
    try {
        // Полный список «Буду смотреть» приходит из снимка/файлов, в localStorage
        // держим только ручные фильмы (и удалённые ключи), иначе квота переполняется.
        localStorage.setItem('manualFilms', JSON.stringify(Films.collectManualFilms(films)));
        localStorage.setItem('filmIdCounter', filmIdCounter.toString());
        saveDeletedKeys();
        localStorage.removeItem('films');
        return true;
    } catch {
        if (!storageWarningShown) {
            storageWarningShown = true;
            showToast('Не удалось сохранить список в localStorage — ручные изменения могут пропасть после перезагрузки.', 'warning');
        }
        return false;
    }
}

function loadFromLocalStorage() {
    try {
        const savedCounter = parseInt(localStorage.getItem('filmIdCounter'), 10);
        if (Number.isFinite(savedCounter)) {
            filmIdCounter = savedCounter;
        }

        const restored = Films.restoreStoredManualFilms(
            localStorage.getItem('manualFilms'),
            localStorage.getItem('films'),
            filmIdCounter
        );
        films = restored.films;
        filmIdCounter = restored.nextId;

        if (restored.migrated) {
            saveToLocalStorage();
        }
    } catch {
        films = [];
    }

    restoreFilters();
    filtersReady = true;
    renderFilms();
}

document.getElementById('filmInput').addEventListener('keypress', function(e) {
    if (e.key === 'Enter') addFilm();
});

document.getElementById('yearInput').addEventListener('keypress', function(e) {
    if (e.key === 'Enter') addFilm();
});

document.getElementById('directorInput').addEventListener('keypress', function(e) {
    if (e.key === 'Enter') addFilm();
});

document.getElementById('durationInput').addEventListener('keypress', function(e) {
    if (e.key === 'Enter') addFilm();
});

// Закрываем выпадающие списки жанров/стран при клике мимо.
document.addEventListener('click', function(e) {
    for (const details of document.querySelectorAll('.multi-select[open]')) {
        if (!details.contains(e.target)) details.open = false;
    }
});

loadFromLocalStorage();
refreshWatchlist();
setupServerTools();

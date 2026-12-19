// Вкладка сбора: запускает движок collector-core, показывает прогресс и лог,
// сохраняет готовый снимок в хранилище расширения и даёт его скачать.
(function () {
    'use strict';

    const MODE_LABELS = {
        all: 'всё — «Буду смотреть» и оценки',
        watchlist: 'только «Буду смотреть»',
        ratings: 'только оценки'
    };
    const STAGE_TITLES = {
        prepare: 'Проверка входа',
        watchlist: 'Список «Буду смотреть»',
        ratings: 'Личные оценки',
        'enrich-watchlist': 'Режиссёры и жанры «Буду смотреть»',
        'enrich-ratings': 'Жанры и режиссёры оценок',
        done: 'Готово'
    };
    const ERROR_TITLES = {
        AUTH: 'Нужно войти в аккаунт Кинопоиска',
        CAPTCHA: 'Кинопоиск просит подтвердить, что вы не робот',
        NETWORK: 'Не удалось связаться с Кинопоиском',
        NO_DATA: 'Не удалось собрать данные для снимка',
        UNEXPECTED: 'Непредвиденная ошибка',
        STORAGE: 'Не удалось сохранить снимок'
    };
    const MAX_LOG_ITEMS = 150;
    const HEARTBEAT_MS = 5000;

    const params = new URLSearchParams(window.location.search);
    const requestedMode = params.get('mode');
    const mode = requestedMode === 'watchlist' || requestedMode === 'ratings' ? requestedMode : 'all';

    const storage = KinoStorage.createStorage({ area: chrome.storage.local });
    const snapshotLogic = KinoLogic.snapshot;
    const elements = {};

    let running = false;
    let controller = null;
    let heartbeatTimer = null;
    let lastProgress = null;
    let persistedStage = '';
    let currentResult = null;
    let startedAt = '';
    let runId = '';
    let jobQueue = Promise.resolve();
    let selfTab = { tabId: null, windowId: null };
    let lastLogMessage = '';
    let lastLogStage = '';

    function byId(id) {
        return document.getElementById(id);
    }

    function plural(count, forms) {
        const n = Math.abs(Number(count) || 0);
        const tail100 = n % 100;
        const tail10 = n % 10;
        if (tail100 > 10 && tail100 < 20) return forms[2];
        if (tail10 > 1 && tail10 < 5) return forms[1];
        if (tail10 === 1) return forms[0];
        return forms[2];
    }

    function errorMessage(error) {
        return error && error.message ? String(error.message).split('\n')[0] : String(error || 'неизвестная ошибка');
    }

    async function getSelfTab() {
        try {
            if (chrome.tabs && typeof chrome.tabs.getCurrent === 'function') {
                const tab = await chrome.tabs.getCurrent();
                if (tab) return { tabId: tab.id, windowId: tab.windowId };
            }
        } catch {
            // без id вкладки состояние всё равно обновится по таймеру
        }
        return { tabId: null, windowId: null };
    }

    // Пишем состояние задания строго последовательно: иначе запоздавший
    // heartbeat мог бы перезаписать уже сохранённый итог запуска.
    function writeJob(state) {
        const task = jobQueue
            .then(() => storage.setJobState(state))
            .catch(() => {
                // состояние задания не критично для самого сбора
            });
        jobQueue = task;
        return task;
    }

    function jobSnapshot(fields) {
        return Object.assign({
            running,
            mode,
            runId,
            tabId: selfTab.tabId,
            windowId: selfTab.windowId,
            startedAt,
            heartbeatAt: new Date().toISOString(),
            stage: lastProgress ? lastProgress.stage : 'prepare',
            message: lastProgress ? lastProgress.message : 'Запуск…'
        }, fields || {});
    }

    async function tabExists(tabId) {
        if (!Number.isInteger(tabId)) return false;
        if (!chrome.tabs || typeof chrome.tabs.get !== 'function') return false;
        try {
            await chrome.tabs.get(tabId);
            return true;
        } catch {
            return false;
        }
    }

    async function readExistingJob() {
        try {
            return await storage.getJobState();
        } catch {
            return null;
        }
    }

    function startHeartbeat() {
        stopHeartbeat();
        heartbeatTimer = setInterval(() => {
            if (!running) return;
            writeJob(jobSnapshot());
        }, HEARTBEAT_MS);
    }

    function stopHeartbeat() {
        if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
    }

    function log(message) {
        const text = String(message || '').trim();
        if (!text) return;

        const item = document.createElement('li');
        let time = '';
        try {
            time = new Date().toLocaleTimeString('ru-RU', { hour12: false });
        } catch {
            time = new Date().toISOString().slice(11, 19);
        }
        item.textContent = `${time} — ${text}`;
        elements.log.appendChild(item);

        while (elements.log.children.length > MAX_LOG_ITEMS) {
            elements.log.removeChild(elements.log.firstChild);
        }
        elements.log.scrollTop = elements.log.scrollHeight;
    }

    function setChip(element, text, state) {
        element.textContent = text;
        element.classList.toggle('warn', state === 'warn');
        element.classList.toggle('ok', state === 'ok');
    }

    function setProgress(options) {
        const {
            percent = null,
            title = '',
            message = '',
            counter = '',
            indeterminate = false,
            stopped = false
        } = options || {};

        if (title) elements.stageTitle.textContent = title;
        if (message) elements.stageMessage.textContent = message;
        elements.progressCounter.textContent = counter;

        elements.progressBar.classList.toggle('indeterminate', Boolean(indeterminate));
        elements.progressBar.classList.toggle('stopped', Boolean(stopped));

        if (percent === null || percent === undefined) {
            elements.progressFill.style.width = '0%';
            elements.progressBar.setAttribute('aria-valuenow', '0');
        } else {
            const clamped = Math.max(0, Math.min(100, Math.round(percent)));
            elements.progressFill.style.width = `${clamped}%`;
            elements.progressBar.setAttribute('aria-valuenow', String(clamped));
        }
    }

    function resetProgressUi() {
        elements.stageTitle.textContent = STAGE_TITLES.prepare;
        elements.stageMessage.textContent = 'Открываю Кинопоиск и проверяю вход…';
        elements.progressCounter.textContent = '';
        setChip(elements.chipWatchlist, 'Буду смотреть: —', '');
        setChip(elements.chipRatings, 'Оценки: —', '');
        setChip(elements.chipDetails, 'Детали: —', '');
        setProgress({ title: STAGE_TITLES.prepare, message: 'Открываю Кинопоиск и проверяю вход…', indeterminate: true });
    }

    function handleProgress(update) {
        const p = update || {};
        lastProgress = p;

        if (p.stage !== persistedStage) {
            persistedStage = p.stage;
            writeJob(jobSnapshot({ stage: p.stage, message: p.message || '' }));
        }

        const title = STAGE_TITLES[p.stage] || 'Сбор';
        const extra = p.extra || {};
        let percent = null;
        let counter = '';
        let indeterminate = false;

        if (p.stage === 'done') {
            percent = 100;
        } else if (p.stage === 'watchlist' || p.stage === 'ratings') {
            if (p.total && p.current) {
                percent = (p.current / p.total) * 100;
                counter = `Страница ${p.current} из ${p.total}`;
            } else if (p.current) {
                counter = `Страница ${p.current}`;
                if (extra.knownTotal && typeof extra.collected === 'number') {
                    percent = (extra.collected / extra.knownTotal) * 100;
                } else {
                    indeterminate = true;
                }
            }
            if (p.stage === 'watchlist') {
                const collected = typeof extra.collected === 'number' ? extra.collected : 0;
                setChip(
                    elements.chipWatchlist,
                    `Буду смотреть: ${collected}${extra.knownTotal ? ` из ${extra.knownTotal}` : ''}`,
                    ''
                );
            } else {
                const collected = typeof extra.collected === 'number' ? extra.collected : 0;
                setChip(
                    elements.chipRatings,
                    `Оценки: ${collected}${extra.knownTotal ? ` из ${extra.knownTotal}` : ''}`,
                    ''
                );
            }
        } else if (p.stage === 'enrich-watchlist' || p.stage === 'enrich-ratings') {
            if (p.total > 0) {
                percent = (p.current / p.total) * 100;
                counter = `${p.current} из ${p.total}`;
                setChip(elements.chipDetails, `Детали: ${p.current} из ${p.total}`, '');
            } else {
                percent = 100;
                counter = 'из кэша';
                setChip(elements.chipDetails, 'Детали: из кэша', 'ok');
            }
        } else if (p.stage === 'prepare') {
            indeterminate = true;
        }

        setProgress({
            percent,
            title,
            message: p.message || '',
            counter,
            indeterminate
        });

        const stageChanged = p.stage !== lastLogStage;
        const messageChanged = p.message !== lastLogMessage;
        const isEnrich = p.stage === 'enrich-watchlist' || p.stage === 'enrich-ratings';
        const shouldLogEnrich = isEnrich && (
            stageChanged ||
            p.current === 0 ||
            p.current === p.total ||
            p.current <= 3 ||
            p.current % 25 === 0
        );

        if (messageChanged && p.message && (!isEnrich || shouldLogEnrich)) {
            log(p.message);
            lastLogMessage = p.message;
            lastLogStage = p.stage;
        }
    }

    function addResultItem(label, value, warn = false) {
        const item = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = label;
        const val = document.createElement('span');
        val.className = warn ? 'stat-value stat-warn' : 'stat-value';
        val.textContent = value;
        item.append(name, val);
        elements.resultStats.appendChild(item);
    }

    function addWarning(text) {
        const item = document.createElement('li');
        item.textContent = text;
        elements.resultWarnings.appendChild(item);
    }

    function showResultCard(kind, title, message, warnings) {
        elements.resultCard.hidden = false;
        elements.resultCard.classList.remove('ok', 'error', 'cancelled');
        elements.resultCard.classList.add(kind);
        elements.resultTitle.textContent = title;
        elements.resultMessage.textContent = message;
        elements.resultStats.textContent = '';
        elements.resultWarnings.textContent = '';
        elements.resultWarnings.hidden = true;

        for (const warning of warnings || []) {
            addWarning(warning);
        }
        elements.resultWarnings.hidden = elements.resultWarnings.children.length === 0;
    }

    function detailsSummary(enrich) {
        const w = (enrich && enrich.watchlist) || {};
        const r = (enrich && enrich.ratings) || {};
        const succeeded = (w.succeeded || 0) + (r.succeeded || 0);
        const failed = (w.failed || 0) + (r.failed || 0);
        const skipped = (w.skipped || 0) + (r.skipped || 0);
        const cached = (w.cached || 0) + (r.cached || 0);

        return { succeeded, failed, skipped, cached };
    }

    function renderSuccess(result) {
        const stats = result.stats || {};

        showResultCard(
            'ok',
            'Снимок готов',
            'Снимок сохранён в браузере расширения. Скачайте файл и импортируйте его на сайте «Киношный» кнопкой «📱 Импорт снимка».',
            result.warnings
        );

        if (stats.hasWatchlist) {
            const total = stats.watchlistTotal ? ` из ${stats.watchlistTotal}` : '';
            const completeText = result.watchlist && result.watchlist.complete === false
                ? 'список неполный — отсутствующие фильмы на сайте не удалятся'
                : 'список полный';
            addResultItem(
                '«Буду смотреть»',
                `${stats.films} ${plural(stats.films, ['фильм', 'фильма', 'фильмов'])}${total} · ${completeText}`,
                completeText !== 'список полный'
            );
        } else if (stats.watchlistEmpty) {
            addResultItem('«Буду смотреть»', 'список пуст — раздел не включён');
        } else if (mode === 'ratings') {
            addResultItem('«Буду смотреть»', 'не запрашивался');
        } else {
            addResultItem('«Буду смотреть»', 'не включён в снимок', true);
        }

        if (stats.hasRatings) {
            addResultItem(
                'Оценки',
                `${stats.ratings} ${plural(stats.ratings, ['оценка', 'оценки', 'оценок'])} · список полный`
            );
        } else if (stats.ratingsSkipped) {
            const total = result.ratings && result.ratings.total ? ` из ${result.ratings.total}` : '';
            addResultItem(
                'Оценки',
                `собрано ${result.ratings ? result.ratings.collected : 0}${total} — не включены, чтобы не потерять прежние`,
                true
            );
        } else if (mode === 'watchlist') {
            addResultItem('Оценки', 'не запрашивались');
        } else if (stats.ratingsEmpty) {
            addResultItem('Оценки', 'оценок нет — раздел не включён');
        } else {
            addResultItem('Оценки', 'не включены в снимок', true);
        }

        if (result.enrich && result.enrich.enabled !== false) {
            const details = detailsSummary(result.enrich);
            if (details.succeeded || details.failed || details.skipped) {
                const parts = [`дочитано ${details.succeeded}`];
                if (details.failed) parts.push(`ошибок ${details.failed}`);
                if (details.skipped) parts.push(`пропущено ${details.skipped}`);
                addResultItem('Режиссёры и жанры', parts.join(', '), Boolean(details.failed || details.skipped));
            }
        }

        elements.btnDownload.hidden = false;
        elements.btnRetry.hidden = false;
        elements.btnCancel.hidden = true;
        elements.controlsHint.textContent = 'После скачивания импортируйте kinoshny-snapshot.json на сайте «Киношный» кнопкой «📱 Импорт снимка».';

        const details = result.enrich && result.enrich.enabled !== false ? detailsSummary(result.enrich) : null;
        const detailsOk = !details || (!details.failed && !details.skipped);

        if (stats.hasWatchlist) {
            setChip(
                elements.chipWatchlist,
                `Буду смотреть: ${stats.films}${stats.watchlistTotal ? ` из ${stats.watchlistTotal}` : ''}`,
                result.watchlist && result.watchlist.complete === false ? 'warn' : 'ok'
            );
        } else if (stats.watchlistEmpty) {
            setChip(elements.chipWatchlist, 'Буду смотреть: пуст', '');
        } else if (mode === 'ratings') {
            setChip(elements.chipWatchlist, 'Буду смотреть: не запрашивался', '');
        } else {
            setChip(elements.chipWatchlist, 'Буду смотреть: не включён', 'warn');
        }

        if (stats.hasRatings) {
            setChip(elements.chipRatings, `Оценки: ${stats.ratings}`, 'ok');
        } else if (stats.ratingsSkipped) {
            setChip(elements.chipRatings, 'Оценки: не включены', 'warn');
        } else if (mode === 'watchlist') {
            setChip(elements.chipRatings, 'Оценки: не запрашивались', '');
        } else if (stats.ratingsEmpty) {
            setChip(elements.chipRatings, 'Оценки: пусто', '');
        } else {
            setChip(elements.chipRatings, 'Оценки: не включены', 'warn');
        }

        if (details && (details.succeeded || details.failed || details.skipped)) {
            setChip(elements.chipDetails, detailsOk ? 'Детали: готово' : 'Детали: частично', detailsOk ? 'ok' : 'warn');
        } else {
            setChip(elements.chipDetails, 'Детали: не требовались', 'ok');
        }

        setProgress({ percent: 100, title: STAGE_TITLES.done, message: 'Снимок готов и сохранён в браузере.', counter: '' });

        log(
            `Готово: «Буду смотреть» — ${stats.films}, оценки — ${stats.ratings}. Снимок готов.`
        );
    }

    function appendStorageWarning() {
        addWarning('Не удалось сохранить снимок в браузере расширения, но файл можно скачать кнопкой ниже.');
        elements.resultWarnings.hidden = false;
    }

    function renderFailure(result) {
        const code = result && result.code ? result.code : 'UNEXPECTED';
        const title = ERROR_TITLES[code] || 'Сбор не удался';
        const message = (result && result.message) || 'Не удалось собрать данные. Попробуйте ещё раз.';

        showResultCard('error', title, message, result && result.warnings);
        elements.resultStats.textContent = '';
        elements.btnDownload.hidden = true;
        elements.btnRetry.hidden = false;
        elements.btnCancel.hidden = true;
        elements.controlsHint.textContent = 'Проверьте вход на Кинопоиске и повторите сбор.';

        setProgress({
            title,
            message: 'Сбор остановлен.',
            counter: '',
            stopped: true
        });

        log(`Ошибка: ${message}`);
        if (result && result.detail) log(`Подробности: ${result.detail}`);
    }

    function renderCancelled() {
        showResultCard(
            'cancelled',
            'Сбор отменён',
            'Сбор остановлен. Прежний снимок не изменён.',
            []
        );
        elements.btnDownload.hidden = true;
        elements.btnRetry.hidden = false;
        elements.btnCancel.hidden = true;
        elements.controlsHint.textContent = 'Можно запустить сбор заново кнопкой «Собрать заново».';

        setProgress({
            title: 'Сбор отменён',
            message: 'Сбор остановлен. Прежний снимок не изменён.',
            counter: '',
            stopped: true
        });

        log('Сбор отменён пользователем.');
    }

    async function startCollection() {
        if (running) return;

        running = true;
        controller = new AbortController();
        startedAt = new Date().toISOString();
        currentResult = null;
        lastProgress = null;
        persistedStage = '';
        lastLogMessage = '';
        lastLogStage = '';

        elements.log.textContent = '';
        elements.resultCard.hidden = true;
        elements.resultCard.classList.remove('ok', 'error', 'cancelled');
        elements.resultStats.textContent = '';
        elements.resultWarnings.textContent = '';
        elements.resultWarnings.hidden = true;
        elements.btnDownload.hidden = true;
        elements.btnRetry.hidden = true;
        elements.btnCancel.hidden = false;
        elements.btnCancel.disabled = false;
        elements.controlsHint.textContent = 'Не закрывайте вкладку до завершения сбора — иначе сбор прервётся.';

        resetProgressUi();
        log(`Сбор запущен. Режим: ${MODE_LABELS[mode]}.`);

        selfTab = await getSelfTab();
        const requestedRunId = String(params.get('run') || '');
        let conflict = false;

        await KinoStorage.withJobLock(async () => {
            const existing = await readExistingJob();
            runId = requestedRunId || (
                existing && existing.running === true && existing.runId && existing.tabId === selfTab.tabId
                    ? existing.runId
                    : KinoStorage.createRunId()
            );

            if (existing && existing.running === true) {
                const otherTabId = Number.isInteger(existing.tabId) ? existing.tabId : null;
                const beat = Date.parse(existing.heartbeatAt || existing.startedAt || '');
                const otherActive = otherTabId !== null
                    ? otherTabId !== selfTab.tabId && await tabExists(otherTabId)
                    : !Number.isFinite(beat) || Date.now() - beat < 30000;
                const sameRun = existing.runId === runId
                    && (existing.tabId === null || existing.tabId === selfTab.tabId);

                if (!sameRun && otherActive) {
                    conflict = true;
                    return;
                }
            }

            await writeJob({
                running: true,
                mode,
                runId,
                tabId: selfTab.tabId,
                windowId: selfTab.windowId,
                startedAt,
                heartbeatAt: new Date().toISOString(),
                stage: 'prepare',
                message: 'Запуск…'
            });
        });

        if (conflict) {
            stopHeartbeat();
            running = false;
            controller = null;
            showResultCard(
                'error',
                'Сбор уже идёт',
                'Сбор уже запущен в другой вкладке. Дождитесь его завершения или закройте ту вкладку.',
                []
            );
            elements.btnDownload.hidden = true;
            elements.btnRetry.hidden = false;
            elements.btnCancel.hidden = true;
            elements.controlsHint.textContent = 'Можно вернуться к уже открытой вкладке сбора.';
            setProgress({
                title: 'Сбор уже идёт',
                message: 'Другой сбор ещё не завершён.',
                counter: '',
                stopped: true
            });
            log('Сбор уже запущен в другой вкладке.');
            return;
        }

        startHeartbeat();

        let result;
        try {
            const deps = KinoBrowserDeps.createDeps({
                fetchHtml: (url, options) => KinoNet.fetchHtml(url, Object.assign({}, options, {
                    fetchImpl: window.fetch.bind(window)
                })),
                parseHtml: html => new DOMParser().parseFromString(html, 'text/html'),
                extract: KinoExtract,
                snapshot: snapshotLogic,
                storage,
                onProgress: handleProgress
            });

            result = await KinoCollectorCore.runCollection({
                mode,
                signal: controller.signal,
                pageLimit: 200,
                ratingsPageLimit: 200,
                maxPages: 60,
                ratingsMaxPages: 60,
                maxItems: 6000,
                pageDelayMs: 700,
                detailDelayMs: 200
            }, deps);
        } catch (error) {
            result = {
                ok: false,
                code: 'UNEXPECTED',
                message: `Непредвиденная ошибка: ${errorMessage(error)}`,
                warnings: []
            };
        }

        stopHeartbeat();
        running = false;
        controller = null;

        const finishedAt = new Date().toISOString();

        await KinoStorage.withJobLock(async () => {
        if (result && result.ok) {
            currentResult = result;
            renderSuccess(result);

            let snapshotSaved = false;
            try {
                await storage.saveLastSnapshot({
                    savedAt: finishedAt,
                    json: result.json,
                    stats: result.stats,
                    mode,
                    warnings: result.warnings
                });
                snapshotSaved = true;
                await storage.saveLastRun({
                    status: 'ok',
                    runId,
                    finishedAt,
                    startedAt,
                    mode,
                    message: 'Снимок готов',
                    stats: result.stats,
                    warnings: result.warnings
                });
            } catch (error) {
                appendStorageWarning();
                log(`Не удалось сохранить снимок в браузере: ${errorMessage(error)}`);
            }
            await writeJob(jobSnapshot({
                running: false,
                finishedAt,
                heartbeatAt: finishedAt,
                stage: snapshotSaved ? 'done' : 'error',
                message: snapshotSaved ? 'Снимок готов' : 'Не удалось сохранить снимок в браузере',
                status: snapshotSaved ? 'ok' : 'error'
            }));
            return;
        }

        if (result && result.cancelled) {
            renderCancelled();
            try {
                await storage.saveLastRun({
                    status: 'cancelled',
                    runId,
                    finishedAt,
                    startedAt,
                    mode,
                    code: 'CANCELLED',
                    message: 'Сбор отменён. Прежний снимок не изменён.',
                    warnings: (result && result.warnings) || []
                });
            } catch {
                // отчёт о последнем запуске не критичен
            }
            await writeJob(jobSnapshot({
                running: false,
                finishedAt,
                heartbeatAt: finishedAt,
                stage: 'cancelled',
                message: 'Сбор отменён',
                status: 'cancelled'
            }));
            return;
        }

        renderFailure(result);
        try {
            await storage.saveLastRun({
                status: 'error',
                runId,
                finishedAt,
                startedAt,
                mode,
                code: (result && result.code) || 'UNEXPECTED',
                message: (result && result.message) || 'Сбор не удался.',
                warnings: (result && result.warnings) || []
            });
        } catch {
            // отчёт о последнем запуске не критичен
        }
        await writeJob(jobSnapshot({
            running: false,
            finishedAt,
            heartbeatAt: finishedAt,
            stage: 'error',
            message: (result && result.message) || 'Сбор не удался.',
            status: 'error'
        }));
        });
    }

    function bind() {
        elements.btnCancel.addEventListener('click', () => {
            if (!running || !controller) return;
            elements.btnCancel.disabled = true;
            elements.stageMessage.textContent = 'Останавливаю сбор…';
            log('Отмена сбора…');
            controller.abort();
        });

        elements.btnRetry.addEventListener('click', () => {
            if (running) return;
            startCollection();
        });

        elements.btnDownload.addEventListener('click', () => {
            if (!currentResult || !currentResult.json) {
                log('Снимок ещё не готов.');
                return;
            }
            try {
                KinoDownload.downloadText(snapshotLogic.EXPORT_FILENAME, currentResult.json);
                log(`Файл ${snapshotLogic.EXPORT_FILENAME} отправлен на скачивание.`);
            } catch (error) {
                log(`Не удалось скачать файл: ${errorMessage(error)}`);
            }
        });
    }

    function init() {
        elements.modeLabel = byId('mode-label');
        elements.stageTitle = byId('stage-title');
        elements.stageMessage = byId('stage-message');
        elements.progressBar = byId('progress-bar');
        elements.progressFill = byId('progress-fill');
        elements.progressCounter = byId('progress-counter');
        elements.chipWatchlist = byId('chip-watchlist');
        elements.chipRatings = byId('chip-ratings');
        elements.chipDetails = byId('chip-details');
        elements.resultCard = byId('result-card');
        elements.resultTitle = byId('result-title');
        elements.resultMessage = byId('result-message');
        elements.resultStats = byId('result-stats');
        elements.resultWarnings = byId('result-warnings');
        elements.btnDownload = byId('btn-download');
        elements.btnRetry = byId('btn-retry');
        elements.btnCancel = byId('btn-cancel');
        elements.controlsHint = byId('controls-hint');
        elements.log = byId('log');

        elements.modeLabel.textContent = `Режим: ${MODE_LABELS[mode]}`;
        bind();
        startCollection();
    }

    init();
})();

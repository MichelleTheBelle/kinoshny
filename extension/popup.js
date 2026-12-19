// Popup расширения: показывает последний снимок/запуск, запускает сбор
// в отдельной вкладке collector.html и даёт скачать последний снимок.
(function () {
    'use strict';

    const storage = KinoStorage.createStorage({ area: chrome.storage.local });
    const MODE_LABELS = {
        all: 'всё',
        watchlist: '«Буду смотреть»',
        ratings: 'оценки'
    };
    const JOB_FRESH_MS = 30000;

    const elements = {};
    let lastSnapshot = null;
    let launching = false;

    function byId(id) {
        return document.getElementById(id);
    }

    function formatDate(iso) {
        const time = Date.parse(iso || '');
        if (!Number.isFinite(time)) return '';
        try {
            return new Date(time).toLocaleString('ru-RU', {
                day: '2-digit',
                month: '2-digit',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });
        } catch {
            return new Date(time).toISOString();
        }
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

    function setStatus(message) {
        elements.statusLine.textContent = message || '';
    }

    function addStat(label, value, warn = false) {
        const item = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = label;
        const val = document.createElement('span');
        val.className = warn ? 'stat-value stat-warn' : 'stat-value';
        val.textContent = value;
        item.append(name, val);
        elements.snapshotStats.appendChild(item);
    }

    function renderSnapshot(record) {
        elements.snapshotEmpty.hidden = Boolean(record);
        elements.snapshotInfo.hidden = !record;
        elements.btnDownload.hidden = !record;

        if (!record) return;

        const stats = record.stats || {};
        const date = formatDate(record.savedAt);
        elements.snapshotDate.textContent = date ? `Сохранён ${date}` : 'Сохранён';

        elements.snapshotStats.textContent = '';

        if (stats.hasWatchlist) {
            addStat(
                'Буду смотреть',
                `${stats.films} ${plural(stats.films, ['фильм', 'фильма', 'фильмов'])}`
            );
        }
        if (stats.hasRatings) {
            addStat(
                'Оценки',
                `${stats.ratings} ${plural(stats.ratings, ['оценка', 'оценки', 'оценок'])}`
            );
        }

        const flags = [];
        if (stats.hasWatchlist && stats.complete === false) {
            flags.push('Список «Буду смотреть» собран не полностью: отсутствующие фильмы на сайте не удалятся.');
        }
        if (!stats.hasWatchlist && stats.hasRatings) {
            flags.push('В снимке только оценки.');
        }
        if (stats.hasWatchlist && !stats.hasRatings) {
            flags.push('В снимке только список «Буду смотреть».');
        }
        if (stats.ratingsSkipped) {
            flags.push('Оценки собраны не полностью и не вошли в снимок.');
        }

        elements.snapshotFlags.textContent = flags.join(' ');
        elements.snapshotFlags.hidden = flags.length === 0;
    }

    function renderRun(run) {
        if (!run || run.status === 'ok') {
            elements.runCard.hidden = true;
            return;
        }

        let message = run.message || '';
        if (!message) {
            message = run.status === 'cancelled'
                ? 'Сбор отменён. Прежний снимок не изменён.'
                : 'Сбор не удался. Попробуйте ещё раз.';
        }

        elements.runMessage.textContent = message;
        elements.runCard.hidden = false;
    }

    function sameJobRun(a, b) {
        if (!a || !b) return false;
        if (a.runId || b.runId) return a.runId === b.runId;
        return a.startedAt === b.startedAt;
    }

    // Активность задания определяем по реально существующей вкладке сбора:
    // в фоновой вкладке таймеры могут троттлиться и heartbeat устаревает,
    // а закрытая вкладка, наоборот, должна сразу освободить запуск.
    async function isJobActive(job) {
        if (!job || job.running !== true) return false;

        if (Number.isInteger(job.tabId) && chrome.tabs && typeof chrome.tabs.get === 'function') {
            try {
                await chrome.tabs.get(job.tabId);
                return true;
            } catch {
                return false;
            }
        }

        // Пока popup не успел записать tabId (короткое окно запуска),
        // либо проверить вкладку нельзя — опираемся на свежесть heartbeat.
        const beat = Date.parse(job.heartbeatAt || job.startedAt || '');
        if (!Number.isFinite(beat)) return false;
        return Date.now() - beat < JOB_FRESH_MS;
    }

    async function finalizeStaleJobUnlocked(job) {
        const finishedAt = new Date().toISOString();
        const current = await storage.getJobState();

        if (!current || current.running !== true || !sameJobRun(current, job)) {
            return current;
        }

        const lastRun = await storage.getLastRun();
        const sameFinishedRun = lastRun
            && lastRun.runId
            && current.runId
            && lastRun.runId === current.runId
            && lastRun.status;

        if (sameFinishedRun) {
            // Сборщик уже записал итог запуска, но не успел закрыть jobState.
            await storage.setJobState(Object.assign({}, current, {
                running: false,
                tabId: null,
                windowId: null,
                heartbeatAt: lastRun.finishedAt || finishedAt,
                finishedAt: lastRun.finishedAt || finishedAt,
                stage: lastRun.status === 'ok' ? 'done' : lastRun.status,
                message: lastRun.message || current.message,
                status: lastRun.status
            }));
            return storage.getJobState();
        }

        await storage.setJobState(Object.assign({}, current, {
            running: false,
            tabId: null,
            windowId: null,
            heartbeatAt: finishedAt,
            finishedAt,
            status: 'cancelled'
        }));

        try {
            await storage.saveLastRun({
                status: 'cancelled',
                runId: current.runId || '',
                finishedAt,
                startedAt: current.startedAt || '',
                mode: current.mode || 'all',
                code: 'TAB_CLOSED',
                message: 'Вкладка сбора закрыта — сбор прерван. Прежний снимок не изменён.',
                stats: null,
                warnings: []
            });
        } catch {
            // отчёт о последнем запуске не критичен
        }

        return storage.getJobState();
    }

    function finalizeStaleJob(job) {
        return KinoStorage.withJobLock(() => finalizeStaleJobUnlocked(job));
    }

    function renderJob(job, active) {
        elements.jobCard.hidden = !active;
        elements.btnAll.disabled = active;
        elements.btnWatchlist.disabled = active;
        elements.btnRatings.disabled = active;

        if (!active) return;

        const modeLabel = MODE_LABELS[job.mode] || MODE_LABELS.all;
        const details = [job.message, job.stage && job.stage !== 'prepare' ? 'сбор продолжается' : '']
            .filter(Boolean)
            .join(' · ');
        elements.jobMessage.textContent = `Режим: ${modeLabel}${details ? ` — ${details}` : ''}.`;
    }

    async function render() {
        let [snapshot, run, job] = await Promise.all([
            storage.getLastSnapshot(),
            storage.getLastRun(),
            storage.getJobState()
        ]);

        let active = false;
        if (job && job.running === true) {
            active = await isJobActive(job);
            if (!active) {
                job = await finalizeStaleJob(job);
                run = await storage.getLastRun();
            }
        }

        lastSnapshot = snapshot;
        renderSnapshot(snapshot);
        renderRun(run);
        renderJob(job, active);
    }

    async function focusJob(job) {
        try {
            if (job.tabId !== null && job.tabId !== undefined) {
                await chrome.tabs.update(job.tabId, { active: true });
            }
            if (job.windowId !== null && job.windowId !== undefined) {
                try {
                    await chrome.windows.update(job.windowId, { focused: true });
                } catch {
                    // окно могло переехать, но вкладка найдена — фокуса вкладки достаточно
                }
            }
            window.close();
        } catch {
            // Вкладки уже нет — сбрасываем подвисшее состояние и даём запустить заново.
            await finalizeStaleJob(job);
            await render();
        }
    }

    async function launchMode(mode) {
        if (launching) return;
        launching = true;

        let activeJob = null;
        let tabOpenFailed = false;

        try {
            setStatus('');

            await KinoStorage.withJobLock(async () => {
                const existing = await storage.getJobState();
                if (await isJobActive(existing)) {
                    activeJob = existing;
                    return;
                }

                if (existing && existing.running === true) {
                    await finalizeStaleJobUnlocked(existing);
                }

                const startedAt = new Date().toISOString();
                const runId = KinoStorage.createRunId();

                await storage.setJobState({
                    running: true,
                    mode,
                    runId,
                    startedAt,
                    heartbeatAt: startedAt,
                    stage: 'prepare',
                    message: 'Запуск…'
                });

                let tab;
                try {
                    tab = await chrome.tabs.create({
                        url: chrome.runtime.getURL(`collector.html?mode=${encodeURIComponent(mode)}&run=${encodeURIComponent(runId)}`),
                        active: true
                    });
                } catch {
                    tabOpenFailed = true;
                    const finishedAt = new Date().toISOString();
                    const current = await storage.getJobState();
                    if (current && current.running === true && current.runId === runId) {
                        await storage.setJobState(Object.assign({}, current, {
                            running: false,
                            tabId: null,
                            windowId: null,
                            finishedAt,
                            heartbeatAt: finishedAt,
                            status: 'error',
                            message: 'Не удалось открыть вкладку сбора'
                        }));
                    }
                    try {
                        await storage.saveLastRun({
                            status: 'error',
                            runId,
                            finishedAt,
                            startedAt,
                            mode,
                            code: 'TAB_OPEN',
                            message: 'Не удалось открыть вкладку сбора. Попробуйте ещё раз.',
                            stats: null,
                            warnings: []
                        });
                    } catch {
                        // отчёт о последнем запуске не критичен
                    }
                    return;
                }

                // Если сборщик уже успел сам записать состояние этого запуска — не затираем прогресс.
                const current = await storage.getJobState();
                if (current && current.running === true && current.runId === runId && current.tabId === null) {
                    await storage.setJobState(Object.assign({}, current, {
                        tabId: tab.id,
                        windowId: tab.windowId === undefined ? null : tab.windowId
                    }));
                }
            });

            if (activeJob) {
                await focusJob(activeJob);
                return;
            }

            if (tabOpenFailed) {
                setStatus('Не удалось открыть вкладку сбора. Попробуйте ещё раз.');
                await render();
                return;
            }

            window.close();
        } finally {
            launching = false;
        }
    }

    function bind() {
        elements.btnAll.addEventListener('click', () => launchMode('all'));
        elements.btnWatchlist.addEventListener('click', () => launchMode('watchlist'));
        elements.btnRatings.addEventListener('click', () => launchMode('ratings'));

        elements.btnFocus.addEventListener('click', async () => {
            const job = await storage.getJobState();
            if (await isJobActive(job)) {
                await focusJob(job);
            } else {
                if (job && job.running === true) await finalizeStaleJob(job);
                await render();
            }
        });

        elements.btnDownload.addEventListener('click', async () => {
            try {
                const record = lastSnapshot || await storage.getLastSnapshot();
                if (!record) {
                    setStatus('Снимок ещё не готов.');
                    await render();
                    return;
                }
                KinoDownload.downloadText(KinoLogic.snapshot.EXPORT_FILENAME, record.json);
                setStatus('');
            } catch {
                setStatus('Не удалось скачать снимок.');
            }
        });
    }

    async function init() {
        elements.snapshotEmpty = byId('snapshot-empty');
        elements.snapshotInfo = byId('snapshot-info');
        elements.snapshotDate = byId('snapshot-date');
        elements.snapshotStats = byId('snapshot-stats');
        elements.snapshotFlags = byId('snapshot-flags');
        elements.runCard = byId('run-card');
        elements.runMessage = byId('run-message');
        elements.jobCard = byId('job-card');
        elements.jobMessage = byId('job-message');
        elements.btnFocus = byId('btn-focus');
        elements.btnAll = byId('btn-all');
        elements.btnWatchlist = byId('btn-watchlist');
        elements.btnRatings = byId('btn-ratings');
        elements.btnDownload = byId('btn-download');
        elements.statusLine = byId('status-line');

        bind();
        await render();
    }

    init().catch(() => {
        setStatus('Не удалось загрузить состояние расширения.');
    });
})();

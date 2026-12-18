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

    function isJobActive(job) {
        if (!job || job.running !== true) return false;
        const beat = Date.parse(job.heartbeatAt || job.startedAt || '');
        if (!Number.isFinite(beat)) return true;
        return Date.now() - beat < JOB_FRESH_MS;
    }

    function renderJob(job) {
        const active = isJobActive(job);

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
        const [snapshot, run, job] = await Promise.all([
            storage.getLastSnapshot(),
            storage.getLastRun(),
            storage.getJobState()
        ]);

        lastSnapshot = snapshot;
        renderSnapshot(snapshot);
        renderRun(run);
        renderJob(job);
    }

    async function focusJob(job) {
        try {
            if (job.windowId !== null && job.windowId !== undefined) {
                await chrome.windows.update(job.windowId, { focused: true });
            }
            if (job.tabId !== null && job.tabId !== undefined) {
                await chrome.tabs.update(job.tabId, { active: true });
            }
            window.close();
        } catch {
            // Вкладки уже нет — сбрасываем подвисшее состояние и даём запустить заново.
            const now = new Date().toISOString();
            await storage.setJobState({
                running: false,
                mode: job.mode || 'all',
                status: 'cancelled',
                finishedAt: now,
                heartbeatAt: now
            });
            await render();
        }
    }

    async function launchMode(mode) {
        setStatus('');

        const existing = await storage.getJobState();
        if (isJobActive(existing)) {
            await focusJob(existing);
            return;
        }

        await storage.setJobState({
            running: true,
            mode,
            startedAt: new Date().toISOString(),
            heartbeatAt: new Date().toISOString(),
            stage: 'prepare',
            message: 'Запуск…'
        });

        let tab;
        try {
            tab = await chrome.tabs.create({
                url: chrome.runtime.getURL(`collector.html?mode=${encodeURIComponent(mode)}`),
                active: true
            });
        } catch {
            await storage.setJobState({ running: false, mode, status: 'error', finishedAt: new Date().toISOString() });
            setStatus('Не удалось открыть вкладку сбора. Попробуйте ещё раз.');
            await render();
            return;
        }

        // Если сборщик уже успел сам записать состояние с этим tabId — не затираем прогресс.
        const current = await storage.getJobState();
        if (!(current && current.running === true && current.tabId === tab.id)) {
            await storage.setJobState({
                running: true,
                mode,
                tabId: tab.id,
                windowId: tab.windowId,
                startedAt: new Date().toISOString(),
                heartbeatAt: new Date().toISOString(),
                stage: 'prepare',
                message: 'Запуск…'
            });
        }

        window.close();
    }

    function bind() {
        elements.btnAll.addEventListener('click', () => launchMode('all'));
        elements.btnWatchlist.addEventListener('click', () => launchMode('watchlist'));
        elements.btnRatings.addEventListener('click', () => launchMode('ratings'));

        elements.btnFocus.addEventListener('click', async () => {
            const job = await storage.getJobState();
            if (isJobActive(job)) await focusJob(job);
            else await render();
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

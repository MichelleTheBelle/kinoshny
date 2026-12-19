// Service worker расширения. Единственная задача — прибрать состояние задания,
// если вкладку сбора закрыли до завершения: иначе popup считал бы сбор идущим.
// Никаких сетевых запросов здесь нет.
const JOB_KEY = 'jobState';
const LAST_RUN_KEY = 'lastRun';
const JOB_LOCK_NAME = 'kinoshny-job-state';

function withJobLock(task) {
    const locks = typeof navigator !== 'undefined' && navigator ? navigator.locks : null;
    if (locks && typeof locks.request === 'function') {
        return locks.request(JOB_LOCK_NAME, () => Promise.resolve().then(task));
    }
    return Promise.resolve().then(task);
}

function isSameRun(a, b) {
    if (!a || !b) return false;
    if (a.runId || b.runId) return a.runId === b.runId;
    return a.startedAt === b.startedAt;
}

chrome.tabs.onRemoved.addListener(tabId => {
    withJobLock(async () => {
        const data = await chrome.storage.local.get([JOB_KEY, LAST_RUN_KEY]);
        const job = data && data[JOB_KEY];

        if (!job || job.running !== true || job.tabId !== tabId) return;

        const finishedAt = new Date().toISOString();
        const mode = typeof job.mode === 'string' ? job.mode : 'all';
        const runId = typeof job.runId === 'string' ? job.runId : '';
        const startedAt = typeof job.startedAt === 'string' ? job.startedAt : '';

        // Сначала закрываем jobState, затем перечитываем lastRun: если сборщик
        // уже успел сохранить итог этого же запуска, не затираем его отменой.
        await chrome.storage.local.set({
            [JOB_KEY]: {
                running: false,
                runId,
                mode,
                tabId: null,
                windowId: null,
                startedAt,
                heartbeatAt: finishedAt,
                finishedAt,
                stage: typeof job.stage === 'string' ? job.stage : '',
                message: typeof job.message === 'string' ? job.message : '',
                status: 'cancelled'
            }
        });

        const fresh = await chrome.storage.local.get([JOB_KEY, LAST_RUN_KEY]);
        const currentJob = fresh && fresh[JOB_KEY];
        const lastRun = fresh && fresh[LAST_RUN_KEY];

        // Пока мы писали, задание могло быть заменено другим запуском
        // или сборщик мог успеть записать свой итог.
        if (!currentJob || !isSameRun(currentJob, job)) return;

        if (lastRun && typeof lastRun === 'object' && runId && lastRun.runId === runId && typeof lastRun.status === 'string') {
            const status = lastRun.status;
            const lastFinishedAt = typeof lastRun.finishedAt === 'string' && lastRun.finishedAt
                ? lastRun.finishedAt
                : finishedAt;

            await chrome.storage.local.set({
                [JOB_KEY]: {
                    running: false,
                    runId,
                    mode: typeof lastRun.mode === 'string' ? lastRun.mode : mode,
                    tabId: null,
                    windowId: null,
                    startedAt: typeof lastRun.startedAt === 'string' && lastRun.startedAt ? lastRun.startedAt : startedAt,
                    heartbeatAt: lastFinishedAt,
                    finishedAt: lastFinishedAt,
                    stage: status === 'ok' ? 'done' : status,
                    message: typeof lastRun.message === 'string' ? lastRun.message : '',
                    status
                }
            });
            return;
        }

        await chrome.storage.local.set({
            [LAST_RUN_KEY]: {
                status: 'cancelled',
                runId,
                finishedAt,
                startedAt,
                mode,
                code: 'TAB_CLOSED',
                message: 'Вкладка сбора закрыта — сбор прерван. Прежний снимок не изменён.',
                stats: null,
                warnings: []
            }
        });
    }).catch(() => {
        // Хранилище может быть недоступно — тогда просто ничего не делаем.
    });
});

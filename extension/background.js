// Service worker расширения. Единственная задача — прибрать состояние задания,
// если вкладку сбора закрыли до завершения: иначе popup считал бы сбор идущим.
// Никаких сетевых запросов здесь нет.
const JOB_KEY = 'jobState';
const LAST_RUN_KEY = 'lastRun';

chrome.tabs.onRemoved.addListener(async tabId => {
    try {
        const data = await chrome.storage.local.get([JOB_KEY, LAST_RUN_KEY]);
        const job = data && data[JOB_KEY];

        if (!job || job.running !== true || job.tabId !== tabId) return;

        const finishedAt = new Date().toISOString();
        const mode = typeof job.mode === 'string' ? job.mode : 'all';

        await chrome.storage.local.set({
            [JOB_KEY]: {
                running: false,
                mode,
                tabId: null,
                windowId: null,
                startedAt: typeof job.startedAt === 'string' ? job.startedAt : '',
                heartbeatAt: finishedAt,
                finishedAt,
                stage: typeof job.stage === 'string' ? job.stage : '',
                message: typeof job.message === 'string' ? job.message : '',
                status: 'cancelled'
            },
            [LAST_RUN_KEY]: {
                status: 'cancelled',
                finishedAt,
                startedAt: typeof job.startedAt === 'string' ? job.startedAt : '',
                mode,
                code: 'TAB_CLOSED',
                message: 'Вкладка сбора закрыта — сбор прерван. Прежний снимок не изменён.',
                stats: null,
                warnings: []
            }
        });
    } catch {
        // Хранилище может быть недоступно — тогда просто ничего не делаем.
    }
});

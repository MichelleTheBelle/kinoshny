// Сетевые помощники расширения: загрузка HTML с cookies Кинопоиска,
// повторы при временных сбоях, таймаут и отмена.
(function (root, factory) {
    const api = factory(root);

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoNet = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    function abortError(message) {
        const error = new Error(message || 'Операция отменена');
        error.name = 'AbortError';
        return error;
    }

    function isAbortError(error) {
        return Boolean(error && error.name === 'AbortError');
    }

    class HttpError extends Error {
        constructor(status, url) {
            super(`HTTP ${status}`);
            this.name = 'HttpError';
            this.status = status;
            this.url = url || '';
        }
    }

    function isRetryableStatus(status) {
        return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
    }

    function sleep(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal && signal.aborted) {
                reject(abortError());
                return;
            }

            let timer = null;

            const cleanup = () => {
                if (timer !== null) root.clearTimeout(timer);
                if (signal) signal.removeEventListener('abort', onAbort);
            };

            const onAbort = () => {
                cleanup();
                reject(abortError());
            };

            timer = root.setTimeout(() => {
                cleanup();
                resolve();
            }, Math.max(0, Number(ms) || 0));

            if (signal) signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    async function fetchHtml(url, options = {}) {
        const {
            signal = null,
            attempts = 3,
            retryDelayMs = 1500,
            timeoutMs = 45000,
            fetchImpl = typeof root.fetch === 'function' ? root.fetch.bind(root) : null,
            sleepImpl = sleep
        } = options;

        if (typeof fetchImpl !== 'function') throw new Error('fetch недоступен в этом браузере');

        const totalAttempts = Math.max(1, Number(attempts) || 1);
        let lastError = null;

        for (let attempt = 1; attempt <= totalAttempts; attempt++) {
            if (signal && signal.aborted) throw abortError();

            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            let timedOut = false;
            let timeoutId = null;
            const onAbort = () => {
                if (controller) controller.abort();
            };

            if (signal && controller) signal.addEventListener('abort', onAbort, { once: true });
            if (controller && timeoutMs > 0) {
                timeoutId = root.setTimeout(() => {
                    timedOut = true;
                    controller.abort();
                }, timeoutMs);
            }

            let result = null;
            let retryable = false;

            try {
                const response = await fetchImpl(url, {
                    method: 'GET',
                    credentials: 'include',
                    redirect: 'follow',
                    cache: 'no-store',
                    headers: {
                        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
                    },
                    signal: controller ? controller.signal : (signal || undefined)
                });

                if (!response.ok) {
                    const httpError = new HttpError(response.status, response.url || url);
                    if (!isRetryableStatus(response.status) || attempt >= totalAttempts) throw httpError;
                    lastError = httpError;
                    retryable = true;
                } else {
                    const html = await response.text();
                    result = { html, url: response.url || url, status: response.status };
                }
            } catch (error) {
                if (signal && signal.aborted) throw abortError();

                if (timedOut) {
                    lastError = new Error('Превышено время ожидания ответа Кинопоиска');
                } else if (error && error.name === 'HttpError') {
                    if (!isRetryableStatus(error.status) || attempt >= totalAttempts) throw error;
                    lastError = error;
                } else {
                    lastError = error;
                }
                retryable = attempt < totalAttempts;
            } finally {
                if (timeoutId !== null) root.clearTimeout(timeoutId);
                if (signal && controller) signal.removeEventListener('abort', onAbort);
            }

            if (result) return result;
            if (!retryable || attempt >= totalAttempts) {
                throw lastError || new Error('Не удалось загрузить страницу');
            }

            const delay = Math.max(0, Number(retryDelayMs) || 0) * attempt;
            if (delay > 0) await sleepImpl(delay, signal);
            else if (signal && signal.aborted) throw abortError();
        }

        throw lastError || new Error('Не удалось загрузить страницу');
    }

    return { fetchHtml, sleep, isAbortError, abortError, HttpError };
});

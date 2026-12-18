// Клиент к локальному серверу «Киношного». Работает только когда страница
// открыта через http://127.0.0.1:<порт>/; по file:// запросы не проходят,
// и страница просто остаётся в офлайн-режиме без кнопок сервера.
(function (root) {
    async function request(path, options = {}) {
        const response = await fetch(path, {
            cache: 'no-store',
            ...options
        });

        let data = null;
        try {
            data = await response.json();
        } catch {
            data = null;
        }

        if (!response.ok) {
            const error = new Error((data && data.error) || `HTTP ${response.status}`);
            error.status = response.status;
            error.data = data;
            throw error;
        }

        return data;
    }

    function postJson(path, body) {
        return request(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {})
        });
    }

    // Локальный сервер есть только на localhost/127.0.0.1 (и [::1]).
    // На GitHub Pages и других хостингах не тратим запрос в /api/status,
    // чтобы не получать 404 в консоли.
    const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

    function isLocalPage() {
        const location = root.location;
        if (!location || !/^https?:$/.test(location.protocol || '')) return false;
        return LOCAL_HOSTS.has(String(location.hostname || '').toLowerCase());
    }

    const KinoServer = {
        async isAvailable() {
            if (typeof fetch !== 'function') return false;
            if (!isLocalPage()) return false;
            if (root.navigator && root.navigator.onLine === false) return false;

            try {
                const response = await fetch('/api/status', { cache: 'no-store' });
                return response.ok;
            } catch {
                return false;
            }
        },

        status() {
            return request('/api/status');
        },

        startSync(target = 'all') {
            return postJson('/api/sync', { target });
        },

        // Ждёт окончания синхронизации. Бросает ошибку только при обрыве связи
        // или таймауте; код выхода скрипта возвращается в последнем статусе.
        async waitForSync(options = {}) {
            const intervalMs = options.intervalMs || 1500;
            const timeoutMs = options.timeoutMs || 45 * 60 * 1000;
            const started = Date.now();

            for (;;) {
                const status = await KinoServer.status();
                if (typeof options.onUpdate === 'function') options.onUpdate(status);

                if (!status.sync || !status.sync.running) return status.sync || { running: false, exitCode: 0 };

                if (Date.now() - started > timeoutMs) {
                    throw new Error('Синхронизация идёт слишком долго');
                }

                await new Promise(resolve => setTimeout(resolve, intervalMs));
            }
        },

        backup(force = false) {
            return postJson('/api/backup', { force });
        },

        backups() {
            return request('/api/backups');
        },

        restoreBackup(name) {
            return postJson('/api/backups/restore', { name });
        }
    };

    root.KinoServer = KinoServer;

    if (typeof module === 'object' && module.exports) {
        module.exports = KinoServer;
    }
})(typeof window !== 'undefined' ? window : globalThis);

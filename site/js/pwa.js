// PWA-обвязка: регистрация service worker для офлайн-работы и кнопка
// «Установить приложение». Подключается на обеих страницах.
(function (root) {
    const doc = root.document;
    const STANDALONE = '(display-mode: standalone)';
    let deferredPrompt = null;
    let registering = null;

    function isStandalone() {
        const byMedia = typeof root.matchMedia === 'function' && root.matchMedia(STANDALONE).matches;
        return Boolean(byMedia || (root.navigator && root.navigator.standalone === true));
    }

    function refreshInstallButtons() {
        if (!doc) return;
        const canInstall = !isStandalone() && /^https?:$/.test((root.location && root.location.protocol) || '');

        for (const button of doc.querySelectorAll('[data-install-app]')) {
            button.hidden = !canInstall;
        }
    }

    function installHint() {
        if (root.KinoUI) {
            const isIOS = /iphone|ipad|ipod/i.test((root.navigator && root.navigator.userAgent) || '');
            root.KinoUI.toast(
                isIOS
                    ? 'В Safari нажмите «Поделиться» → «На экран „Домой“».'
                    : 'Откройте меню браузера и выберите «Установить приложение» или «Добавить на главный экран».',
                { type: 'info', duration: 7000 }
            );
        }
    }

    async function install() {
        if (deferredPrompt) {
            const prompt = deferredPrompt;
            deferredPrompt = null;

            try {
                prompt.prompt();
                await prompt.userChoice;
            } catch {
                // пользователь мог закрыть окно установки
            }

            refreshInstallButtons();
            return true;
        }

        installHint();
        return false;
    }

    function registerServiceWorker() {
        if (registering) return registering;
        if (!('serviceWorker' in root.navigator)) return Promise.resolve(null);
        if (!/^https?:$/.test((root.location && root.location.protocol) || '')) return Promise.resolve(null);

        try {
            registering = root.navigator.serviceWorker
                .register('./sw.js')
                .catch(error => {
                    registering = null;
                    console.warn('Service worker не зарегистрирован:', error && error.message ? error.message : error);
                    return null;
                });
        } catch (error) {
            registering = null;
            console.warn('Service worker не зарегистрирован:', error && error.message ? error.message : error);
            return Promise.resolve(null);
        }

        return registering;
    }

    function shouldRegister() {
        return 'serviceWorker' in root.navigator
            && root.isSecureContext !== false
            && !/^file:$/.test((root.location && root.location.protocol) || '');
    }

    root.addEventListener('beforeinstallprompt', event => {
        event.preventDefault();
        deferredPrompt = event;
        refreshInstallButtons();
    });

    root.addEventListener('appinstalled', () => {
        deferredPrompt = null;
        refreshInstallButtons();
    });

    if (doc) {
        if (doc.readyState === 'loading') {
            doc.addEventListener('DOMContentLoaded', refreshInstallButtons);
        } else {
            refreshInstallButtons();
        }
    }

    if (shouldRegister()) {
        if (doc && doc.readyState === 'complete') {
            registerServiceWorker();
        } else {
            root.addEventListener('load', registerServiceWorker, { once: true });
        }
    }

    root.KinoPWA = {
        isStandalone,
        install,
        registerServiceWorker,
        canInstall: () => Boolean(deferredPrompt)
    };
})(window);

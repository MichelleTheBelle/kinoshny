// Общий UI: аккуратные тосты вместо alert() и переключатель темы.
// Подключается после utils.js и js/theme.js; работает и по file://.
(function (root) {
    const doc = root.document;
    const TYPES = ['info', 'success', 'warning', 'error'];
    const ICONS = {
        info: 'ℹ️',
        success: '✅',
        warning: '⚠️',
        error: '⛔'
    };
    const MAX_TOASTS = 4;
    const DEFAULT_DURATION = 4500;
    const ERROR_DURATION = 7000;

    function ensureRegion() {
        let region = doc.getElementById('toastRegion');
        if (region) return region;

        region = doc.createElement('div');
        region.id = 'toastRegion';
        region.className = 'toast-region';
        doc.body.appendChild(region);
        return region;
    }

    function prefersReducedMotion() {
        return typeof root.matchMedia === 'function'
            && root.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    // toast('Текст', { type: 'success' | 'warning' | 'error' | 'info', duration: мс })
    function toast(message, options = {}) {
        if (!doc || !doc.body) return null;

        const type = TYPES.includes(options.type) ? options.type : 'info';
        const duration = Number.isFinite(options.duration)
            ? Math.max(0, options.duration)
            : (type === 'error' ? ERROR_DURATION : DEFAULT_DURATION);
        const region = ensureRegion();

        while (region.children.length >= MAX_TOASTS) {
            region.firstElementChild.remove();
        }

        const node = doc.createElement('div');
        node.className = `toast toast--${type}`;
        node.setAttribute('role', type === 'error' || type === 'warning' ? 'alert' : 'status');

        const icon = doc.createElement('span');
        icon.className = 'toast-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = ICONS[type];

        const text = doc.createElement('span');
        text.className = 'toast-text';
        text.textContent = String(message ?? '');

        const close = doc.createElement('button');
        close.type = 'button';
        close.className = 'toast-close';
        close.setAttribute('aria-label', 'Закрыть уведомление');
        close.textContent = '×';

        node.append(icon, text, close);
        region.appendChild(node);

        let timer = null;

        const dismiss = () => {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            if (!node.isConnected) return;

            if (prefersReducedMotion()) {
                node.remove();
                return;
            }

            node.classList.add('toast--leaving');
            const remove = () => node.remove();
            node.addEventListener('animationend', remove, { once: true });
            setTimeout(remove, 250);
        };

        const schedule = () => {
            if (duration <= 0) return;
            if (timer !== null) clearTimeout(timer);
            timer = setTimeout(dismiss, duration);
        };

        close.addEventListener('click', dismiss);
        node.addEventListener('mouseenter', () => {
            if (timer !== null) clearTimeout(timer);
            timer = null;
        });
        node.addEventListener('mouseleave', schedule);
        node.addEventListener('focusin', () => {
            if (timer !== null) clearTimeout(timer);
            timer = null;
        });
        node.addEventListener('focusout', schedule);

        schedule();
        return { element: node, close: dismiss };
    }

    // Переключатель темы: кнопки с атрибутом data-theme-toggle есть на страницах.
    doc.addEventListener('click', event => {
        const button = event.target && event.target.closest
            ? event.target.closest('[data-theme-toggle]')
            : null;
        if (!button || !root.KinoTheme) return;
        root.KinoTheme.toggle();
    });

    // Если тему переключили в соседней вкладке — подхватываем без перезагрузки.
    root.addEventListener('storage', event => {
        if (event.key !== (root.KinoTheme && root.KinoTheme.STORAGE_KEY)) return;
        if (!root.KinoTheme) return;
        root.KinoTheme.set(event.newValue === 'dark' ? 'dark' : 'light', { persist: false });
    });

    root.KinoUI = { toast };
})(window);

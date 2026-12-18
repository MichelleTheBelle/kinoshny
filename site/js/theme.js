// Тема оформления: применяется до отрисовки страницы (скрипт подключён в <head>),
// поэтому тёмная тема не мигает светлой при загрузке. Выбор хранится в localStorage.
(function (root) {
    const STORAGE_KEY = 'kinoTheme';
    const THEMES = ['light', 'dark'];
    const doc = root.document;
    const media = typeof root.matchMedia === 'function'
        ? root.matchMedia('(prefers-color-scheme: dark)')
        : null;

    function readStored() {
        try {
            const value = root.localStorage.getItem(STORAGE_KEY);
            return THEMES.includes(value) ? value : null;
        } catch {
            return null;
        }
    }

    function systemTheme() {
        return media && media.matches ? 'dark' : 'light';
    }

    function apply(theme) {
        if (!doc || !doc.documentElement) return;
        doc.documentElement.setAttribute('data-theme', theme);
        if (doc.documentElement.style) doc.documentElement.style.colorScheme = theme;
    }

    function get() {
        if (doc && doc.documentElement && doc.documentElement.getAttribute('data-theme') === 'dark') {
            return 'dark';
        }
        return 'light';
    }

    function syncButtons() {
        if (!doc) return;
        const dark = get() === 'dark';
        const buttons = doc.querySelectorAll('[data-theme-toggle]');

        for (const button of buttons) {
            button.setAttribute('aria-pressed', dark ? 'true' : 'false');
            button.setAttribute('aria-label', dark ? 'Включить светлую тему' : 'Включить тёмную тему');
            button.title = dark ? 'Светлая тема' : 'Тёмная тема';

            const icon = button.querySelector('[data-theme-icon]');
            if (icon) icon.textContent = dark ? '☀️' : '🌙';
        }
    }

    function set(theme, options = {}) {
        const next = THEMES.includes(theme) ? theme : 'light';
        apply(next);

        if (options.persist !== false) {
            try {
                root.localStorage.setItem(STORAGE_KEY, next);
            } catch {
                // приватный режим или localStorage недоступен — тема просто не запомнится
            }
        }

        syncButtons();
        return next;
    }

    function toggle() {
        return set(get() === 'dark' ? 'light' : 'dark');
    }

    apply(readStored() || systemTheme());

    if (doc) {
        if (doc.readyState === 'loading') {
            doc.addEventListener('DOMContentLoaded', syncButtons);
        } else {
            syncButtons();
        }
    }

    if (media && typeof media.addEventListener === 'function') {
        media.addEventListener('change', event => {
            if (readStored()) return;
            apply(event.matches ? 'dark' : 'light');
            syncButtons();
        });
    }

    root.KinoTheme = {
        STORAGE_KEY,
        systemTheme,
        get,
        set,
        toggle,
        syncButtons
    };
})(typeof window !== 'undefined' ? window : this);

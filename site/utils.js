// Общие помощники для страниц приложения (Фильмы.html, Оценки.html)
// и для Node-модулей. Подключается обычным <script src>, поэтому работает и по file://.
(function (root, factory) {
    const api = factory();

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoUtils = api;
        // Совместимость со старыми скриптами, которые зовут функции напрямую.
        root.normalizeText = api.normalizeText;
        root.uniqBy = api.uniqBy;
        root.escapeHtml = api.escapeHtml;
    }
})(typeof self !== 'undefined' ? self : this, function () {
    function normalizeText(text) {
        return (text || '').replace(/\s+/g, ' ').trim();
    }

    function uniqBy(arr, keyFn) {
        const seen = new Set();
        return arr.filter(item => {
            const key = keyFn(item);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }

    function escapeHtml(text) {
        return String(text)
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;')
            .replaceAll("'", '&#39;');
    }

    // Откладывает вызов, пока не пройдёт wait мс без новых вызовов.
    // Возвращает функцию с cancel() и flush() — удобно для поиска и фильтров.
    function debounce(fn, wait = 150) {
        if (typeof fn !== 'function') {
            throw new TypeError('debounce: fn must be a function');
        }

        let timer = null;
        let lastArgs = null;
        let lastThis = null;

        function invoke() {
            const args = lastArgs;
            const context = lastThis;
            timer = null;
            lastArgs = null;
            lastThis = null;
            fn.apply(context, args);
        }

        function debounced(...args) {
            lastArgs = args;
            lastThis = this;

            if (timer !== null) clearTimeout(timer);
            timer = setTimeout(invoke, wait);
        }

        debounced.cancel = function () {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            lastArgs = null;
            lastThis = null;
        };

        debounced.flush = function () {
            if (timer === null) return;
            clearTimeout(timer);
            invoke();
        };

        return debounced;
    }

    return { normalizeText, uniqBy, escapeHtml, debounce };
});

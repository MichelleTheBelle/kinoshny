// Общие математические и текстовые помощники приложения.
// Работает и в браузере (<script src>), и в Node (require) — для тестов и сервера.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(require('../utils.js'));
    } else {
        root.KinoLogic = root.KinoLogic || {};
        root.KinoLogic.core = factory(root.KinoUtils);
    }
})(typeof self !== 'undefined' ? self : this, function (utils) {
    const RATING_HALF_LIFE_YEARS = 5;
    const MIN_RATING_WEIGHT = 0.35;
    const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

    function mean(values) {
        if (!values.length) return 0;
        return values.reduce((sum, value) => sum + value, 0) / values.length;
    }

    function median(values) {
        if (!values.length) return 0;
        const sorted = values.slice().sort((a, b) => a - b);
        const middle = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    }

    function std(values) {
        if (values.length < 2) return 0;
        const avg = mean(values);
        return Math.sqrt(values.reduce((sum, value) => sum + (value - avg) ** 2, 0) / (values.length - 1));
    }

    // Вес оценки зависит от её возраста: свежие вкусы важнее старых.
    // Полураспад — 5 лет, но совсем старые оценки не обнуляем (минимум 0.35).
    function ratingWeight(item, now = Date.now()) {
        const time = Date.parse(item && item.ratedAt);
        if (!Number.isFinite(time)) return 1;

        const years = Math.max(0, (now - time) / YEAR_MS);
        return Math.max(MIN_RATING_WEIGHT, Math.pow(0.5, years / RATING_HALF_LIFE_YEARS));
    }

    function weightedMean(items, now = Date.now()) {
        let sum = 0;
        let weight = 0;

        for (const item of items) {
            const itemWeight = ratingWeight(item, now);
            sum += item.rating * itemWeight;
            weight += itemWeight;
        }

        return weight ? sum / weight : 0;
    }

    function normalizeKey(value) {
        return String(value ?? '')
            .toLowerCase()
            .replace(/ё/g, 'е')
            .replace(/\s+/g, ' ')
            .trim();
    }

    // Поиск не зависит от регистра и разницы «ё»/«е», лишние пробелы не мешают.
    function normalizeSearchText(value) {
        return normalizeKey(value);
    }

    function clamp(value, min, max) {
        return Math.min(max, Math.max(min, value));
    }

    function erf(x) {
        const sign = x < 0 ? -1 : 1;
        const abs = Math.abs(x);
        const a1 = 0.254829592;
        const a2 = -0.284496736;
        const a3 = 1.421413741;
        const a4 = -1.453152027;
        const a5 = 1.061405429;
        const p = 0.3275911;
        const t = 1 / (1 + p * abs);
        const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-abs * abs);
        return sign * y;
    }

    function normalCdf(z) {
        return 0.5 * (1 + erf(z / Math.SQRT2));
    }

    function formatDate(iso) {
        if (!iso) return '';

        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return '';

        return date.toLocaleString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    }

    function formatDateShort(iso) {
        if (!iso) return '';

        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return '';

        return date.toLocaleDateString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric'
        });
    }

    function getPlural(number, one, few, many) {
        const lastDigit = number % 10;
        const lastTwoDigits = number % 100;

        if (lastTwoDigits >= 11 && lastTwoDigits <= 14) {
            return many;
        }

        if (lastDigit === 1) {
            return one;
        }

        if (lastDigit >= 2 && lastDigit <= 4) {
            return few;
        }

        return many;
    }

    function formatTotalWatchTime(totalMinutes) {
        const days = Math.floor(totalMinutes / 1440);
        const hours = Math.floor((totalMinutes % 1440) / 60);
        const minutes = totalMinutes % 60;

        const parts = [];

        if (days > 0) {
            parts.push(`${days} ${getPlural(days, 'день', 'дня', 'дней')}`);
        }

        if (hours > 0) {
            parts.push(`${hours} ${getPlural(hours, 'час', 'часа', 'часов')}`);
        }

        if (minutes > 0 || parts.length === 0) {
            parts.push(`${minutes} ${getPlural(minutes, 'минута', 'минуты', 'минут')}`);
        }

        return parts.join(', ');
    }

    return {
        utils,
        RATING_HALF_LIFE_YEARS,
        MIN_RATING_WEIGHT,
        YEAR_MS,
        mean,
        median,
        std,
        ratingWeight,
        weightedMean,
        normalizeKey,
        normalizeSearchText,
        clamp,
        erf,
        normalCdf,
        formatDate,
        formatDateShort,
        getPlural,
        formatTotalWatchTime
    };
});

// Разбор HTML Кинопоиска и сборка payload'ов для снимка «Киношного».
// Используется страницей сборщика расширения (window.KinoExtract) и тестами (require).
// Чистые функции (URL, итоги, JSON-LD, payload'ы) не зависят от DOM; функции
// extractWatchlistPage/extractRatingsPage/detectPage работают с DOMParser-документом.
(function (root, factory) {
    const api = factory();

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoExtract = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    const ORIGIN = 'https://www.kinopoisk.ru';
    const WATCHLIST_URL = ORIGIN + '/mykp/movies/';
    const COMPLETE_TOLERANCE = 5;

    const AUTH_URL_PATTERN = /passport\.yandex|id\.yandex|account\.kinopoisk\.ru\/auth|kinopoisk\.ru\/(?:auth|login)\b/i;
    const CAPTCHA_URL_PATTERN = /showcaptcha|smartcaptcha/i;
    const AUTH_TITLE_PATTERN = /авторизация|вход|войти/i;
    const AUTH_TEXT_PATTERN = /введите код|войдите в аккаунт|войти в аккаунт/i;
    const CAPTCHA_TEXT_PATTERN = /подтвердите, что вы не робот|я не робот|введите символы с картинки|пройдите проверку/i;
    const EMPTY_WATCHLIST_PATTERN = /пока пусто|список пуст|ничего не найдено|пока нет фильмов|в списке нет фильмов/i;
    const EMPTY_RATINGS_PATTERN = /нет оценок|оценок пока нет|пока нет оценок|ничего не найдено/i;

    function cleanText(value) {
        return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    }

    function buildPageUrl(baseUrl, page, pageLimit, pageParam = 'limit') {
        const url = new URL(baseUrl);
        url.searchParams.set(pageParam, String(pageLimit));
        url.searchParams.set('page', String(page));
        return url.toString();
    }

    // Общее количество записей из «1—25 из 4 004» на странице списка.
    function readTotal(html) {
        const normalized = String(html || '').replace(/&nbsp;/gi, ' ');
        const match = normalized.match(/class="pagesFromTo"[^>]*>[^<]*из\s+([\d\s]+)/i);
        if (!match) return null;

        const total = Number(match[1].replace(/\s+/g, ''));
        return Number.isFinite(total) ? total : null;
    }

    // Разбирает JSON-LD со страницы фильма: полные жанры и режиссёры.
    function extractFilmDetails(html) {
        const scripts = String(html || '').matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);

        for (const match of scripts) {
            let data;

            try {
                data = JSON.parse(match[1].trim());
            } catch {
                continue;
            }

            const entries = Array.isArray(data) ? data : [data];

            for (const entry of entries) {
                if (!entry || typeof entry !== 'object' || !entry['@type']) continue;

                const types = Array.isArray(entry['@type']) ? entry['@type'] : [entry['@type']];
                const isTitle = types.some(type => ['Movie', 'TVSeries', 'TVEpisode', 'VideoGame', 'CreativeWork'].includes(type));

                // Пропускаем BreadcrumbList/Organization и прочие служебные блоки.
                if (!isTitle && !entry.director && !entry.genre) continue;

                const directors = (Array.isArray(entry.director) ? entry.director : [entry.director])
                    .map(person => person && person.name)
                    .filter(Boolean);

                const genres = (Array.isArray(entry.genre) ? entry.genre : [entry.genre])
                    .map(genre => (typeof genre === 'string' ? genre : genre && genre.name))
                    .filter(Boolean);

                return { ok: true, directors, genres };
            }
        }

        return { ok: false, directors: [], genres: [] };
    }

    // Личный id пользователя Кинопоиска из HTML/URL (нужен для /user/<id>/votes/).
    function findUserId(html, url = '') {
        const text = String(html || '');
        const patterns = [
            /"user_id"\s*:\s*"?(\d+)/,
            /"userId"\s*:\s*"?(\d+)/,
            /data-user-id=["'](\d+)["']/,
            /\/user\/(\d+)(?:\/|["'?#])/
        ];

        for (const pattern of patterns) {
            const match = text.match(pattern);
            if (match && Number(match[1]) > 0) return match[1];
        }

        const urlMatch = String(url || '').match(/\/user\/(\d+)(?:\/|$)/);
        return urlMatch && Number(urlMatch[1]) > 0 ? urlMatch[1] : '';
    }

    function isAuthUrl(url) {
        return AUTH_URL_PATTERN.test(String(url || ''));
    }

    function isCaptchaUrl(url) {
        return CAPTCHA_URL_PATTERN.test(String(url || ''));
    }

    // Видимый текст страницы без скриптов/стилей (у DOMParser нет innerText).
    function visibleText(doc, limit = 8000) {
        if (!doc || !doc.body) return '';
        let text = '';
        try {
            const clone = doc.body.cloneNode(true);
            if (typeof clone.querySelectorAll === 'function') {
                for (const node of clone.querySelectorAll('script, style, noscript, template')) {
                    node.remove();
                }
            }
            text = clone.textContent || '';
        } catch {
            text = doc.body.textContent || '';
        }
        return cleanText(text).slice(0, limit);
    }

    // Признак следующей страницы для случая, когда общее количество не
    // распознано: true — есть ссылка дальше, false — пагинация явно последняя,
    // null — по разметке понять нельзя (тогда полноту не подтверждаем).
    function detectHasNextPage(doc, url) {
        const queryAll = selector => {
            try {
                return doc && typeof doc.querySelectorAll === 'function'
                    ? Array.from(doc.querySelectorAll(selector))
                    : [];
            } catch {
                return [];
            }
        };
        const queryOne = selector => {
            try {
                return doc && typeof doc.querySelector === 'function' ? doc.querySelector(selector) : null;
            } catch {
                return null;
            }
        };

        let currentPage = 1;
        try {
            const parsed = new URL(String(url || ''));
            const page = Number(parsed.searchParams.get('page'));
            if (Number.isFinite(page) && page > 0) currentPage = Math.floor(page);
        } catch {
            // оставляем первую страницу
        }

        const explicitNext = [
            'a[rel="next"]',
            'a.next',
            '.pages_next',
            'a.pages_next',
            '[class*="paginator"] a[class*="next"]',
            '[class*="pagination"] a[class*="next"]',
            '.pager a[class*="next"]'
        ];

        for (const selector of explicitNext) {
            for (const node of queryAll(selector)) {
                if (!node) continue;
                const href = typeof node.getAttribute === 'function' ? node.getAttribute('href') : '';
                const className = typeof node.getAttribute === 'function' ? String(node.getAttribute('class') || '') : '';
                if (href && !/disabled/i.test(className)) return true;
            }
        }

        const containers = queryAll('.pages, [class*="paginator"], [class*="pagination"], .pager');
        let sawPaginationLink = false;

        for (const container of containers) {
            let links = [];
            try {
                links = typeof container.querySelectorAll === 'function'
                    ? Array.from(container.querySelectorAll('a[href]'))
                    : [];
            } catch {
                links = [];
            }

            for (const link of links) {
                const href = typeof link.getAttribute === 'function' ? link.getAttribute('href') : '';
                if (!href) continue;
                let page = null;
                try {
                    const target = new URL(href, ORIGIN);
                    if (target.searchParams.has('page')) page = Number(target.searchParams.get('page'));
                } catch {
                    page = null;
                }
                if (Number.isFinite(page) && page > 0) {
                    sawPaginationLink = true;
                    if (page > currentPage) return true;
                }
            }
        }

        if (sawPaginationLink || queryOne('.pages, [class*="paginator"], [class*="pagination"], .pager')) {
            return false;
        }

        return null;
    }

    // Определяет состояние загруженной страницы Кинопоиска.
    function detectPage(doc, url) {
        const safeUrl = String(url || '');
        const title = cleanText(doc && doc.title);
        const text = visibleText(doc, 8000);
        const query = selector => {
            try {
                return Boolean(doc && typeof doc.querySelector === 'function' && doc.querySelector(selector));
            } catch {
                return false;
            }
        };

        const authDom = query('[class*="passp-"], .passp-page, form[action*="passport"]');
        const captchaDom = query('.SmartCaptcha, .smart-captcha, [id*="captcha"], [class*="captcha"], iframe[src*="captcha"]');

        const auth = isAuthUrl(safeUrl)
            || authDom
            || AUTH_TITLE_PATTERN.test(title)
            || AUTH_TEXT_PATTERN.test(text.slice(0, 2000));
        const captcha = isCaptchaUrl(safeUrl)
            || captchaDom
            || CAPTCHA_TEXT_PATTERN.test(text.slice(0, 3000));

        return {
            url: safeUrl,
            title,
            auth,
            captcha,
            hasWatchlistList: query('#itemList'),
            hasRatingsList: query('.profileFilmsList'),
            emptyWatchlist: EMPTY_WATCHLIST_PATTERN.test(text),
            emptyRatings: EMPTY_RATINGS_PATTERN.test(text),
            hasNextPage: detectHasNextPage(doc, safeUrl),
            textPreview: text.slice(0, 200)
        };
    }

    // Карточки списка «Буду смотреть» (#itemList li.item).
    function extractWatchlistPage(doc) {
        if (!doc || typeof doc.querySelectorAll !== 'function') return [];
        const nodes = Array.from(doc.querySelectorAll('#itemList li.item'));

        return nodes.map(li => {
            const link = li.querySelector('.name');
            const href = link && link.getAttribute('href') || '';
            const match = href.match(/\/(film|series)\/(\d+)/);
            const infoText = cleanText(li.querySelector('.info') && li.querySelector('.info').textContent);
            const kpText = cleanText(li.querySelector('.kpRating') && li.querySelector('.kpRating').textContent);
            const kpRatingMatch = kpText.match(/(\d+[.,]\d+)/);
            const kpRating = kpRatingMatch ? Number.parseFloat(kpRatingMatch[1].replace(',', '.')) : NaN;
            const kpVotesText = kpRatingMatch ? kpText.slice(kpRatingMatch.index + kpRatingMatch[0].length) : '';
            const kpVotes = kpVotesText ? Number(kpVotesText.replace(/\D/g, '')) : null;

            // Жанры в списке — единственный span целиком в скобках:
            // «(криминал, триллер, драма...)». Многоточие значит, что жанров больше.
            let genres = [];
            let genresTruncated = false;

            for (const span of li.querySelectorAll('.info > span')) {
                const text = cleanText(span.textContent);

                if (!/^\([^()]*\)$/.test(text)) continue;

                const inner = text.slice(1, -1).trim();

                // У карточек без оригинального названия и длительности первый
                // span выглядит как «(2023)» — это год, а не жанр. Пропускаем.
                if (/^\d{4}$/.test(inner)) continue;

                genresTruncated = /\.\.\.\s*$/.test(inner);
                genres = inner
                    .replace(/\.\.\.\s*$/, '')
                    .split(',')
                    .map(value => value.trim())
                    .filter(Boolean);

                break;
            }

            // Страны в тексте карточки обрезаются («США...»), но флаги
            // содержат полный список даже для совместного производства.
            const countries = [...new Set(
                Array.from(li.querySelectorAll('.images .flag a'))
                    .map(anchor => cleanText(anchor.getAttribute('title')))
                    .filter(Boolean)
            )];

            return {
                kpId: Number(li.getAttribute('data-id') || (match ? match[2] : 0)) || null,
                type: match ? match[1] : 'film',
                name: cleanText(link && link.textContent),
                year: (infoText.match(/\((\d{4})\)/) || [])[1] || '',
                director: cleanText(li.querySelector('.info i a.lined') && li.querySelector('.info i a.lined').textContent),
                duration: (infoText.match(/(\d+)\s*мин/) || [])[1] || '',
                kpRating: Number.isFinite(kpRating) ? kpRating : null,
                kpVotes: Number.isFinite(kpVotes) ? kpVotes : null,
                genres,
                countries,
                // В списке Кинопоиск обрезает состав: «реж. Имя...».
                directorTruncated: /\.\.\.\s*$/.test(cleanText(li.querySelector('.info i') && li.querySelector('.info i').textContent)),
                genresTruncated
            };
        }).filter(item => item.name);
    }

    // Оценка пользователя в карточке: готовый .myVote или inline-скрипт
    // ur_data.push({film: ..., rating: '5', ...}), который в статичном HTML
    // ещё не успел превратиться в DOM-виджет.
    function readItemRating(item) {
        const ratingNode = item.querySelector('.myVote');
        const visible = Number(cleanText(ratingNode && ratingNode.textContent).replace(',', '.'));

        if (Number.isFinite(visible) && visible >= 1 && visible <= 10) return visible;

        let scripts = [];
        try {
            scripts = Array.from(item.querySelectorAll('script'));
        } catch {
            scripts = [];
        }

        for (const node of scripts) {
            const text = String(node && node.textContent || '');
            const blocks = text.match(/ur_data\.push\s*\(\s*\{[\s\S]*?\}\s*\)/g) || [];

            for (const block of blocks) {
                const match = block.match(/\brating\s*:\s*['"]?(\d+(?:[.,]\d+)?)['"]?/);
                if (!match) continue;

                const value = Number(match[1].replace(',', '.'));
                if (Number.isFinite(value) && value >= 1 && value <= 10) return value;
            }
        }

        return null;
    }

    // Карточки личных оценок (.profileFilmsList .item).
    function extractRatingsPage(doc) {
        if (!doc || typeof doc.querySelectorAll !== 'function') return [];
        const nodes = Array.from(doc.querySelectorAll('.profileFilmsList .item'));

        return nodes.map(item => {
            const link = item.querySelector('.nameRus a');
            const href = link && link.getAttribute('href') || '';
            const match = href.match(/\/(film|series)\/(\d+)/) || [];
            const title = cleanText(link && link.textContent);
            const titleMatch = title.match(/^(.*?)\s*\((\d{4})\)\s*$/);

            const kpNode = item.querySelector('.rating b');
            const kpRating = Number.parseFloat(cleanText(kpNode && kpNode.textContent).replace(',', '.'));

            const ratingText = cleanText(item.querySelector('.rating') && item.querySelector('.rating').textContent);
            const votesMatch = ratingText.match(/\(([\d\s]+)\)/);
            const durationMatch = ratingText.match(/(\d+)\s*мин/);

            const date = cleanText(item.querySelector('.date') && item.querySelector('.date').textContent);
            const dateMatch = date.match(/^(\d{2})\.(\d{2})\.(\d{4}),?\s*(\d{2}):(\d{2})$/);

            return {
                kpId: Number(match[2] || 0) || null,
                type: match[1] || 'film',
                name: titleMatch ? titleMatch[1].trim() : title,
                nameEng: cleanText(item.querySelector('.nameEng') && item.querySelector('.nameEng').textContent),
                year: titleMatch ? titleMatch[2] : '',
                rating: readItemRating(item),
                kpRating: Number.isFinite(kpRating) ? kpRating : null,
                kpVotes: votesMatch ? Number(votesMatch[1].replace(/\s+/g, '')) : null,
                duration: durationMatch ? Number(durationMatch[1]) : null,
                ratedAt: dateMatch
                    ? `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}T${dateMatch[4]}:${dateMatch[5]}:00+03:00`
                    : '',
                ratedAtText: date,
                genres: [],
                directors: []
            };
        }).filter(item => item.kpId && item.name && item.rating);
    }

    function cleanList(values) {
        return (Array.isArray(values) ? values : [])
            .filter(value => value && !/^\d{4}$/.test(value));
    }

    function filmKey(item) {
        return item.kpId ? `kp:${item.kpId}` : `${String(item.name).toLowerCase()}|${item.year || ''}`;
    }

    // Формат payload'а совпадает с sync/data-files.js (films-data.js / снимок).
    function buildWatchlistPayload(films, meta = {}, options = {}) {
        const updatedAt = options.updatedAt ||
            (options.now instanceof Date ? options.now.toISOString() : new Date().toISOString());

        return {
            updatedAt,
            source: options.source || '',
            expectedTotal: Number.isFinite(meta.expectedTotal) ? meta.expectedTotal : films.length,
            complete: meta.complete !== false,
            films: films.map(item => {
                const { directorTruncated, genresTruncated, ...rest } = item;
                return {
                    ...rest,
                    genres: cleanList(rest.genres),
                    countries: cleanList(rest.countries)
                };
            })
        };
    }

    function sortRatingsForOutput(ratings) {
        return ratings.slice().sort((a, b) => {
            if (a.ratedAt === b.ratedAt) return b.kpId - a.kpId;
            return a.ratedAt < b.ratedAt ? 1 : -1;
        });
    }

    function buildRatingsPayload(ratings, options = {}) {
        const updatedAt = options.updatedAt ||
            (options.now instanceof Date ? options.now.toISOString() : new Date().toISOString());
        const ordered = sortRatingsForOutput(ratings);

        return {
            updatedAt,
            source: options.source || '',
            total: ordered.length,
            ratings: ordered
        };
    }

    return {
        ORIGIN,
        WATCHLIST_URL,
        COMPLETE_TOLERANCE,
        cleanText,
        buildPageUrl,
        readTotal,
        extractFilmDetails,
        findUserId,
        isAuthUrl,
        isCaptchaUrl,
        detectHasNextPage,
        detectPage,
        extractWatchlistPage,
        extractRatingsPage,
        cleanList,
        filmKey,
        buildWatchlistPayload,
        sortRatingsForOutput,
        buildRatingsPayload
    };
});

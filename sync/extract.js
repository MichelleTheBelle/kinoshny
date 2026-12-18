// Разбор HTML Кинопоиска: JSON-LD (жанры/режиссёры со страницы фильма),
// общее количество в списке и URL страницы. Без браузера — удобно тестировать.

function buildPageUrl(baseUrl, page, pageLimit, pageParam = 'limit') {
    const url = new URL(baseUrl);
    url.searchParams.set(pageParam, String(pageLimit));
    url.searchParams.set('page', String(page));
    return url.toString();
}

function readTotal(html) {
    const match = String(html || '').match(/class="pagesFromTo"[^>]*>[^<]*из\s+([\d\s]+)/i);
    if (!match) return null;

    const total = Number(match[1].replace(/\s+/g, ''));
    return Number.isFinite(total) ? total : null;
}

// Разбирает JSON-LD из HTML страницы фильма.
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

module.exports = { buildPageUrl, readTotal, extractFilmDetails };

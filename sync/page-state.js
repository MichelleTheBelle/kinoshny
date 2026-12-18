// Определение состояния страницы Кинопоиска/Яндекс ID.
// Нужен и setup.js, и update.js, чтобы не путать страницу авторизации
// с уже загруженным списком «Буду смотреть».

const AUTH_URL_PATTERN = /passport\.yandex|id\.yandex|showcaptcha|account\.kinopoisk\.ru\/auth/i;
const AUTH_TITLE_PATTERN = /авторизация|вход|войти/i;
const AUTH_TEXT_PATTERN = /введите код|войдите в аккаунт|войти в аккаунт|подтвердите, что вы не робот/i;
const WATCHLIST_TEXT_PATTERN = /буду смотреть|пока пусто|ничего не найдено|список пуст/i;

function safeHostname(url) {
    try {
        return new URL(url).hostname;
    } catch {
        return '';
    }
}

async function getPageState(page) {
    const url = page.url();

    const details = await page.evaluate(() => {
        const text = (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 3000);

        return {
            title: document.title || '',
            text,
            filmLinks: document.querySelectorAll('a[href*="/film/"], a[href*="/series/"]').length,
            hasAuthDom: !!document.querySelector('[class*="passp-"], .passp-page, form[action*="passport"]')
        };
    }).catch(() => ({ title: '', text: '', filmLinks: 0, hasAuthDom: false }));

    const host = safeHostname(url);
    const onKinopoisk = /(^|\.)kinopoisk\.ru$/i.test(host);

    const auth =
        AUTH_URL_PATTERN.test(url) ||
        details.hasAuthDom ||
        AUTH_TITLE_PATTERN.test(details.title) ||
        AUTH_TEXT_PATTERN.test(details.text.slice(0, 1000));

    const hasWatchlistMarkers = WATCHLIST_TEXT_PATTERN.test(details.text);

    return {
        url,
        host,
        onKinopoisk,
        auth,
        hasWatchlistMarkers,
        filmLinks: details.filmLinks,
        title: details.title
    };
}

async function isLoggedIn(page) {
    const state = await getPageState(page);

    return state.onKinopoisk &&
        !state.auth &&
        (state.filmLinks > 0 || state.hasWatchlistMarkers);
}

module.exports = { getPageState, isLoggedIn };

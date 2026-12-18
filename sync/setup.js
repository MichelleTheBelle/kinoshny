// Разовая настройка: открывает Edge с профилем sync/profile и ждёт, пока вы
// войдёте в Кинопоиск (включая подтверждение по пушу/коду Яндекса). После входа
// cookies сохраняются в профиле, и update.js сможет работать без вас.
//
// Запуск: двойной клик по sync\setup.cmd

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { getPageState } = require('./page-state');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

const WAIT_MINUTES = 15;

async function main() {
    const profileDir = path.resolve(__dirname, config.profileDir);
    fs.mkdirSync(profileDir, { recursive: true });

    const context = await chromium.launchPersistentContext(profileDir, {
        channel: 'msedge',
        headless: false,
        viewport: { width: 1400, height: 900 },
        locale: 'ru-RU',
        timezoneId: 'Europe/Moscow',
        args: ['--disable-blink-features=AutomationControlled', '--no-first-run']
    });

    await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    const page = context.pages()[0] || await context.newPage();

    console.log('Открываю Кинопоиск. Войдите в аккаунт в открывшемся окне Edge.');
    console.log('Если Яндекс просит код — подтвердите вход в приложении и дождитесь списка.');
    console.log(`Окно закроется само после входа (до ${WAIT_MINUTES} минут).`);

    try {
        await page.goto(config.watchlistUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });

        const deadline = Date.now() + WAIT_MINUTES * 60 * 1000;
        let lastNote = '';
        let loggedIn = false;
        let filmLinks = 0;

        while (Date.now() < deadline) {
            const state = await getPageState(page);

            if (state.onKinopoisk && !state.auth && (state.filmLinks > 0 || state.hasWatchlistMarkers)) {
                loggedIn = true;
                filmLinks = state.filmLinks;
                break;
            }

            const note = state.auth
                ? 'жду вход/подтверждение Яндекса'
                : `страница: ${state.host || 'загружается'}, ссылок: ${state.filmLinks}`;

            if (note !== lastNote) {
                console.log(`... ${note}`);
                lastNote = note;
            }

            await page.waitForTimeout(2500);
        }

        if (!loggedIn) {
            console.error(`Вход не обнаружен за ${WAIT_MINUTES} минут. Запустите setup.cmd ещё раз.`);
            process.exitCode = 1;
            return;
        }

        console.log(`Вход выполнен. Ссылок на фильмы на странице: ${filmLinks}.`);
        console.log('Профиль сохранён в sync/profile. Теперь работает update.cmd.');
    } finally {
        await context.close();
    }
}

main().catch(error => {
    console.error('Ошибка настройки:', error);
    process.exitCode = 1;
});

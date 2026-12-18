// Сбор личных оценок Кинопоиска.
// Открывает Edge с сохранённым профилем, проходит страницы
// https://www.kinopoisk.ru/user/<id>/votes/, пишет ../ratings-data.js
// и обновляет снимок ../kinoshny-snapshot.json (для телефона/другого браузера).
// Жанры и режиссёры дочитываются из JSON-LD
// страницы фильма и кэшируются в ratings-details-cache.json.
//
// Запуск вручную:  node ratings.js --headed
// Запуск по заданию: node ratings.js --headless
// Диагностика:      node ratings.js --headed --dump

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { getPageState } = require('./page-state');
const { buildPageUrl, readTotal, extractFilmDetails } = require('./extract');
const {
    readPreviousList,
    buildRatingsPayload,
    serializeDataScript,
    writeScriptFile,
    compareRatings
} = require('./data-files');
const { gotoWithRetry } = require('./navigation');
const { createLogger } = require('./logging');
const { showNotification } = require('./notify');
const { runAutoBackup } = require('./backup');
const { exportSnapshot } = require('./export-snapshot');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const ratingsConfig = config.ratings || {};
const args = new Set(process.argv.slice(2));

const headless = args.has('--headless') ? true : args.has('--headed') ? false : Boolean(config.headless);
const dump = args.has('--dump');
const noNotify = args.has('--no-notify');
const noBackup = args.has('--no-backup');

const pageLimit = ratingsConfig.pageLimit || 200;
const maxPages = ratingsConfig.maxPages || 40;
const pageDelay = ratingsConfig.pageDelayMs || 700;
const detailDelay = ratingsConfig.detailDelayMs ?? 200;
const enrichLimit = ratingsConfig.enrichLimit || 1500;
const baseUrl = ratingsConfig.url || 'https://www.kinopoisk.ru/mykp/votes/';
const outputFile = path.resolve(__dirname, ratingsConfig.output || '../ratings-data.js');

const logFile = path.join(__dirname, 'ratings-last-run.log');
const debugDir = path.join(__dirname, 'debug');
const log = createLogger(logFile);

async function extractVotesPage(page) {
    return page.evaluate(() => {
        const clean = value => (value || '').replace(/\s+/g, ' ').trim();
        const nodes = Array.from(document.querySelectorAll('.profileFilmsList .item'));

        return nodes.map(item => {
            const link = item.querySelector('.nameRus a');
            const href = link?.getAttribute('href') || '';
            const match = href.match(/\/(film|series)\/(\d+)/) || [];
            const title = clean(link?.textContent);
            const titleMatch = title.match(/^(.*?)\s*\((\d{4})\)\s*$/);

            const ratingNode = item.querySelector('.myVote');
            const rating = Number(clean(ratingNode?.textContent));

            const kpNode = item.querySelector('.rating b');
            const kpRating = Number.parseFloat(clean(kpNode?.textContent).replace(',', '.'));

            const ratingText = clean(item.querySelector('.rating')?.textContent);
            const votesMatch = ratingText.match(/\(([\d\s]+)\)/);
            const durationMatch = ratingText.match(/(\d+)\s*мин/);

            const date = clean(item.querySelector('.date')?.textContent);
            const dateMatch = date.match(/^(\d{2})\.(\d{2})\.(\d{4}),?\s*(\d{2}):(\d{2})$/);

            return {
                kpId: Number(match[2] || 0) || null,
                type: match[1] || 'film',
                name: titleMatch ? titleMatch[1].trim() : title,
                nameEng: clean(item.querySelector('.nameEng')?.textContent),
                year: titleMatch ? titleMatch[2] : '',
                rating: Number.isFinite(rating) && rating >= 1 && rating <= 10 ? rating : null,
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
    });
}

function readCache(name) {
    try {
        return JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8'));
    } catch {
        return {};
    }
}

function saveCache(name, cache) {
    try {
        fs.writeFileSync(path.join(__dirname, name), JSON.stringify(cache, null, 2), 'utf8');
    } catch {
        // кэш — не критично
    }
}

function detailKey(item) {
    return `${item.type}${item.kpId}`;
}

// Дочитывает жанры и режиссёров со страницы фильма. Одна загрузка заполняет
// оба поля, результаты кэшируются, поэтому повторные запуски почти не ходят в сеть.
async function enrichRatings(page, items) {
    const cache = readCache('ratings-details-cache.json');
    let cached = 0;

    for (const item of items) {
        const entry = cache[detailKey(item)];

        if (entry && entry.ok) {
            item.genres = Array.isArray(entry.genres) ? entry.genres.slice() : [];
            item.directors = Array.isArray(entry.directors) ? entry.directors.slice() : [];
            cached++;
        }
    }

    const pending = items.filter(item => !(cache[detailKey(item)] && cache[detailKey(item)].ok));
    const toFetch = pending.slice(0, enrichLimit);

    log(`Детали оценок: в кэше ${cached}, нужно дочитать ${pending.length}, в этот запуск ${toFetch.length}`);

    let fetched = 0;
    let failed = 0;

    for (const item of toFetch) {
        const url = `https://www.kinopoisk.ru/${item.type}/${item.kpId}/`;
        let details;

        try {
            const response = await page.context().request.get(url, { timeout: 45000 });

            if (!response.ok()) throw new Error(`HTTP ${response.status()}`);

            details = extractFilmDetails(await response.text());
        } catch {
            failed++;
            await page.waitForTimeout(detailDelay);
            continue;
        }

        // Пустая страница/капча — не кэшируем, повторим в следующий раз.
        if (!details.ok) {
            failed++;
            await page.waitForTimeout(detailDelay);
            continue;
        }

        fetched++;
        item.genres = details.genres;
        item.directors = details.directors;
        cache[detailKey(item)] = { ok: true, genres: details.genres, directors: details.directors };

        if (fetched % 50 === 0) {
            log(`Детали оценок: обработано ${fetched}/${toFetch.length}`);
            saveCache('ratings-details-cache.json', cache);
        }

        await page.waitForTimeout(detailDelay);
    }

    saveCache('ratings-details-cache.json', cache);
    log(`Детали оценок: дочитано ${fetched}, ошибок ${failed}, осталось ${Math.max(0, pending.length - toFetch.length)}`);
}

function writeOutput(ratings) {
    const payload = buildRatingsPayload(ratings, { source: baseUrl });
    const content = serializeDataScript('KINOPOISK_RATINGS', payload);

    return writeScriptFile(outputFile, content);
}

function readPreviousRatings() {
    return readPreviousList(outputFile, 'ratings');
}

function logChanges(report) {
    if (!report) {
        log('Сравнение оценок: прошлый ratings-data.js не найден — это первый запуск');
        return;
    }

    log(`Изменения оценок: добавлено ${report.added.length}, исчезло ${report.removed.length}, изменено ${report.changed.length}`);

    const added = report.added.slice(0, 10).map(item => `${item.name} (${item.year}) — ${item.rating}`);
    if (added.length) log(`Новые оценки: ${added.join('; ')}${report.added.length > added.length ? ' …' : ''}`);

    const changed = report.changed
        .filter(entry => entry.fields.rating)
        .slice(0, 10)
        .map(entry => `${entry.name}: ${entry.fields.rating.from} → ${entry.fields.rating.to}`);
    if (changed.length) log(`Изменены оценки: ${changed.join('; ')}`);

    const removed = report.removed.slice(0, 10).map(item => `${item.name} (${item.year})`);
    if (removed.length) log(`Удалены оценки: ${removed.join('; ')}${report.removed.length > removed.length ? ' …' : ''}`);
}

async function main() {
    const profileDir = path.resolve(__dirname, config.profileDir);
    fs.mkdirSync(profileDir, { recursive: true });

    log(`Оценки: старт (headless: ${headless})`);

    const context = await chromium.launchPersistentContext(profileDir, {
        channel: 'msedge',
        headless,
        viewport: { width: 1400, height: 900 },
        locale: 'ru-RU',
        timezoneId: 'Europe/Moscow',
        args: ['--disable-blink-features=AutomationControlled', '--no-first-run']
    });

    await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    if (config.blockImages !== false) {
        await context.route('**/*', route => {
            const type = route.request().resourceType();
            if (type === 'image' || type === 'media' || type === 'font') {
                route.abort();
            } else {
                route.continue();
            }
        });
    }

    const page = context.pages()[0] || await context.newPage();

    try {
        await gotoWithRetry(page, baseUrl, {
            attempts: 3,
            timeout: 90000,
            delayMs: 5000,
            log
        });
        await page.waitForTimeout(2500);

        const state = await getPageState(page);

        if (state.auth || !state.onKinopoisk) {
            log('Оценки: нужен вход в Кинопоиск. Запустите sync\\setup.cmd и войдите в аккаунт.');
            process.exitCode = 2;
            return;
        }

        // Личный адрес оценок: /user/<id>/votes/. Если редиректнуло на профиль,
        // ищем id в ссылках/скриптах страницы и пробуем ещё раз.
        if (!/\/user\/\d+\/votes/.test(page.url())) {
            let userId = (page.url().match(/\/user\/(\d+)/) || [])[1];

            if (!userId) {
                const html = await page.content();
                userId = (html.match(/"user_id"\s*:\s*(\d+)/) || [])[1]
                    || (html.match(/\/user\/(\d+)/) || [])[1];
            }

            if (!userId) {
                log('Оценки: не удалось определить id пользователя. Запустите sync\\setup.cmd.');
                process.exitCode = 3;
                return;
            }

            log(`Оценки: перехожу на /user/${userId}/votes/`);
            await gotoWithRetry(page, `https://www.kinopoisk.ru/user/${userId}/votes/`, {
                attempts: 3,
                timeout: 90000,
                delayMs: 5000,
                log
            });
            await page.waitForTimeout(2000);
        }

        const listUrl = page.url();
        log('Список оценок:', listUrl);

        const all = [];
        const seen = new Set();
        let total = null;

        for (let pageNumber = 1; pageNumber <= maxPages; pageNumber++) {
            const url = buildPageUrl(listUrl, pageNumber, pageLimit, 'perpage');

            await gotoWithRetry(page, url, {
                attempts: 3,
                timeout: 90000,
                delayMs: 5000,
                log: message => log(`Страница ${pageNumber}: ${message}`)
            });

            const hasList = await page.locator('.profileFilmsList').count() > 0;
            if (!hasList) {
                log('Не найдена разметка оценок (.profileFilmsList). Запустите с --dump и проверьте sync\\debug.');
                process.exitCode = 3;
                return;
            }

            await page.waitForSelector('.profileFilmsList .item', { timeout: 10000 }).catch(() => {});

            if (total === null) {
                total = readTotal(await page.content());
            }

            const items = await extractVotesPage(page);
            const pagesTotal = total ? Math.ceil(total / pageLimit) : '?';
            log(`Страница ${pageNumber}/${pagesTotal}: ${items.length}`);

            if (items.length === 0) break;

            for (const item of items) {
                if (seen.has(item.kpId)) continue;
                seen.add(item.kpId);
                all.push(item);
            }

            if (total && all.length >= total) break;
            if (!total && items.length < pageLimit) break;

            await page.waitForTimeout(pageDelay);
        }

        log(`Всего собрано оценок: ${all.length}${total ? ` из ${total}` : ''}`);

        if (total && all.length < total) {
            log(`Внимание: собрано ${all.length} из ${total}. Часть оценок не распознана — проверьте sync\\debug.`);
        }

        await enrichRatings(page, all);

        if (dump) {
            fs.mkdirSync(debugDir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            fs.writeFileSync(path.join(debugDir, `ratings-${stamp}.html`), await page.content(), 'utf8');
            fs.writeFileSync(path.join(debugDir, 'last-ratings.json'), JSON.stringify(all, null, 2), 'utf8');
            log('Дамп сохранён в sync\\debug');
        }

        if (all.length === 0) {
            log('Оценки не найдены или список пуст.');
            process.exitCode = 3;
            return;
        }

        const report = compareRatings(readPreviousRatings(), all);
        logChanges(report);

        const outputPath = writeOutput(all);
        log(`Записано ${all.length} оценок в ${outputPath}`);

        const withGenres = all.filter(item => Array.isArray(item.genres) && item.genres.length > 0).length;
        const withDirectors = all.filter(item => Array.isArray(item.directors) && item.directors.length > 0).length;
        log(`Заполнено: жанры ${withGenres}/${all.length}, режиссёры ${withDirectors}/${all.length}`);

        if (report) {
            try {
                fs.writeFileSync(path.join(__dirname, 'ratings-last-change.json'), JSON.stringify(report, null, 2), 'utf8');
            } catch {
                log('Не удалось сохранить ratings-last-change.json');
            }
        }

        // Снимок для телефона/другого браузера: оценки уже новые, список —
        // последний записанный (update.js обновит свою часть при своём запуске).
        try {
            const snapshot = exportSnapshot();
            if (snapshot.ok) {
                log(`Снимок обновлён: ${snapshot.path} (оценок ${snapshot.stats.ratings}${snapshot.stats.hasWatchlist ? `, фильмов ${snapshot.stats.films}` : ''})`);
            } else {
                log('Снимок не создан: пока нет данных.');
            }
        } catch (snapshotError) {
            log('Снимок не создан:', snapshotError.message);
        }

        if (!noBackup) {
            try {
                runAutoBackup();
            } catch (backupError) {
                log('Бэкап не создан:', backupError.message);
            }
        }
    } finally {
        await context.close();
    }
}

if (require.main === module) {
    main()
        .catch(error => {
            log('Ошибка:', error.stack || error.message);
            process.exitCode = 1;
        })
        .finally(() => {
            if (!process.exitCode || noNotify) return;

            const reason = process.exitCode === 2
                ? 'Нужен вход в Кинопоиск — запустите sync\\setup.cmd.'
                : `Код ${process.exitCode}. Подробности: sync\\ratings-last-run.log.`;

            showNotification('Киношный: оценки не обновились', `${reason} Данные в приложении остались прежними.`);
        });
}

module.exports = { compareRatings };

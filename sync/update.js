// Ежедневная синхронизация списка «Буду смотреть» с Кинопоиска.
// Открывает Edge с сохранённым профилем, проходит все страницы папки
// /mykp/folders/<id>/, перезаписывает ../films-data.js и обновляет снимок
// ../kinoshny-snapshot.json (его импортирует приложение на телефоне).
//
// Запуск вручную:  node update.js --headed
// Запуск по заданию: node update.js --headless
// Диагностика:      node update.js --headed --dump

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { getPageState } = require('./page-state');
const { gotoWithRetry } = require('./navigation');
const { createLogger } = require('./logging');
const { showNotification } = require('./notify');
const { buildPageUrl, readTotal, extractFilmDetails } = require('./extract');
const {
    readPreviousList,
    buildWatchlistPayload,
    serializeDataScript,
    writeScriptFile,
    filmKey,
    compareFilms
} = require('./data-files');
const { runAutoBackup } = require('./backup');
const { exportSnapshot } = require('./export-snapshot');

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const args = new Set(process.argv.slice(2));

const headless = args.has('--headless') ? true : args.has('--headed') ? false : Boolean(config.headless);
const dump = args.has('--dump');
const noNotify = args.has('--no-notify');
const noBackup = args.has('--no-backup');

const pageLimit = config.pageLimit || 200;
const maxPages = config.maxPages || 60;
const pageDelay = config.pageDelayMs || 700;
const maxItems = config.maxItems || 6000;

const logFile = path.join(__dirname, 'last-run.log');
const debugDir = path.join(__dirname, 'debug');
const log = createLogger(logFile);

async function extractListPage(page) {
    return page.evaluate(() => {
        const clean = value => (value || '').replace(/\s+/g, ' ').trim();
        const nodes = Array.from(document.querySelectorAll('#itemList li.item'));

        return nodes.map(li => {
            const link = li.querySelector('.name');
            const href = link?.getAttribute('href') || '';
            const match = href.match(/\/(film|series)\/(\d+)/);
            const infoText = clean(li.querySelector('.info')?.textContent);
            const kpText = clean(li.querySelector('.kpRating')?.textContent);
            const kpRatingMatch = kpText.match(/(\d+[.,]\d+)/);
            const kpRating = kpRatingMatch ? Number.parseFloat(kpRatingMatch[1].replace(',', '.')) : NaN;
            const kpVotesText = kpRatingMatch ? kpText.slice(kpRatingMatch.index + kpRatingMatch[0].length) : '';
            const kpVotes = kpVotesText ? Number(kpVotesText.replace(/\D/g, '')) : null;

            // Жанры в списке — единственный span целиком в скобках:
            // «(криминал, триллер, драма...)». Многоточие значит, что жанров больше.
            let genres = [];
            let genresTruncated = false;

            for (const span of li.querySelectorAll('.info > span')) {
                const text = clean(span.textContent);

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
                    .map(anchor => clean(anchor.getAttribute('title')))
                    .filter(Boolean)
            )];

            return {
                kpId: Number(li.getAttribute('data-id') || (match ? match[2] : 0)) || null,
                type: match ? match[1] : 'film',
                name: clean(link?.textContent),
                year: (infoText.match(/\((\d{4})\)/) || [])[1] || '',
                director: clean(li.querySelector('.info i a.lined')?.textContent),
                duration: (infoText.match(/(\d+)\s*мин/) || [])[1] || '',
                kpRating: Number.isFinite(kpRating) ? kpRating : null,
                kpVotes: Number.isFinite(kpVotes) ? kpVotes : null,
                genres,
                countries,
                // В списке Кинопоиск обрезает состав: «реж. Имя...».
                directorTruncated: /\.\.\.\s*$/.test(clean(li.querySelector('.info i')?.textContent)),
                genresTruncated
            };
        }).filter(item => item.name);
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

// Дочитывает полный состав режиссёров и жанры со страницы фильма (JSON-LD).
// Одна загрузка страницы заполняет оба поля. Результаты кэшируются, поэтому
// повторные запуски не дёргают те же страницы.
async function enrichDetails(page, items) {
    const directorCache = readCache('director-cache.json');
    const genreCache = readCache('genre-cache.json');

    const keyOf = item => `${item.type}${item.kpId}`;

    for (const item of items) {
        const key = keyOf(item);

        if (item.directorTruncated) {
            const cached = directorCache[key];

            if (Array.isArray(cached) && cached.length > 0) {
                item.director = cached.join(', ');
            }
        }

        if (item.genresTruncated) {
            const cached = genreCache[key];

            if (Array.isArray(cached) && cached.length > 0) {
                item.genres = cached.slice();
            }
        }
    }

    const needsDirector = item => item.directorTruncated && !(keyOf(item) in directorCache);
    const needsGenres = item => item.genresTruncated && !(keyOf(item) in genreCache);
    const pending = items.filter(item => needsDirector(item) || needsGenres(item));
    const limit = config.enrichLimit || 400;
    const toFetch = pending.slice(0, limit);

    if (toFetch.length === 0) {
        log('Детали: все карточки уже полные, дочитывать нечего');
        return;
    }

    log(`Детали: дочитываю ${toFetch.length} из ${pending.length} (уже полные: ${items.length - pending.length})`);

    const detailDelay = config.detailDelayMs ?? 200;
    let fetched = 0;
    let failed = 0;

    for (const item of toFetch) {
        const key = keyOf(item);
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

        // Страница без JSON-LD — скорее всего капча или заглушка. Не кэшируем,
        // чтобы повторить в следующий раз.
        if (!details.ok) {
            failed++;
            await page.waitForTimeout(detailDelay);
            continue;
        }

        fetched++;

        if (details.directors.length > 0) {
            item.director = details.directors.join(', ');
            directorCache[key] = details.directors;
        } else if (item.directorTruncated) {
            directorCache[key] = [];
        }

        if (details.genres.length > 0) {
            item.genres = details.genres;
            genreCache[key] = details.genres;
        } else if (item.genresTruncated) {
            genreCache[key] = [];
        }

        if (fetched % 25 === 0) {
            log(`Детали: обработано ${fetched}/${toFetch.length}`);

            // Сохраняем прогресс на случай прерывания задания.
            saveCache('director-cache.json', directorCache);
            saveCache('genre-cache.json', genreCache);
        }

        await page.waitForTimeout(detailDelay);
    }

    saveCache('director-cache.json', directorCache);
    saveCache('genre-cache.json', genreCache);

    log(`Детали: дочитано ${fetched}, ошибок ${failed}, осталось ${Math.max(0, pending.length - toFetch.length)}`);
}

function writeOutput(films, meta = {}) {
    const outputPath = path.resolve(__dirname, config.output);
    const payload = buildWatchlistPayload(films, meta, { source: config.watchlistUrl });
    const content = serializeDataScript('KINOPOISK_WATCHLIST', payload);

    return writeScriptFile(outputPath, content);
}

function readPreviousFilms(filePath) {
    return readPreviousList(filePath, 'films');
}

function logChanges(report) {
    if (!report) {
        log('Сравнение: прошлый films-data.js не найден — это первый запуск');
        return;
    }

    log(`Изменения: добавлено ${report.added.length}, исчезло ${report.removed.length}, изменено ${report.changed.length}`);

    const added = report.added.slice(0, 10).map(item => `${item.name} (${item.year})`);
    if (added.length) log(`Новые: ${added.join('; ')}${report.added.length > added.length ? ' …' : ''}`);

    const changed = report.changed.slice(0, 10).map(entry => `${entry.name}: ${Object.keys(entry.fields).join(', ')}`);
    if (changed.length) log(`Изменены: ${changed.join('; ')}${report.changed.length > changed.length ? ' …' : ''}`);

    const removed = report.removed.slice(0, 10).map(item => `${item.name} (${item.year})`);
    if (removed.length) log(`Исчезли из списка: ${removed.join('; ')}${report.removed.length > removed.length ? ' …' : ''}`);
}

async function main() {
    const profileDir = path.resolve(__dirname, config.profileDir);
    fs.mkdirSync(profileDir, { recursive: true });

    log(`Старт (headless: ${headless})`);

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

    let page = context.pages()[0] || await context.newPage();

    try {
        await gotoWithRetry(page, config.watchlistUrl, {
            attempts: 3,
            timeout: 90000,
            delayMs: 5000,
            log
        });
        await page.waitForTimeout(3000);

        const state = await getPageState(page);

        if (state.auth || !state.onKinopoisk) {
            log('Нужен вход в Кинопоиск. Запустите sync\\setup.cmd и войдите в аккаунт.');
            process.exitCode = 2;
            return;
        }

        const baseUrl = page.url();
        log('Список:', baseUrl);

        const all = [];
        const seen = new Set();
        let total = null;

        for (let pageNumber = 1; pageNumber <= maxPages; pageNumber++) {
            const url = buildPageUrl(baseUrl, pageNumber, pageLimit);

            await gotoWithRetry(page, url, {
                attempts: 3,
                timeout: 90000,
                delayMs: 5000,
                log: message => log(`Страница ${pageNumber}: ${message}`)
            });

            const hasList = await page.locator('#itemList').count() > 0;
            if (!hasList) {
                log('Не найдена разметка списка (#itemList). Запустите с --dump и проверьте sync\\debug.');
                process.exitCode = 3;
                return;
            }

            await page.waitForSelector('#itemList li.item', { timeout: 10000 }).catch(() => {});

            if (total === null) {
                total = readTotal(await page.content());
            }

            const items = await extractListPage(page);
            const pagesTotal = total ? Math.ceil(total / pageLimit) : '?';
            log(`Страница ${pageNumber}/${pagesTotal}: ${items.length}`);

            if (items.length === 0) break;

            for (const item of items) {
                const key = item.kpId ? `kp:${item.kpId}` : `${item.name.toLowerCase()}|${item.year}`;
                if (seen.has(key)) continue;
                seen.add(key);
                all.push(item);
                if (all.length >= maxItems) break;
            }

            if (all.length >= maxItems) break;
            if (total && pageNumber * pageLimit >= total) break;
            if (!total && items.length < pageLimit) break;

            await page.waitForTimeout(pageDelay);
        }

        log(`Всего собрано фильмов: ${all.length}`);

        if (total && all.length < total) {
            log(`Внимание: собрано ${all.length} из ${total}. Часть карточек не распознана — проверьте sync\\debug.`);
        }

        // Небольшое расхождение (1–2 карточки) Кинопоиск отдаёт регулярно:
        // это не повод запрещать удаление отсутствующих фильмов в приложении.
        const complete = !total || all.length >= total - 5;

        if (!complete) {
            log('Список неполный: удаление отсутствующих фильмов в приложении будет пропущено.');
        }

        await enrichDetails(page, all);

        if (dump) {
            fs.mkdirSync(debugDir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            fs.writeFileSync(path.join(debugDir, `watchlist-${stamp}.html`), await page.content(), 'utf8');
            fs.writeFileSync(path.join(debugDir, 'last-items.json'), JSON.stringify(all, null, 2), 'utf8');
            log('Дамп сохранён в sync\\debug');
        }

        if (all.length === 0) {
            log('Список пуст или не распознан.');
            process.exitCode = 3;
            return;
        }

        const outputFile = path.resolve(__dirname, config.output);
        const report = compareFilms(readPreviousFilms(outputFile), all);
        logChanges(report);

        const outputPath = writeOutput(all, { expectedTotal: total, complete, changes: report });
        log(`Записано ${all.length} фильмов в ${outputPath}`);

        if (report) {
            try {
                fs.writeFileSync(path.join(__dirname, 'last-change.json'), JSON.stringify(report, null, 2), 'utf8');
            } catch {
                log('Не удалось сохранить last-change.json');
            }
        }

        // Снимок для телефона/другого браузера: список уже новый, оценки —
        // последние записанные (ratings.js обновит свою часть при своём запуске).
        try {
            const snapshot = exportSnapshot();
            if (snapshot.ok) {
                log(`Снимок обновлён: ${snapshot.path} (фильмов ${snapshot.stats.films}${snapshot.stats.hasRatings ? `, оценок ${snapshot.stats.ratings}` : ''})`);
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
                : `Код ${process.exitCode}. Подробности: sync\\last-run.log.`;

            showNotification('Киношный: «Буду смотреть» не обновился', `${reason} Данные в приложении остались прежними.`);
        });
}

module.exports = { compareFilms, filmKey, readPreviousFilms, enrichDetails, extractFilmDetails };

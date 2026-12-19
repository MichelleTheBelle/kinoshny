// Логика сбора «Буду смотреть» и оценок с Кинопоиска.
// Не зависит от DOM/UI: всё внешнее (fetch, DOMParser, хранилище) передаётся
// через deps — поэтому движок можно тестировать в Node без браузера.
(function (root, factory) {
    const api = factory();

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoCollectorCore = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    const ORIGIN = 'https://www.kinopoisk.ru';
    const WATCHLIST_URL = ORIGIN + '/mykp/movies/';
    const COMPLETE_TOLERANCE = 5;
    const MAX_CONSECUTIVE_DETAIL_FAILURES = 5;

    const AUTH_MESSAGE = 'Вы не вошли в аккаунт Кинопоиска в этом браузере. Войдите на kinopoisk.ru и повторите сбор.';
    const CAPTCHA_MESSAGE = 'Кинопоиск просит подтвердить, что вы не робот. Откройте Кинопоиск, пройдите проверку и повторите сбор.';
    const NETWORK_MESSAGE = 'Не удалось открыть Кинопоиск. Проверьте подключение к интернету и войдите в аккаунт на kinopoisk.ru, затем повторите сбор.';

    function abortError() {
        const error = new Error('Сбор отменён');
        error.name = 'AbortError';
        return error;
    }

    function isAbortError(error) {
        return Boolean(error && error.name === 'AbortError');
    }

    function safeMessage(error) {
        return error && error.message ? String(error.message).split('\n')[0] : 'ошибка сети';
    }

    function detailKey(item) {
        return `${item.type || 'film'}${item.kpId}`;
    }

    // Запись кэша считается валидной только если она действительно содержит
    // данные: пустые массивы и пустые объекты не должны исключать фильм из pending.
    function isValidCachedList(value) {
        return Array.isArray(value) && value.length > 0;
    }

    function isValidRatingsDetails(entry) {
        return Boolean(
            entry
            && entry.ok === true
            && Array.isArray(entry.genres)
            && Array.isArray(entry.directors)
            && (entry.genres.length > 0 || entry.directors.length > 0)
        );
    }

    async function runCollection(options, deps) {
        if (!deps || typeof deps !== 'object') throw new TypeError('Нужны зависимости сборщика');

        const opts = Object.assign({
            mode: 'all',
            enrich: true,
            pageLimit: 200,
            ratingsPageLimit: 200,
            maxPages: 60,
            ratingsMaxPages: 60,
            maxItems: 6000,
            pageDelayMs: 700,
            detailDelayMs: 200,
            enrichLimit: 0,
            signal: null,
            shouldSkipEnrich: () => false
        }, options || {});

        const mode = opts.mode === 'watchlist' || opts.mode === 'ratings' ? opts.mode : 'all';
        const warnings = [];
        const fetchHtml = deps.fetchHtml;
        if (typeof fetchHtml !== 'function') throw new TypeError('Не передан deps.fetchHtml');

        const progress = (stage, message, current = null, total = null, extra = {}) => {
            if (typeof deps.onProgress !== 'function') return;
            try {
                deps.onProgress(Object.assign(
                    { stage, message, current, total },
                    extra,
                    { extra }
                ));
            } catch {
                // ошибки интерфейса не должны ломать сбор
            }
        };

        const sleep = ms => (typeof deps.sleep === 'function'
            ? deps.sleep(Math.max(0, Number(ms) || 0), opts.signal)
            : Promise.resolve());

        const checkAbort = () => {
            if (opts.signal && opts.signal.aborted) throw abortError();
        };

        const cancelledResult = () => ({
            ok: false,
            code: 'CANCELLED',
            cancelled: true,
            message: 'Сбор отменён.',
            warnings: warnings.slice()
        });

        const failure = (code, message, extra) => Object.assign({
            ok: false,
            code,
            message,
            warnings: warnings.slice()
        }, extra || {});

        // Если запрос завершился ошибкой уже после редиректа на страницу входа
        // или капчи (например, HTTP 403 от Яндекса), сообщаем AUTH/CAPTCHA,
        // а не общую сетевую ошибку.
        const failureFromErrorUrl = error => {
            const url = error && typeof error.url === 'string' ? error.url : '';
            if (!url) return null;
            if (typeof deps.isAuthUrl === 'function' && deps.isAuthUrl(url)) {
                return failure('AUTH', AUTH_MESSAGE);
            }
            if (typeof deps.isCaptchaUrl === 'function' && deps.isCaptchaUrl(url)) {
                return failure('CAPTCHA', CAPTCHA_MESSAGE);
            }
            return null;
        };

        const userAskedSkip = () => {
            try {
                return Boolean(typeof opts.shouldSkipEnrich === 'function' && opts.shouldSkipEnrich());
            } catch {
                return false;
            }
        };

        try {
            checkAbort();

            // ---------- 1. Проверка входа и определение пользователя ----------
            progress('prepare', 'Открываю Кинопоиск и проверяю вход…');

            let initial;
            try {
                initial = await fetchHtml(WATCHLIST_URL, {
                    signal: opts.signal,
                    attempts: 3,
                    retryDelayMs: 1500,
                    timeoutMs: 45000
                });
            } catch (error) {
                if (isAbortError(error) || (opts.signal && opts.signal.aborted)) return cancelledResult();
                const redirectFailure = failureFromErrorUrl(error);
                if (redirectFailure) return redirectFailure;
                return failure('NETWORK', NETWORK_MESSAGE, { detail: safeMessage(error) });
            }

            const baseUrl = initial.url || WATCHLIST_URL;
            const initialDoc = deps.parseHtml(initial.html);
            const initialInfo = deps.classify(initialDoc, baseUrl);

            if (initialInfo.captcha) return failure('CAPTCHA', CAPTCHA_MESSAGE);
            if (initialInfo.auth) return failure('AUTH', AUTH_MESSAGE);

            const userId = deps.findUserId(initial.html, baseUrl);
            let watchlistTotal = deps.readTotal(initial.html);

            const wantWatchlist = mode !== 'ratings';
            const wantRatings = mode !== 'watchlist';

            // ---------- 2. «Буду смотреть» ----------
            const watchlistItems = [];
            let watchlistComplete = false;
            let watchlistError = null;
            let watchlistEmpty = false;

            if (wantWatchlist) {
                const seen = new Set();
                let pagesFetched = 0;
                let hitLimit = false;
                let endedNaturally = false;
                let empty = false;

                if (initialInfo.emptyWatchlist && !initialInfo.hasWatchlistList) {
                    empty = true;
                    watchlistTotal = 0;
                }

                for (let page = 1; page <= opts.maxPages && !empty; page++) {
                    checkAbort();

                    const pageUrl = deps.buildPageUrl(baseUrl, page, opts.pageLimit, 'limit');
                    let res;

                    try {
                        res = await fetchHtml(pageUrl, {
                            signal: opts.signal,
                            attempts: 3,
                            retryDelayMs: 2000,
                            timeoutMs: 45000
                        });
                    } catch (error) {
                        if (isAbortError(error) || (opts.signal && opts.signal.aborted)) return cancelledResult();
                        const redirectFailure = failureFromErrorUrl(error);
                        if (redirectFailure) return Object.assign(redirectFailure, { detail: `watchlist page ${page}` });
                        watchlistError = `не удалось загрузить страницу ${page}: ${safeMessage(error)}`;
                        break;
                    }

                    const finalUrl = res.url || pageUrl;
                    const doc = deps.parseHtml(res.html);
                    const info = deps.classify(doc, finalUrl);

                    if (info.captcha) return failure('CAPTCHA', CAPTCHA_MESSAGE, { detail: `watchlist page ${page}` });
                    if (info.auth) return failure('AUTH', AUTH_MESSAGE, { detail: `watchlist page ${page}` });

                    if (!info.hasWatchlistList) {
                        if (page === 1 && info.emptyWatchlist) {
                            empty = true;
                            watchlistTotal = 0;
                            break;
                        }
                        watchlistError = 'не найдена разметка списка «Буду смотреть»: Кинопоиск изменил вёрстку или включил защиту';
                        break;
                    }

                    if (watchlistTotal === null) {
                        const total = deps.readTotal(res.html);
                        if (total !== null) watchlistTotal = total;
                    }

                    pagesFetched++;
                    const items = deps.extractWatchlist(doc);
                    const totalPages = watchlistTotal ? Math.ceil(watchlistTotal / opts.pageLimit) : null;
                    const displayTotal = totalPages ? Math.max(totalPages, page) : null;

                    if (items.length === 0) {
                        progress(
                            'watchlist',
                            `«Буду смотреть»: страница ${page}${displayTotal ? ` из ${displayTotal}` : ''}`,
                            page,
                            displayTotal,
                            { collected: watchlistItems.length, knownTotal: watchlistTotal }
                        );

                        if (watchlistTotal === null && page === 1 && info.emptyWatchlist) {
                            empty = true;
                            watchlistTotal = 0;
                        } else if (watchlistItems.length > 0 && info.hasNextPage === false) {
                            endedNaturally = true;
                        } else {
                            watchlistError = `не удалось распознать карточки на странице ${page}`;
                        }
                        break;
                    }

                    for (const item of items) {
                        const key = deps.filmKey(item);
                        if (key && seen.has(key)) continue;
                        if (key) seen.add(key);
                        watchlistItems.push(item);
                        if (watchlistItems.length >= opts.maxItems) {
                            hitLimit = true;
                            break;
                        }
                    }

                    progress(
                        'watchlist',
                        `«Буду смотреть»: страница ${page}${displayTotal ? ` из ${displayTotal}` : ''}`,
                        page,
                        displayTotal,
                        { collected: watchlistItems.length, knownTotal: watchlistTotal }
                    );

                    if (hitLimit) break;

                    if (watchlistTotal !== null) {
                        if (watchlistItems.length >= watchlistTotal) {
                            endedNaturally = true;
                            break;
                        }
                        if (page * opts.pageLimit >= watchlistTotal) {
                            endedNaturally = true;
                            break;
                        }
                    } else if (info.hasNextPage === false) {
                        // Явный признак последней страницы из пагинации.
                        endedNaturally = true;
                        break;
                    } else if (info.hasNextPage !== true && items.length < opts.pageLimit) {
                        // Короткая страница без подтверждения, что дальше страниц нет:
                        // останавливаемся, но список не считаем полным.
                        break;
                    }

                    if (page >= opts.maxPages) break;
                    await sleep(opts.pageDelayMs);
                }

                watchlistEmpty = empty;

                if (empty && !watchlistError) {
                    watchlistComplete = true;
                    if (watchlistTotal === null) watchlistTotal = 0;
                } else {
                    const enough = watchlistTotal !== null
                        ? watchlistItems.length >= watchlistTotal - COMPLETE_TOLERANCE
                        : true;
                    watchlistComplete = !watchlistError && endedNaturally && !hitLimit && enough;

                    if (watchlistItems.length === 0 && !watchlistError) {
                        watchlistError = 'список «Буду смотреть» пуст или не распознан';
                    }
                }

                const addPartialWarning = () => {
                    if (watchlistItems.length === 0) return;
                    warnings.push(
                        `Список «Буду смотреть» собран не полностью (${watchlistItems.length}` +
                        `${watchlistTotal !== null ? ` из ${watchlistTotal}` : ''}) — отсутствующие фильмы в приложении не будут удалены.`
                    );
                };

                if (watchlistError) {
                    warnings.push(`«Буду смотреть»: ${watchlistError}.`);
                    addPartialWarning();
                } else if (!watchlistComplete) {
                    addPartialWarning();
                }
            }

            const watchlistIncluded = watchlistItems.length > 0;

            // Пауза между разделами, чтобы не отправлять запросы к Кинопоиску вплотную.
            if (wantRatings && wantWatchlist && watchlistItems.length > 0) {
                await sleep(opts.pageDelayMs);
            }
            checkAbort();

            // ---------- 3. Оценки ----------
            const ratingsItems = [];
            let ratingsTotal = null;
            let ratingsComplete = false;
            let ratingsError = null;
            let ratingsEmpty = false;
            let ratingsIncluded = false;
            let ratingsSource = '';

            if (wantRatings) {
                if (!userId) {
                    ratingsError = 'не удалось определить ID пользователя Кинопоиска';
                } else {
                    ratingsSource = `${ORIGIN}/user/${userId}/votes/`;
                    const seenRatings = new Set();
                    let pagesFetched = 0;
                    let hitLimit = false;
                    let endedNaturally = false;

                    for (let page = 1; page <= opts.ratingsMaxPages; page++) {
                        checkAbort();

                        const pageUrl = deps.buildPageUrl(ratingsSource, page, opts.ratingsPageLimit, 'perpage');
                        let res;

                        try {
                            res = await fetchHtml(pageUrl, {
                                signal: opts.signal,
                                attempts: 3,
                                retryDelayMs: 2000,
                                timeoutMs: 45000
                            });
                        } catch (error) {
                            if (isAbortError(error) || (opts.signal && opts.signal.aborted)) return cancelledResult();
                            const redirectFailure = failureFromErrorUrl(error);
                            if (redirectFailure) return Object.assign(redirectFailure, { detail: `ratings page ${page}` });
                            ratingsError = `не удалось загрузить страницу ${page}: ${safeMessage(error)}`;
                            break;
                        }

                        const finalUrl = res.url || pageUrl;
                        const doc = deps.parseHtml(res.html);
                        const info = deps.classify(doc, finalUrl);

                        if (info.captcha) return failure('CAPTCHA', CAPTCHA_MESSAGE, { detail: `ratings page ${page}` });
                        if (info.auth) return failure('AUTH', AUTH_MESSAGE, { detail: `ratings page ${page}` });

                        if (!info.hasRatingsList) {
                            if (page === 1 && info.emptyRatings) {
                                ratingsEmpty = true;
                                ratingsTotal = 0;
                                break;
                            }
                            ratingsError = 'не найдена разметка списка оценок: Кинопоиск изменил вёрстку или включил защиту';
                            break;
                        }

                        if (ratingsTotal === null) {
                            const total = deps.readTotal(res.html);
                            if (total !== null) ratingsTotal = total;
                        }

                        pagesFetched++;
                        const items = deps.extractRatings(doc);
                        const totalPages = ratingsTotal ? Math.ceil(ratingsTotal / opts.ratingsPageLimit) : null;
                        const displayTotal = totalPages ? Math.max(totalPages, page) : null;

                        if (items.length === 0) {
                            progress(
                                'ratings',
                                `Оценки: страница ${page}${displayTotal ? ` из ${displayTotal}` : ''}`,
                                page,
                                displayTotal,
                                { collected: ratingsItems.length, knownTotal: ratingsTotal }
                            );

                            if (ratingsTotal === null && page === 1 && info.emptyRatings) {
                                ratingsEmpty = true;
                                ratingsTotal = 0;
                            } else if (ratingsItems.length > 0 && info.hasNextPage === false) {
                                endedNaturally = true;
                            } else {
                                ratingsError = `не удалось распознать оценки на странице ${page}`;
                            }
                            break;
                        }

                        for (const item of items) {
                            const key = item.kpId ? `kp:${item.kpId}` : `${String(item.name).toLowerCase()}|${item.year || ''}`;
                            if (seenRatings.has(key)) continue;
                            seenRatings.add(key);
                            ratingsItems.push(item);
                        }

                        progress(
                            'ratings',
                            `Оценки: страница ${page}${displayTotal ? ` из ${displayTotal}` : ''}`,
                            page,
                            displayTotal,
                            { collected: ratingsItems.length, knownTotal: ratingsTotal }
                        );

                        if (ratingsTotal !== null) {
                            if (ratingsItems.length >= ratingsTotal) {
                                endedNaturally = true;
                                break;
                            }
                            if (page * opts.ratingsPageLimit >= ratingsTotal) {
                                endedNaturally = true;
                                break;
                            }
                        } else if (info.hasNextPage === false) {
                            endedNaturally = true;
                            break;
                        } else if (info.hasNextPage !== true && items.length < opts.ratingsPageLimit) {
                            break;
                        }

                        if (page >= opts.ratingsMaxPages) break;
                        await sleep(opts.pageDelayMs);
                    }

                    if (ratingsEmpty && !ratingsError) {
                        ratingsComplete = true;
                        if (ratingsTotal === null) ratingsTotal = 0;
                    } else {
                        const enough = ratingsTotal !== null
                            ? ratingsItems.length >= ratingsTotal - COMPLETE_TOLERANCE
                            : true;
                        ratingsComplete = !ratingsError && endedNaturally && !hitLimit && enough;

                        if (ratingsItems.length === 0 && !ratingsError) {
                            ratingsError = 'оценки не найдены или не распознаны';
                        }
                    }
                }

                ratingsIncluded = ratingsItems.length > 0 && ratingsComplete;

                if (ratingsIncluded) {
                    // Всё собрано — раздел войдёт в снимок.
                } else if (ratingsItems.length > 0) {
                    warnings.push(
                        `Оценки собраны не полностью (${ratingsItems.length}` +
                        `${ratingsTotal !== null ? ` из ${ratingsTotal}` : ''}) — раздел «Оценки» не включён в снимок, ` +
                        'чтобы не потерять прежние оценки. Повторите сбор.'
                    );
                    if (ratingsError) warnings.push(`Оценки: ${ratingsError}.`);
                } else if (ratingsError) {
                    warnings.push(`Оценки: ${ratingsError}.`);
                }
            }

            checkAbort();

            // ---------- 4. Дочитывание жанров и режиссёров ----------
            const enrichStats = {
                enabled: opts.enrich !== false,
                watchlist: { needed: 0, processed: 0, succeeded: 0, failed: 0, skipped: 0, cached: 0 },
                ratings: { needed: 0, processed: 0, succeeded: 0, failed: 0, skipped: 0, cached: 0 }
            };
            let detailsSkipped = false;
            let detailsBlocked = false;

            if (opts.enrich !== false && (watchlistIncluded || ratingsIncluded)) {
                const loadCache = async name => {
                    try {
                        const value = typeof deps.getCache === 'function' ? await deps.getCache(name) : null;
                        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
                    } catch {
                        return {};
                    }
                };

                const sanitizeListCache = value => {
                    const result = {};
                    let changed = false;
                    if (!value || typeof value !== 'object' || Array.isArray(value)) {
                        return { value: result, changed };
                    }
                    for (const [key, entry] of Object.entries(value)) {
                        if (isValidCachedList(entry)) result[key] = entry.slice();
                        else changed = true;
                    }
                    return { value: result, changed };
                };
                const sanitizeRatingsCache = value => {
                    const result = {};
                    let changed = false;
                    if (!value || typeof value !== 'object' || Array.isArray(value)) {
                        return { value: result, changed };
                    }
                    for (const [key, entry] of Object.entries(value)) {
                        if (isValidRatingsDetails(entry)) {
                            result[key] = {
                                ok: true,
                                genres: entry.genres.slice(),
                                directors: entry.directors.slice()
                            };
                        } else {
                            changed = true;
                        }
                    }
                    return { value: result, changed };
                };

                const directorSanitized = sanitizeListCache(await loadCache('director'));
                const genreSanitized = sanitizeListCache(await loadCache('genre'));
                const ratingsSanitized = sanitizeRatingsCache(await loadCache('ratingsDetails'));
                const directorCache = directorSanitized.value;
                const genreCache = genreSanitized.value;
                const ratingsDetailsCache = ratingsSanitized.value;

                let cacheSaveFailed = false;
                const saveCache = async (name, value) => {
                    if (typeof deps.setCache !== 'function') return;
                    try {
                        await deps.setCache(name, value);
                    } catch {
                        if (!cacheSaveFailed) {
                            cacheSaveFailed = true;
                            warnings.push('Не удалось сохранить кэш деталей в браузере — при следующем сборе часть страниц придётся загрузить заново.');
                        }
                    }
                };

                // Заодно убираем из хранилища пустые legacy-записи, которые
                // раньше считались валидным кэшем и мешали дочитывать детали.
                if (watchlistIncluded) {
                    if (directorSanitized.changed) await saveCache('director', directorCache);
                    if (genreSanitized.changed) await saveCache('genre', genreCache);
                }
                if (ratingsIncluded && ratingsSanitized.changed) {
                    await saveCache('ratingsDetails', ratingsDetailsCache);
                }

                let skipWarningAdded = false;
                let blockedWarningAdded = false;

                const shouldStopDetails = () => detailsSkipped || detailsBlocked;

                const noteSkip = () => {
                    if (detailsSkipped && !skipWarningAdded) {
                        skipWarningAdded = true;
                        warnings.push('Дочитывание деталей пропущено — жанры и режиссёры могут быть неполными.');
                    }
                    if (detailsBlocked && !blockedWarningAdded) {
                        blockedWarningAdded = true;
                        warnings.push('Кинопоиск перестал отдавать страницы фильмов (возможно, капча или ограничение) — часть жанров и режиссёров не дочитана. Повторите сбор позже.');
                    }
                };

                const markUserSkip = () => {
                    if (userAskedSkip() && !detailsBlocked) detailsSkipped = true;
                };

                // Жанры и режиссёры для «Буду смотреть».
                if (watchlistIncluded) {
                    const stats = enrichStats.watchlist;

                    for (const item of watchlistItems) {
                        const key = detailKey(item);
                        if (item.directorTruncated) {
                            const cached = directorCache[key];
                            if (isValidCachedList(cached)) {
                                item.director = cached.join(', ');
                                stats.cached++;
                            }
                        }
                        if (item.genresTruncated) {
                            const cached = genreCache[key];
                            if (isValidCachedList(cached)) {
                                item.genres = cached.slice();
                                stats.cached++;
                            }
                        }
                    }

                    const pending = watchlistItems.filter(item => item.kpId && (
                        (item.directorTruncated && !isValidCachedList(directorCache[detailKey(item)])) ||
                        (item.genresTruncated && !isValidCachedList(genreCache[detailKey(item)]))
                    ));
                    stats.needed = pending.length;

                    if (pending.length === 0) {
                        progress('enrich-watchlist', 'Жанры и режиссёры «Буду смотреть» уже в кэше', 0, 0);
                    } else {
                        const limitCount = opts.enrichLimit > 0 ? Math.min(pending.length, opts.enrichLimit) : pending.length;
                        let processed = 0;
                        let consecutiveFailed = 0;

                        progress(
                            'enrich-watchlist',
                            `Дочитываю режиссёров и жанры «Буду смотреть»: 0 из ${limitCount}`,
                            0,
                            limitCount
                        );

                        for (let index = 0; index < limitCount; index++) {
                            checkAbort();

                            if (shouldStopDetails() || userAskedSkip()) {
                                markUserSkip();
                                stats.skipped = pending.length - index;
                                noteSkip();
                                break;
                            }

                            const item = pending[index];
                            const key = detailKey(item);
                            const url = `${ORIGIN}/${item.type || 'film'}/${item.kpId}/`;
                            let details = { ok: false, directors: [], genres: [] };

                            try {
                                const res = await fetchHtml(url, {
                                    signal: opts.signal,
                                    attempts: 2,
                                    retryDelayMs: 1000,
                                    timeoutMs: 45000
                                });
                                details = deps.extractFilmDetails(res.html);
                            } catch (error) {
                                if (isAbortError(error) || (opts.signal && opts.signal.aborted)) return cancelledResult();
                                details = { ok: false, directors: [], genres: [] };
                            }

                            processed++;
                            stats.processed = processed;

                            if (details && details.ok) {
                                consecutiveFailed = 0;
                                stats.succeeded++;

                                if (details.directors.length > 0) {
                                    item.director = details.directors.join(', ');
                                    directorCache[key] = details.directors.slice();
                                } else if (item.directorTruncated) {
                                    delete directorCache[key];
                                }

                                if (details.genres.length > 0) {
                                    item.genres = details.genres.slice();
                                    genreCache[key] = details.genres.slice();
                                } else if (item.genresTruncated) {
                                    delete genreCache[key];
                                }
                            } else {
                                consecutiveFailed++;
                                stats.failed++;

                                if (consecutiveFailed >= MAX_CONSECUTIVE_DETAIL_FAILURES) {
                                    detailsBlocked = true;
                                    stats.skipped = pending.length - index - 1;
                                    noteSkip();
                                }
                            }

                            progress(
                                'enrich-watchlist',
                                `Дочитываю режиссёров и жанры «Буду смотреть»: ${processed} из ${limitCount}`,
                                processed,
                                limitCount,
                                { succeeded: stats.succeeded, failed: stats.failed }
                            );

                            if ((index + 1) % 25 === 0) {
                                await saveCache('director', directorCache);
                                await saveCache('genre', genreCache);
                            }

                            if (shouldStopDetails()) break;
                            if (index + 1 < limitCount) await sleep(opts.detailDelayMs);
                        }

                        if (pending.length > limitCount && !shouldStopDetails()) {
                            stats.skipped = pending.length - limitCount;
                        }

                        await saveCache('director', directorCache);
                        await saveCache('genre', genreCache);
                    }
                }

                // Жанры и режиссёры для оценок.
                if (ratingsIncluded) {
                    const stats = enrichStats.ratings;

                    for (const item of ratingsItems) {
                        const entry = ratingsDetailsCache[detailKey(item)];
                        if (isValidRatingsDetails(entry)) {
                            item.genres = entry.genres.slice();
                            item.directors = entry.directors.slice();
                            stats.cached++;
                        }
                    }

                    const pending = ratingsItems.filter(item => {
                        const entry = ratingsDetailsCache[detailKey(item)];
                        return !isValidRatingsDetails(entry);
                    });
                    stats.needed = pending.length;

                    if (pending.length === 0) {
                        progress('enrich-ratings', 'Жанры и режиссёры оценок уже в кэше', 0, 0);
                    } else if (shouldStopDetails() || userAskedSkip()) {
                        markUserSkip();
                        stats.skipped = pending.length;
                        noteSkip();
                        await saveCache('ratingsDetails', ratingsDetailsCache);
                    } else {
                        const limitCount = opts.enrichLimit > 0 ? Math.min(pending.length, opts.enrichLimit) : pending.length;
                        let processed = 0;
                        let consecutiveFailed = 0;

                        progress(
                            'enrich-ratings',
                            `Дочитываю жанры и режиссёров оценок: 0 из ${limitCount}`,
                            0,
                            limitCount
                        );

                        for (let index = 0; index < limitCount; index++) {
                            checkAbort();

                            if (shouldStopDetails() || userAskedSkip()) {
                                markUserSkip();
                                stats.skipped = pending.length - index;
                                noteSkip();
                                break;
                            }

                            const item = pending[index];
                            const key = detailKey(item);
                            const url = `${ORIGIN}/${item.type || 'film'}/${item.kpId}/`;
                            let details = { ok: false, directors: [], genres: [] };

                            try {
                                const res = await fetchHtml(url, {
                                    signal: opts.signal,
                                    attempts: 2,
                                    retryDelayMs: 1000,
                                    timeoutMs: 45000
                                });
                                details = deps.extractFilmDetails(res.html);
                            } catch (error) {
                                if (isAbortError(error) || (opts.signal && opts.signal.aborted)) return cancelledResult();
                                details = { ok: false, directors: [], genres: [] };
                            }

                            processed++;
                            stats.processed = processed;

                            if (details && details.ok) {
                                consecutiveFailed = 0;
                                stats.succeeded++;
                                item.genres = details.genres.slice();
                                item.directors = details.directors.slice();
                                if (details.genres.length > 0 || details.directors.length > 0) {
                                    ratingsDetailsCache[key] = {
                                        ok: true,
                                        genres: details.genres.slice(),
                                        directors: details.directors.slice()
                                    };
                                } else {
                                    delete ratingsDetailsCache[key];
                                }
                            } else {
                                consecutiveFailed++;
                                stats.failed++;

                                if (consecutiveFailed >= MAX_CONSECUTIVE_DETAIL_FAILURES) {
                                    detailsBlocked = true;
                                    stats.skipped = pending.length - index - 1;
                                    noteSkip();
                                }
                            }

                            progress(
                                'enrich-ratings',
                                `Дочитываю жанры и режиссёров оценок: ${processed} из ${limitCount}`,
                                processed,
                                limitCount,
                                { succeeded: stats.succeeded, failed: stats.failed }
                            );

                            if ((index + 1) % 25 === 0) {
                                await saveCache('ratingsDetails', ratingsDetailsCache);
                            }

                            if (shouldStopDetails()) break;
                            if (index + 1 < limitCount) await sleep(opts.detailDelayMs);
                        }

                        if (pending.length > limitCount && !shouldStopDetails()) {
                            stats.skipped = pending.length - limitCount;
                        }

                        await saveCache('ratingsDetails', ratingsDetailsCache);
                    }
                }
            }

            checkAbort();

            // ---------- 5. Сборка снимка ----------
            const now = new Date(typeof deps.now === 'function' ? deps.now() : Date.now());
            const updatedAt = now.toISOString();

            let watchlistPayload = null;
            if (watchlistItems.length > 0) {
                let expectedTotal = watchlistTotal !== null && watchlistTotal >= watchlistItems.length
                    ? watchlistTotal
                    : watchlistItems.length;

                // Нормализация снимка считает список полным, если записей не меньше
                // expectedTotal - 5. Для неполного списка без известного общего
                // количества поднимаем expectedTotal, чтобы complete не потерялся.
                if (!watchlistComplete && watchlistItems.length >= expectedTotal - COMPLETE_TOLERANCE) {
                    expectedTotal = watchlistItems.length + COMPLETE_TOLERANCE + 1;
                }

                watchlistPayload = deps.buildWatchlistPayload(
                    watchlistItems,
                    { expectedTotal, complete: watchlistComplete },
                    { source: baseUrl, updatedAt }
                );
            }

            const ratingsPayload = ratingsIncluded
                ? deps.buildRatingsPayload(ratingsItems, { source: ratingsSource, updatedAt })
                : null;

            const snapshot = deps.buildSnapshot({
                watchlist: watchlistPayload,
                ratings: ratingsPayload,
                source: 'extension',
                now
            });

            if (!snapshot) {
                let reason = warnings[0] || '';
                if (!reason) {
                    if (mode === 'watchlist') reason = watchlistEmpty ? 'список «Буду смотреть» пуст' : 'список «Буду смотреть» не собран';
                    else if (mode === 'ratings') reason = ratingsEmpty ? 'оценок пока нет' : 'оценки не собраны';
                    else reason = 'список «Буду смотреть» и оценки пусты';
                }
                if (!/[.!?]$/.test(reason)) reason += '.';
                return failure('NO_DATA', `Не удалось собрать данные для снимка: ${reason}`);
            }

            const snapshotStats = deps.snapshotStats(snapshot);
            const json = JSON.stringify(snapshot, null, 2);

            progress('done', 'Снимок готов', 1, 1, { stats: snapshotStats });

            return {
                ok: true,
                snapshot,
                json,
                stats: {
                    hasWatchlist: snapshotStats.hasWatchlist,
                    hasRatings: snapshotStats.hasRatings,
                    films: snapshotStats.films,
                    ratings: snapshotStats.ratings,
                    complete: snapshotStats.complete,
                    watchlistTotal,
                    watchlistComplete,
                    ratingsTotal,
                    ratingsComplete,
                    ratingsIncluded,
                    ratingsSkipped: ratingsItems.length > 0 && !ratingsIncluded,
                    ratingsEmpty,
                    watchlistEmpty,
                    enrichEnabled: opts.enrich !== false,
                    detailsSkipped,
                    detailsBlocked
                },
                warnings: warnings.slice(),
                watchlist: {
                    included: watchlistIncluded,
                    collected: watchlistItems.length,
                    total: watchlistTotal,
                    complete: watchlistComplete,
                    error: watchlistError
                },
                ratings: {
                    included: ratingsIncluded,
                    collected: ratingsItems.length,
                    total: ratingsTotal,
                    complete: ratingsComplete,
                    error: ratingsError
                },
                enrich: enrichStats
            };
        } catch (error) {
            if (isAbortError(error) || (opts.signal && opts.signal.aborted)) return cancelledResult();
            throw error;
        }
    }

    return { runCollection, ORIGIN, WATCHLIST_URL, COMPLETE_TOLERANCE, MAX_CONSECUTIVE_DETAIL_FAILURES };
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');

const siteSnapshot = require('../site/logic/snapshot.js');
const snapshot = require('../extension/lib/snapshot.js');
const kp = require('../extension/lib/kinopoisk.js');
const net = require('../extension/lib/net.js');
const core = require('../extension/lib/collector-core.js');
const storageModule = require('../extension/lib/storage.js');
const browserDeps = require('../extension/lib/browser-deps.js');

const NOW_MS = Date.parse('2026-06-01T10:00:00.000Z');
const WATCH_BASE = 'https://www.kinopoisk.ru/mykp/folders/42/';
const DETAILS_OK = (directors, genres) => ({ details: { ok: true, directors, genres } });

function listFiles(dir) {
    const result = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) result.push(...listFiles(full));
        else result.push(full);
    }
    return result;
}

function readPngSize(file) {
    const buffer = fs.readFileSync(file);
    const signature = buffer.subarray(0, 8).toString('hex');
    assert.equal(signature, '89504e470d0a1a0a', `${file}: не PNG`);
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

// ---------------------------------------------------------------------------
// Манифест, файлы, безопасность
// ---------------------------------------------------------------------------

test('манифест расширения: MV3, минимум разрешений, только хосты Кинопоиска и входа Яндекса', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));

    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.action.default_popup, 'popup.html');
    assert.equal(manifest.background.service_worker, 'background.js');
    assert.deepEqual([...manifest.permissions].sort(), ['storage', 'unlimitedStorage']);
    assert.deepEqual(manifest.host_permissions, [
        'https://www.kinopoisk.ru/*',
        'https://kinopoisk.ru/*',
        'https://account.kinopoisk.ru/*',
        'https://passport.yandex.ru/*',
        'https://id.yandex.ru/*'
    ]);

    assert.equal(manifest.content_scripts, undefined);
    assert.equal(manifest.web_accessible_resources, undefined);
    assert.equal(manifest.externally_connectable, undefined);
    assert.equal(manifest.oauth2, undefined);
    assert.equal(manifest.update_url, undefined);
    assert.equal(manifest.devtools_page, undefined);
    assert.equal(manifest.chrome_url_overrides, undefined);
});

test('иконки расширения существуют и совпадают по размерам с манифестом', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));

    for (const [size, rel] of Object.entries(manifest.icons)) {
        const file = path.join(EXT, rel);
        assert.ok(fs.existsSync(file), `нет иконки ${rel}`);
        const dimensions = readPngSize(file);
        assert.equal(dimensions.width, Number(size), `${rel}: ширина`);
        assert.equal(dimensions.height, Number(size), `${rel}: высота`);
        assert.equal(manifest.action.default_icon[size], rel);
    }

    assert.equal(Object.keys(manifest.icons).length, 4);
});

test('страницы расширения подключают только существующие файлы и не содержат inline-скриптов', () => {
    for (const file of ['popup.html', 'collector.html']) {
        const html = fs.readFileSync(path.join(EXT, file), 'utf8');

        assert.equal(/<script(?![^>]*\bsrc\s*=)[^>]*>/i.test(html), false, `${file}: inline script`);
        assert.equal(/\son[a-z]+\s*=/i.test(html), false, `${file}: inline обработчик`);
        assert.equal(/javascript:/i.test(html), false, `${file}: javascript: ссылка`);

        const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]);
        const local = refs.filter(ref => !/^(https?:|#|data:)/.test(ref));
        assert.ok(local.length >= 3, `${file}: мало локальных ссылок`);

        for (const ref of local) {
            assert.ok(fs.existsSync(path.join(EXT, ref)), `${file}: не найден ${ref}`);
        }
    }

    const collector = fs.readFileSync(path.join(EXT, 'collector.html'), 'utf8');
    for (const script of ['lib/snapshot.js', 'lib/net.js', 'lib/kinopoisk.js', 'lib/storage.js', 'lib/browser-deps.js', 'lib/collector-core.js', 'lib/download.js', 'collector.js']) {
        assert.ok(collector.includes(`<script src="${script}"></script>`), `collector.html: нет ${script}`);
    }

    const popup = fs.readFileSync(path.join(EXT, 'popup.html'), 'utf8');
    for (const script of ['lib/snapshot.js', 'lib/storage.js', 'lib/download.js', 'popup.js']) {
        assert.ok(popup.includes(`<script src="${script}"></script>`), `popup.html: нет ${script}`);
    }
});

test('в extension/ нет личных данных и посторонних адресов', () => {
    const files = listFiles(EXT).map(file => path.relative(EXT, file).replace(/\\/g, '/'));
    const required = [
        'manifest.json', 'background.js',
        'popup.html', 'popup.css', 'popup.js',
        'collector.html', 'collector.css', 'collector.js',
        'lib/snapshot.js', 'lib/net.js', 'lib/kinopoisk.js', 'lib/storage.js',
        'lib/browser-deps.js', 'lib/collector-core.js', 'lib/download.js',
        'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png'
    ];

    for (const file of required) {
        assert.ok(files.includes(file), `в extension/ нет ${file}`);
    }

    assert.deepEqual(files.filter(file => file.endsWith('.json')), ['manifest.json']);
    assert.equal(files.some(file => /(snapshot|films-data|ratings-data|config|cookies)/i.test(file) && file !== 'lib/snapshot.js'), false);

    const allowedOrigins = new Set([
        'https://www.kinopoisk.ru',
        'https://kinopoisk.ru',
        'https://account.kinopoisk.ru',
        'https://passport.yandex.ru',
        'https://id.yandex.ru',
        'https://michellethebelle.github.io'
    ]);

    for (const rel of files) {
        if (!/\.(js|json|html|css)$/.test(rel)) continue;
        const text = fs.readFileSync(path.join(EXT, rel), 'utf8');

        assert.equal(/\/user\/\d{5,}\//.test(text), false, `${rel}: захардкоженный id пользователя`);
        assert.equal(/\/mykp\/folders\/\d+\//.test(text), false, `${rel}: захардкоженный id папки`);
        assert.equal(/\beval\s*\(/.test(text), false, `${rel}: eval`);
        assert.equal(/new\s+Function\b/.test(text), false, `${rel}: new Function`);
        assert.equal(/http:\/\//.test(text), false, `${rel}: http://`);

        for (const raw of text.match(/https?:\/\/[^\s"'<>`)]+/g) || []) {
            const url = new URL(raw);
            assert.ok(allowedOrigins.has(url.origin), `${rel}: посторонний адрес ${raw}`);

            if (url.origin === 'https://michellethebelle.github.io') {
                assert.ok(url.pathname.startsWith('/kinoshny/'), `${rel}: ссылка не на сайт проекта ${raw}`);
            }
        }
    }
});

test('расширение не использует запрещённые API и сетевые обходы', () => {
    const jsFiles = listFiles(EXT).filter(file => file.endsWith('.js'));

    for (const file of jsFiles) {
        const text = fs.readFileSync(file, 'utf8');
        const rel = path.relative(EXT, file);

        assert.equal(/XMLHttpRequest|WebSocket|EventSource|sendBeacon/.test(text), false, `${rel}: сторонний сетевой API`);
        assert.equal(/google-analytics|gtag\(|metrika|mc\.yandex|sentry|mixpanel/.test(text), false, `${rel}: аналитика`);
        assert.equal(/chrome\.cookies|document\.cookie/.test(text), false, `${rel}: работа с cookie напрямую`);
    }

    const manifest = fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8');
    for (const forbidden of ['cookies', 'tabs', 'downloads', 'webRequest', 'scripting', 'activeTab']) {
        assert.equal(new RegExp(`"${forbidden}"`).test(manifest), false, `лишнее разрешение ${forbidden}`);
    }
});

test('extension/lib/snapshot.js — точная копия site/logic/snapshot.js', () => {
    const extText = fs.readFileSync(path.join(EXT, 'lib', 'snapshot.js'), 'utf8');
    const siteText = fs.readFileSync(path.join(ROOT, 'site', 'logic', 'snapshot.js'), 'utf8');

    assert.equal(extText, siteText);
    assert.deepEqual(Object.keys(snapshot).sort(), Object.keys(siteSnapshot).sort());
});

test('.gitignore защищает снимок, профиль, конфиг и кэши от публикации', () => {
    const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');

    for (const pattern of ['kinoshny-snapshot.json', 'sync/profile/', 'sync/config.json', 'sync/*-cache.json']) {
        assert.ok(gitignore.includes(pattern), `.gitignore: нет ${pattern}`);
    }
});

// ---------------------------------------------------------------------------
// Разбор Кинопоиска (чистые функции)
// ---------------------------------------------------------------------------

test('buildPageUrl собирает адрес страницы с limit/perpage и page', () => {
    const watch = new URL(kp.buildPageUrl(WATCH_BASE, 3, 200, 'limit'));
    assert.equal(watch.origin + watch.pathname, WATCH_BASE);
    assert.equal(watch.searchParams.get('limit'), '200');
    assert.equal(watch.searchParams.get('page'), '3');

    const ratings = new URL(kp.buildPageUrl('https://www.kinopoisk.ru/user/987/votes/', 2, 200, 'perpage'));
    assert.equal(ratings.pathname, '/user/987/votes/');
    assert.equal(ratings.searchParams.get('perpage'), '200');
    assert.equal(ratings.searchParams.get('page'), '2');

    const withQuery = new URL(kp.buildPageUrl(WATCH_BASE + '?a=1', 5, 50, 'limit'));
    assert.equal(withQuery.searchParams.get('a'), '1');
    assert.equal(withQuery.searchParams.get('limit'), '50');
    assert.equal(withQuery.searchParams.get('page'), '5');
});

test('readTotal понимает «из» с пробелами и &nbsp;', () => {
    assert.equal(kp.readTotal('<div class="pagesFromTo">1&nbsp;—&nbsp;200 из 4 004</div>'), 4004);
    assert.equal(kp.readTotal('<div class="pagesFromTo" title="x">201—400 из 1082</div>'), 1082);
    assert.equal(kp.readTotal('<div class="pagesFromTo">1—25 из 7</div>'), 7);
    assert.equal(kp.readTotal('<div class="other">1 из 5</div>'), null);
    assert.equal(kp.readTotal(''), null);
    assert.equal(kp.readTotal(null), null);
});

test('findUserId извлекает id пользователя из HTML и URL, но не хардкодит его', () => {
    assert.equal(kp.findUserId('<script>window.__DATA__ = {"user_id":987654,"x":1}</script>'), '987654');
    assert.equal(kp.findUserId('{"user_id":"987654"}'), '987654');
    assert.equal(kp.findUserId('{"userId":123456}'), '123456');
    assert.equal(kp.findUserId('<div data-user-id="55555"></div>'), '55555');
    assert.equal(kp.findUserId('<a href="/user/321/votes/">оценки</a>'), '321');
    assert.equal(kp.findUserId('', 'https://www.kinopoisk.ru/user/777/votes/'), '777');
    assert.equal(kp.findUserId('<script>{"user_id":0}</script>', 'https://www.kinopoisk.ru/user/777/'), '777');
    assert.equal(kp.findUserId('<div>без идентификатора</div>', WATCH_BASE), '');
    assert.equal(kp.findUserId('', ''), '');
});

test('isAuthUrl/isCaptchaUrl распознают адреса входа и проверки', () => {
    assert.equal(kp.isAuthUrl('https://passport.yandex.ru/auth?retpath=x'), true);
    assert.equal(kp.isAuthUrl('https://id.yandex.ru/auth?retpath=x'), true);
    assert.equal(kp.isAuthUrl('https://account.kinopoisk.ru/auth/login'), true);
    assert.equal(kp.isAuthUrl('https://www.kinopoisk.ru/auth/login'), true);
    assert.equal(kp.isAuthUrl('https://www.kinopoisk.ru/mykp/folders/42/'), false);
    assert.equal(kp.isCaptchaUrl('https://www.kinopoisk.ru/showcaptcha?retpath=x'), true);
    assert.equal(kp.isCaptchaUrl('https://www.kinopoisk.ru/smartcaptcha/check'), true);
    assert.equal(kp.isCaptchaUrl(WATCH_BASE), false);
});

function fakeDoc({ title = '', text = '', selectors = {} } = {}) {
    return {
        title,
        body: {
            cloneNode: () => ({
                querySelectorAll: () => [],
                textContent: text
            })
        },
        querySelector: selector => (selectors[selector] ? {} : null)
    };
}

test('detectPage определяет обычную страницу, вход, капчу и пустые списки', () => {
    const normal = kp.detectPage(
        fakeDoc({ selectors: { '#itemList': true } }),
        WATCH_BASE
    );
    assert.equal(normal.auth, false);
    assert.equal(normal.captcha, false);
    assert.equal(normal.hasWatchlistList, true);
    assert.equal(normal.hasRatingsList, false);
    assert.equal(normal.emptyWatchlist, false);

    const ratings = kp.detectPage(
        fakeDoc({ selectors: { '.profileFilmsList': true } }),
        'https://www.kinopoisk.ru/user/987/votes/'
    );
    assert.equal(ratings.hasRatingsList, true);
    assert.equal(ratings.hasWatchlistList, false);

    const authByTitle = kp.detectPage(fakeDoc({ title: 'Авторизация' }), WATCH_BASE);
    assert.equal(authByTitle.auth, true);

    const authByText = kp.detectPage(fakeDoc({ text: 'Пожалуйста, войдите в аккаунт' }), WATCH_BASE);
    assert.equal(authByText.auth, true);

    const authByUrl = kp.detectPage(fakeDoc(), 'https://passport.yandex.ru/auth');
    assert.equal(authByUrl.auth, true);

    const captchaByText = kp.detectPage(fakeDoc({ text: 'Подтвердите, что вы не робот' }), WATCH_BASE);
    assert.equal(captchaByText.captcha, true);

    const captchaByDom = kp.detectPage(
        fakeDoc({
            selectors: {
                '.SmartCaptcha, .smart-captcha, [id*="captcha"], [class*="captcha"], iframe[src*="captcha"]': true
            }
        }),
        WATCH_BASE
    );
    assert.equal(captchaByDom.captcha, true);

    const emptyWatch = kp.detectPage(fakeDoc({ text: 'В списке пока пусто' }), WATCH_BASE);
    assert.equal(emptyWatch.emptyWatchlist, true);
    assert.equal(emptyWatch.hasWatchlistList, false);

    const emptyRatings = kp.detectPage(fakeDoc({ text: 'Оценок пока нет' }), 'https://www.kinopoisk.ru/user/987/votes/');
    assert.equal(emptyRatings.emptyRatings, true);
});

test('detectHasNextPage определяет следующую страницу по пагинации и не гадает без разметки', () => {
    const makeDoc = ({ explicit = [], containers = [] } = {}) => ({
        querySelectorAll(selector) {
            if (selector === 'a[rel="next"]') return explicit;
            if (selector.includes('paginator') && selector.includes('pagination')) return containers;
            return [];
        },
        querySelector() {
            return null;
        }
    });

    const nextLink = { getAttribute: name => (name === 'href' ? '?page=2' : '') };
    assert.equal(
        kp.detectHasNextPage(makeDoc({ explicit: [nextLink] }), 'https://www.kinopoisk.ru/mykp/folders/42/?page=1'),
        true
    );

    const disabledNext = { getAttribute: name => (name === 'href' ? '?page=2' : name === 'class' ? 'next disabled' : '') };
    assert.equal(
        kp.detectHasNextPage(makeDoc({ explicit: [disabledNext] }), 'https://www.kinopoisk.ru/mykp/folders/42/?page=1'),
        null
    );

    const pageLink = page => ({ getAttribute: name => (name === 'href' ? `?page=${page}` : '') });
    const containerWithNext = { querySelectorAll: () => [pageLink(1), pageLink(2)] };
    assert.equal(
        kp.detectHasNextPage(makeDoc({ containers: [containerWithNext] }), 'https://www.kinopoisk.ru/mykp/folders/42/?page=1'),
        true
    );

    const containerLast = { querySelectorAll: () => [pageLink(1)] };
    assert.equal(
        kp.detectHasNextPage(makeDoc({ containers: [containerLast] }), 'https://www.kinopoisk.ru/mykp/folders/42/?page=2'),
        false
    );

    assert.equal(
        kp.detectHasNextPage(makeDoc(), 'https://www.kinopoisk.ru/mykp/folders/42/?page=1'),
        null
    );
    assert.equal(kp.detectHasNextPage(null, WATCH_BASE), null);
});

test('extractFilmDetails разбирает JSON-LD с режиссёрами и жанрами', () => {
    const html = [
        '<script type="application/ld+json">{"@type":"BreadcrumbList","itemListElement":[]}</script>',
        '<script type="application/ld+json">{не json}</script>',
        '<script type="application/ld+json">',
        JSON.stringify({
            '@type': 'Movie',
            name: 'Фильм',
            director: [{ '@type': 'Person', name: 'Режиссёр Один' }, { '@type': 'Person', name: 'Режиссёр Два' }],
            genre: ['драма', { name: 'триллер' }, '']
        }),
        '</script>'
    ].join('\n');

    assert.deepEqual(kp.extractFilmDetails(html), {
        ok: true,
        directors: ['Режиссёр Один', 'Режиссёр Два'],
        genres: ['драма', 'триллер']
    });

    const seriesHtml = '<script type="application/ld+json">' + JSON.stringify({
        '@type': 'TVSeries',
        director: { '@type': 'Person', name: 'Один Режиссёр' },
        genre: 'комедия'
    }) + '</script>';
    assert.deepEqual(kp.extractFilmDetails(seriesHtml), {
        ok: true,
        directors: ['Один Режиссёр'],
        genres: ['комедия']
    });

    const arrayHtml = '<script type="application/ld+json">' + JSON.stringify([
        { '@type': 'WebSite', name: 'Кинопоиск' },
        { '@type': 'CreativeWork', director: [], genre: [] }
    ]) + '</script>';
    assert.deepEqual(kp.extractFilmDetails(arrayHtml), { ok: true, directors: [], genres: [] });

    assert.deepEqual(kp.extractFilmDetails('<html><body>нет разметки</body></html>'), {
        ok: false,
        directors: [],
        genres: []
    });
    assert.deepEqual(kp.extractFilmDetails(''), { ok: false, directors: [], genres: [] });
});

function fakeRatingItem({
    kpId = 261636,
    type = 'film',
    title = 'Война миров Z',
    year = '2013',
    nameEng = 'World War Z',
    ratingNode = null,
    scripts = [],
    date = '17.12.2026, 23:28',
    ratingText = '7.025 (475 337) 116 мин.'
} = {}) {
    const link = {
        textContent: `${title} (${year})`,
        getAttribute: name => (name === 'href' ? `/${type}/${kpId}/` : null)
    };
    const nodes = {
        '.nameRus a': link,
        '.nameEng': { textContent: nameEng },
        '.rating b': { textContent: '7.025' },
        '.rating': { textContent: ratingText },
        '.date': { textContent: date },
        '.myVote': ratingNode
    };
    const scriptNodes = scripts.map(text => ({ textContent: text }));

    return {
        querySelector: selector => nodes[selector] || null,
        querySelectorAll: selector => (selector === 'script' ? scriptNodes : [])
    };
}

test('extractRatingsPage читает оценку из inline-скрипта статичного HTML', () => {
    const item = fakeRatingItem({
        scripts: [
            "$('.MyKP_Folder_261636').folder({objId: 261636, objType: 'film'});",
            "ur_data.push({film: 261636, rating: '5', user_code: 'test', obj: $('#rating_user_261636')});"
        ]
    });
    const doc = { querySelectorAll: selector => (selector === '.profileFilmsList .item' ? [item] : []) };

    assert.deepEqual(kp.extractRatingsPage(doc), [{
        kpId: 261636,
        type: 'film',
        name: 'Война миров Z',
        nameEng: 'World War Z',
        year: '2013',
        rating: 5,
        kpRating: 7.025,
        kpVotes: 475337,
        duration: 116,
        ratedAt: '2026-12-17T23:28:00+03:00',
        ratedAtText: '17.12.2026, 23:28',
        genres: [],
        directors: []
    }]);
});

test('extractRatingsPage: .myVote важнее скрипта, сериал и невалидные карточки обрабатываются', () => {
    const visible = fakeRatingItem({
        kpId: 10,
        type: 'series',
        title: 'Сериал',
        ratingNode: { textContent: ' 8 ' },
        scripts: ["ur_data.push({film: 10, rating: '4', obj: $('#rating_user_10')});"]
    });
    const scriptQuotes = fakeRatingItem({
        kpId: 11,
        ratingNode: { textContent: '&nbsp;' },
        scripts: ["ur_data.push({film: 11, rating: 9, obj: $('#rating_user_11')});"]
    });
    const noRating = fakeRatingItem({
        kpId: 12,
        scripts: ["ur_data.push({film: 12, rating: '0', obj: $('#rating_user_12')});"]
    });
    const badDate = fakeRatingItem({
        kpId: 13,
        date: 'вчера',
        scripts: ["ur_data.push({film: 13, rating: '7'});"]
    });
    const doc = { querySelectorAll: () => [visible, scriptQuotes, noRating, badDate] };

    const items = kp.extractRatingsPage(doc);

    assert.deepEqual(items.map(item => [item.kpId, item.type, item.rating]), [
        [10, 'series', 8],
        [11, 'film', 9],
        [13, 'film', 7]
    ]);
    assert.equal(items[2].ratedAt, '');
    assert.equal(items[2].ratedAtText, 'вчера');
    assert.deepEqual(kp.extractRatingsPage(null), []);
    assert.deepEqual(kp.extractRatingsPage({}), []);
});

test('cleanList и filmKey нормализуют значения', () => {
    assert.deepEqual(kp.cleanList(['драма', '2020', '', null, 'триллер']), ['драма', 'триллер']);
    assert.deepEqual(kp.cleanList(null), []);
    assert.deepEqual(kp.cleanList('строка'), []);

    assert.equal(kp.filmKey({ kpId: 123, name: 'X', year: '2000' }), 'kp:123');
    assert.equal(kp.filmKey({ kpId: null, name: 'Фильм', year: 2000 }), 'фильм|2000');
    assert.equal(kp.cleanText('  Фильм\u00a0  один \n два '), 'Фильм один два');
});

test('buildWatchlistPayload и buildRatingsPayload совпадают по формату с sync', () => {
    const film = {
        kpId: 10,
        type: 'film',
        name: 'Фильм',
        year: '2020',
        director: 'Режиссёр',
        duration: '120',
        kpRating: 7.5,
        kpVotes: 1000,
        genres: ['драма', '2020', '', 'триллер'],
        countries: ['Россия', ''],
        directorTruncated: false,
        genresTruncated: true
    };
    const now = new Date('2026-01-02T03:04:05.000Z');

    const watchlist = kp.buildWatchlistPayload(
        [film],
        { expectedTotal: 10, complete: false },
        { source: WATCH_BASE, now }
    );

    assert.equal(watchlist.updatedAt, '2026-01-02T03:04:05.000Z');
    assert.equal(watchlist.source, WATCH_BASE);
    assert.equal(watchlist.expectedTotal, 10);
    assert.equal(watchlist.complete, false);
    assert.equal(watchlist.films.length, 1);
    assert.deepEqual(watchlist.films[0].genres, ['драма', 'триллер']);
    assert.deepEqual(watchlist.films[0].countries, ['Россия']);
    assert.equal('directorTruncated' in watchlist.films[0], false);
    assert.equal('genresTruncated' in watchlist.films[0], false);
    assert.equal(film.genres.length, 4, 'исходный объект не должен мутировать');

    const defaults = kp.buildWatchlistPayload([film], {}, { now });
    assert.equal(defaults.expectedTotal, 1);
    assert.equal(defaults.complete, true);
    assert.equal(defaults.source, '');

    const ratings = [
        { kpId: 1, rating: 8, ratedAt: '2024-01-01T00:00:00+03:00', name: 'A' },
        { kpId: 3, rating: 7, ratedAt: '2025-01-01T00:00:00+03:00', name: 'C' },
        { kpId: 2, rating: 9, ratedAt: '2024-01-01T00:00:00+03:00', name: 'B' }
    ];
    const sorted = kp.sortRatingsForOutput(ratings);
    assert.deepEqual(sorted.map(item => item.kpId), [3, 2, 1]);
    assert.deepEqual(ratings.map(item => item.kpId), [1, 3, 2], 'порядок исходного массива сохраняется');

    const payload = kp.buildRatingsPayload(ratings, {
        source: 'https://www.kinopoisk.ru/user/987/votes/',
        now
    });
    assert.equal(payload.total, 3);
    assert.deepEqual(payload.ratings.map(item => item.kpId), [3, 2, 1]);
    assert.equal(payload.source, 'https://www.kinopoisk.ru/user/987/votes/');
    assert.equal(payload.updatedAt, '2026-01-02T03:04:05.000Z');
});

// ---------------------------------------------------------------------------
// Сеть
// ---------------------------------------------------------------------------

function fakeResponse({ status = 200, url = 'https://www.kinopoisk.ru/x', body = '<html>ok</html>' } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        url,
        text: async () => body
    };
}

test('fetchHtml повторяет запрос при 503 и сетевом сбое, возвращает финальный URL', async () => {
    const calls = [];
    const delays = [];

    const fetchImpl = async (url, options) => {
        calls.push({ url, options });
        if (calls.length === 1) return fakeResponse({ status: 503 });
        if (calls.length === 2) throw new TypeError('Failed to fetch');
        return fakeResponse({
            status: 200,
            url: 'https://www.kinopoisk.ru/mykp/folders/42/',
            body: '<html>ok</html>'
        });
    };

    const result = await net.fetchHtml('https://www.kinopoisk.ru/mykp/movies/', {
        attempts: 3,
        retryDelayMs: 100,
        fetchImpl,
        sleepImpl: async ms => { delays.push(ms); }
    });

    assert.equal(result.html, '<html>ok</html>');
    assert.equal(result.url, 'https://www.kinopoisk.ru/mykp/folders/42/');
    assert.equal(result.status, 200);
    assert.equal(calls.length, 3);
    assert.deepEqual(delays, [100, 200]);
    assert.equal(calls[0].options.credentials, 'include');
    assert.equal(calls[0].options.redirect, 'follow');
    assert.equal(calls[0].options.method, 'GET');
});

test('fetchHtml не повторяет запрос при 404 и сообщает HTTP-статус', async () => {
    let calls = 0;

    await assert.rejects(
        net.fetchHtml('https://www.kinopoisk.ru/nope', {
            attempts: 3,
            retryDelayMs: 1,
            fetchImpl: async () => {
                calls++;
                return fakeResponse({ status: 404 });
            },
            sleepImpl: async () => {
                throw new Error('повтор не должен ждать');
            }
        }),
        error => error.name === 'HttpError' && error.status === 404 && /HTTP 404/.test(error.message)
    );
    assert.equal(calls, 1);
});

test('fetchHtml прерывает зависший запрос по таймауту и по сигналу отмены', async () => {
    const hangingFetch = (url, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
        });
    });

    await assert.rejects(
        net.fetchHtml(WATCH_BASE, { attempts: 1, timeoutMs: 15, fetchImpl: hangingFetch }),
        /время ожидания/i
    );

    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
        net.fetchHtml(WATCH_BASE, {
            signal: controller.signal,
            fetchImpl: async () => {
                throw new Error('fetch не должен вызываться');
            }
        }),
        error => error.name === 'AbortError'
    );

    const controller2 = new AbortController();
    const started = net.fetchHtml(WATCH_BASE, {
        signal: controller2.signal,
        attempts: 3,
        timeoutMs: 5000,
        fetchImpl: hangingFetch
    });
    controller2.abort();

    await assert.rejects(started, error => error.name === 'AbortError');
});

test('sleep в net.js прерывается сигналом отмены', async () => {
    const controller = new AbortController();
    const pending = net.sleep(5000, controller.signal);
    controller.abort();
    await assert.rejects(pending, error => error.name === 'AbortError');

    assert.equal(net.isAbortError(net.abortError()), true);
    assert.equal(net.isAbortError(new Error('x')), false);
});

// ---------------------------------------------------------------------------
// Движок сбора
// ---------------------------------------------------------------------------

function createHarness(handler, options = {}) {
    const calls = [];
    const delays = [];
    const cacheWrites = [];
    const progress = [];
    const caches = {
        director: {},
        genre: {},
        ratingsDetails: {},
        ...(options.caches || {})
    };
    const clone = value => JSON.parse(JSON.stringify(value));

    const extract = {
        ...kp,
        detectPage: doc => ({
            captcha: Boolean(doc.captcha),
            auth: Boolean(doc.auth),
            hasWatchlistList: doc.hasWatchlistList !== false,
            hasRatingsList: doc.hasRatingsList !== false,
            emptyWatchlist: Boolean(doc.emptyWatchlist),
            emptyRatings: Boolean(doc.emptyRatings),
            hasNextPage: doc.hasNextPage
        }),
        findUserId: html => {
            const value = JSON.parse(html).userId;
            return value === undefined || value === null ? '' : String(value);
        },
        readTotal: html => {
            const value = JSON.parse(html).total;
            return value === undefined || value === null ? null : value;
        },
        extractWatchlistPage: doc => doc.watchlistItems || [],
        extractRatingsPage: doc => doc.ratingsItems || [],
        extractFilmDetails: html => JSON.parse(html).details || { ok: false, directors: [], genres: [] }
    };

    const storage = {
        async getCache(name) {
            return clone(caches[name] || {});
        },
        async setCache(name, value) {
            cacheWrites.push({ name, value: clone(value) });
            caches[name] = clone(value);
        }
    };

    const deps = browserDeps.createDeps({
        extract,
        snapshot,
        storage,
        parseHtml: html => JSON.parse(html),
        fetchHtml: async (url, fetchOptions = {}) => {
            calls.push({ url, options: fetchOptions });
            if (fetchOptions.signal && fetchOptions.signal.aborted) throw net.abortError();
            const raw = await handler(url, fetchOptions, calls.length);
            if (raw instanceof Error) throw raw;
            if (raw && raw.__abort) throw net.abortError();
            if (!raw) throw new Error(`Нет фикстуры для ${url}`);
            return {
                html: JSON.stringify(raw),
                url: raw.finalUrl || url,
                status: 200
            };
        },
        sleep: async (ms, signal) => {
            delays.push(ms);
            if (signal && signal.aborted) throw net.abortError();
            if (typeof options.onSleep === 'function') await options.onSleep(ms, delays.length);
            if (signal && signal.aborted) throw net.abortError();
        },
        now: () => NOW_MS,
        onProgress: event => {
            progress.push(event);
            if (typeof options.onProgress === 'function') options.onProgress(event);
        }
    });

    return {
        deps,
        calls,
        delays,
        cacheWrites,
        progress,
        caches,
        detailsCalls: () => calls.filter(call => /^\/(film|series)\/\d+\/$/.test(new URL(call.url).pathname)),
        run(overrides = {}) {
            return core.runCollection({
                mode: 'all',
                pageDelayMs: 700,
                detailDelayMs: 200,
                pageLimit: 200,
                ratingsPageLimit: 200,
                maxPages: 60,
                ratingsMaxPages: 60,
                maxItems: 6000,
                ...overrides
            }, deps);
        }
    };
}

function rating(kpId, ratedAt, overrides = {}) {
    return {
        kpId,
        type: 'film',
        name: `Фильм ${kpId}`,
        nameEng: '',
        year: '2020',
        rating: 8,
        kpRating: 7.1,
        kpVotes: 100,
        duration: 100,
        ratedAt,
        ratedAtText: '',
        genres: [],
        directors: [],
        ...overrides
    };
}

function film(kpId, overrides = {}) {
    return {
        kpId,
        type: 'film',
        name: `Фильм ${kpId}`,
        year: '2020',
        director: 'Режиссёр',
        duration: '100',
        kpRating: 7.1,
        kpVotes: 100,
        genres: ['драма'],
        countries: ['Россия'],
        directorTruncated: false,
        genresTruncated: false,
        ...overrides
    };
}

test('полный сбор (всё): списки, детали, кэши, снимок и прогресс', async () => {
    const watchlistItems = [
        film(1),
        film(2, {
            director: 'Реж. Два...',
            directorTruncated: true,
            genres: ['триллер...'],
            genresTruncated: true
        }),
        film(1, { name: 'Дубликат' }),
        film(3, { type: 'series', name: 'Сериал', genres: ['комедия'] })
    ];
    const ratingsItems = [
        rating(10, '2025-02-03T04:05:00+03:00'),
        rating(11, '2024-01-01T00:00:00+03:00', { type: 'series', rating: 9, name: 'Сериал' })
    ];

    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: 3, watchlistItems: [] };
        }
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            assert.equal(parsed.searchParams.get('limit'), '200');
            assert.equal(parsed.searchParams.get('page'), '1');
            return { total: 3, watchlistItems };
        }
        if (parsed.pathname === '/user/4242/votes/') {
            assert.equal(parsed.searchParams.get('perpage'), '200');
            assert.equal(parsed.searchParams.get('page'), '1');
            return { total: 2, ratingsItems };
        }
        if (parsed.pathname === '/film/2/') return DETAILS_OK(['Режиссёр Два'], ['триллер', 'детектив']);
        if (parsed.pathname === '/film/10/') return DETAILS_OK(['Режиссёр Десять'], ['драма']);
        if (parsed.pathname === '/series/11/') return DETAILS_OK(['Режиссёр Одиннадцать'], ['сериал']);
        throw new Error(`Неожиданный запрос ${url}`);
    });

    const result = await harness.run();

    assert.equal(result.ok, true);
    assert.equal(result.snapshot.format, 'kinoshny-snapshot');
    assert.equal(result.snapshot.schemaVersion, 1);
    assert.equal(result.snapshot.source, 'extension');
    assert.equal(result.snapshot.exportedAt, '2026-06-01T10:00:00.000Z');

    const wl = result.snapshot.watchlist;
    assert.equal(wl.complete, true);
    assert.equal(wl.expectedTotal, 3);
    assert.equal(wl.source, WATCH_BASE);
    assert.equal(wl.films.length, 3);
    assert.deepEqual(wl.films.map(item => item.kpId), [1, 2, 3]);

    const second = wl.films[1];
    assert.equal(second.director, 'Режиссёр Два');
    assert.deepEqual(second.genres, ['триллер', 'детектив']);
    assert.equal('directorTruncated' in second, false);
    assert.equal('genresTruncated' in second, false);

    const ratings = result.snapshot.ratings;
    assert.equal(ratings.total, 2);
    assert.equal(ratings.source, 'https://www.kinopoisk.ru/user/4242/votes/');
    assert.deepEqual(ratings.ratings.map(item => item.kpId), [10, 11]);
    assert.deepEqual(ratings.ratings[0].genres, ['драма']);
    assert.deepEqual(ratings.ratings[0].directors, ['Режиссёр Десять']);
    assert.equal(ratings.ratings[1].type, 'series');
    assert.deepEqual(ratings.ratings[1].genres, ['сериал']);
    assert.deepEqual(ratings.ratings[1].directors, ['Режиссёр Одиннадцать']);

    assert.equal(result.stats.hasWatchlist, true);
    assert.equal(result.stats.hasRatings, true);
    assert.equal(result.stats.films, 3);
    assert.equal(result.stats.ratings, 2);
    assert.equal(result.stats.complete, true);
    assert.equal(result.stats.ratingsSkipped, false);
    assert.equal(result.warnings.length, 0);

    // Снимок валиден для сайта и сериализован с отступами.
    assert.equal(siteSnapshot.parseSnapshot(result.json).ok, true);
    assert.equal(JSON.parse(result.json).watchlist.films.length, 3);
    assert.match(result.json, /\n  "format": "kinoshny-snapshot"/);

    // Порядок запросов и задержки: между разделами 700 мс, между деталями 200 мс.
    assert.deepEqual(harness.calls.map(call => new URL(call.url).pathname || call.url), [
        '/mykp/movies/',
        '/mykp/folders/42/',
        '/user/4242/votes/',
        '/film/2/',
        '/film/10/',
        '/series/11/'
    ]);
    assert.deepEqual(harness.calls[0].url, core.WATCHLIST_URL);
    assert.deepEqual(harness.delays, [700, 200]);

    // Кэши деталей сохранены под теми же ключами, что и в sync.
    const writtenNames = new Set(harness.cacheWrites.map(entry => entry.name));
    assert.ok(writtenNames.has('director'));
    assert.ok(writtenNames.has('genre'));
    assert.ok(writtenNames.has('ratingsDetails'));
    assert.deepEqual(harness.caches.director.film2, ['Режиссёр Два']);
    assert.deepEqual(harness.caches.genre.film2, ['триллер', 'детектив']);
    assert.deepEqual(harness.caches.ratingsDetails.film10, {
        ok: true,
        genres: ['драма'],
        directors: ['Режиссёр Десять']
    });
    assert.deepEqual(harness.caches.ratingsDetails.series11, {
        ok: true,
        genres: ['сериал'],
        directors: ['Режиссёр Одиннадцать']
    });
    assert.equal('film1' in harness.caches.director, false, 'нетронутые фильмы не кэшируются');

    // События прогресса.
    const stages = harness.progress.map(event => event.stage);
    for (const stage of ['prepare', 'watchlist', 'ratings', 'enrich-watchlist', 'enrich-ratings', 'done']) {
        assert.ok(stages.includes(stage), `нет этапа ${stage}`);
    }
    const done = harness.progress[harness.progress.length - 1];
    assert.equal(done.stage, 'done');
    assert.equal(done.extra.stats.films, 3);
    assert.equal(done.extra.stats.ratings, 2);
});

test('«Буду смотреть»: постраничный обход, дедупликация и полный список', async () => {
    const pages = {
        1: [film(1), film(2)],
        2: [film(3), film(4)],
        3: [film(5), film(3)]
    };

    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: 5, watchlistItems: [] };
        }
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            return { watchlistItems: pages[parsed.searchParams.get('page')] || [] };
        }
        throw new Error(`Неожиданный запрос ${url}`);
    });

    const result = await harness.run({ mode: 'watchlist', pageLimit: 2 });

    assert.equal(result.ok, true);
    assert.equal(result.watchlist.complete, true);
    assert.equal(result.watchlist.collected, 5);
    assert.equal(result.snapshot.watchlist.complete, true);
    assert.equal(result.snapshot.watchlist.expectedTotal, 5);
    assert.deepEqual(result.snapshot.watchlist.films.map(item => item.kpId), [1, 2, 3, 4, 5]);
    assert.equal(result.snapshot.ratings, undefined);
    assert.equal(result.enrich.watchlist.needed, 0);
    assert.deepEqual(harness.delays, [700, 700]);
    assert.equal(harness.calls.length, 4);
    assert.equal(harness.calls.some(call => call.url.includes('/votes/')), false);
});

test('неполный список из-за лимита страниц сохраняет complete=false после нормализации', async () => {
    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: 5, watchlistItems: [] };
        }
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            const page = Number(parsed.searchParams.get('page'));
            return { watchlistItems: page === 1 ? [film(1), film(2)] : [film(3), film(4)] };
        }
        throw new Error(`Неожиданный запрос ${url}`);
    });

    const result = await harness.run({ mode: 'watchlist', pageLimit: 2, maxPages: 2 });

    assert.equal(result.ok, true);
    assert.equal(result.watchlist.collected, 4);
    assert.equal(result.watchlist.complete, false);
    assert.equal(result.stats.complete, false);
    assert.equal(result.snapshot.watchlist.complete, false);
    assert.equal(result.snapshot.watchlist.expectedTotal, 10);
    assert.ok(result.snapshot.watchlist.expectedTotal > result.snapshot.watchlist.films.length);
    assert.ok(result.warnings.some(text => /собран не полностью/.test(text)));
    assert.ok(result.warnings.some(text => /отсутствующие фильмы/.test(text)));
    assert.equal(siteSnapshot.validateSnapshot(result.snapshot).snapshot.watchlist.complete, false);
});

test('неизвестное общее количество: короткая страница без подтверждения пагинации не даёт complete=true', async () => {
    const makeRouter = hasNextPage => async url => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: null, watchlistItems: [] };
        }
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            return { total: null, watchlistItems: [film(1)], hasNextPage };
        }
        if (parsed.pathname === '/film/1/') return DETAILS_OK(['Реж'], ['драма']);
        throw new Error(`Неожиданный запрос ${url}`);
    };

    const unknown = await createHarness(makeRouter(undefined)).run({ mode: 'watchlist', pageLimit: 2 });
    assert.equal(unknown.ok, true);
    assert.equal(unknown.watchlist.collected, 1);
    assert.equal(unknown.watchlist.complete, false);
    assert.equal(unknown.stats.complete, false);
    assert.equal(unknown.snapshot.watchlist.complete, false);
    assert.ok(unknown.snapshot.watchlist.expectedTotal > 1);
    assert.ok(unknown.warnings.some(text => /собран не полностью/.test(text)));
    assert.equal(siteSnapshot.validateSnapshot(unknown.snapshot).snapshot.watchlist.complete, false);

    const confirmedLast = await createHarness(makeRouter(false)).run({ mode: 'watchlist', pageLimit: 2 });
    assert.equal(confirmedLast.ok, true);
    assert.equal(confirmedLast.watchlist.complete, true);
    assert.equal(confirmedLast.snapshot.watchlist.complete, true);
    assert.equal(confirmedLast.warnings.length, 0);
});

test('обрезка по maxItems не маскируется допуском и даёт complete=false', async () => {
    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: 3, watchlistItems: [] };
        }
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            return { total: 3, watchlistItems: [film(1), film(2), film(3)] };
        }
        if (parsed.pathname === '/film/1/') return DETAILS_OK(['Реж'], ['драма']);
        throw new Error(`Неожиданный запрос ${url}`);
    });

    const result = await harness.run({ mode: 'watchlist', maxItems: 2 });

    assert.equal(result.ok, true);
    assert.equal(result.watchlist.collected, 2);
    assert.equal(result.watchlist.complete, false);
    assert.equal(result.snapshot.watchlist.complete, false);
    assert.ok(result.snapshot.watchlist.expectedTotal > 2);
    assert.ok(result.warnings.some(text => /собран не полностью/.test(text)));
});

test('сбой страницы «Буду смотреть» даёт частичный снимок с complete=false', async () => {
    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: 5, watchlistItems: [] };
        }
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            if (parsed.searchParams.get('page') === '1') return { watchlistItems: [film(1), film(2)] };
            return new Error('HTTP 502');
        }
        throw new Error(`Неожиданный запрос ${url}`);
    });

    const result = await harness.run({ mode: 'watchlist', pageLimit: 2 });

    assert.equal(result.ok, true);
    assert.equal(result.watchlist.collected, 2);
    assert.equal(result.watchlist.complete, false);
    assert.equal(result.snapshot.watchlist.complete, false);
    assert.ok(result.snapshot.watchlist.expectedTotal > 2);
    assert.ok(result.warnings.some(text => /не удалось загрузить страницу 2/.test(text)));
    assert.ok(result.warnings.some(text => /собран не полностью/.test(text)));
});

test('не удалось распознать карточки на первой странице — ошибка NO_DATA', async () => {
    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: 5, watchlistItems: [] };
        }
        return { total: 5, watchlistItems: [] };
    });

    const result = await harness.run({ mode: 'watchlist' });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'NO_DATA');
    assert.match(result.message, /распознать карточки|Не удалось собрать/);
    assert.ok(result.warnings.some(text => /распознать карточки/.test(text) || /Буду смотреть/.test(text)));
});

test('оценки: постраничный обход, кэш деталей и отсутствие секции watchlist', async () => {
    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: null, hasWatchlistList: false, watchlistItems: [] };
        }
        const parsed = new URL(url);
        if (parsed.pathname === '/user/4242/votes/') {
            if (parsed.searchParams.get('page') === '1') {
                return { total: 3, ratingsItems: [rating(21, '2025-03-01T10:00:00+03:00'), rating(22, '2025-02-01T10:00:00+03:00')] };
            }
            return { total: 3, ratingsItems: [rating(23, '2025-01-01T10:00:00+03:00')] };
        }
        throw new Error(`Неожиданный запрос ${url}`);
    }, {
        caches: {
            ratingsDetails: {
                'film21': { ok: true, genres: ['драма'], directors: ['Режиссёр 21'] },
                'film22': { ok: true, genres: ['комедия'], directors: ['Режиссёр 22'] },
                'film23': { ok: true, genres: ['боевик'], directors: ['Режиссёр 23'] }
            }
        }
    });

    const result = await harness.run({ mode: 'ratings', ratingsPageLimit: 2 });

    assert.equal(result.ok, true);
    assert.equal('watchlist' in result.snapshot, false);
    assert.equal(result.snapshot.ratings.total, 3);
    assert.deepEqual(result.snapshot.ratings.ratings.map(item => item.kpId), [21, 22, 23]);
    assert.deepEqual(result.snapshot.ratings.ratings[0].genres, ['драма']);
    assert.deepEqual(result.snapshot.ratings.ratings[2].directors, ['Режиссёр 23']);
    assert.equal(result.stats.hasWatchlist, false);
    assert.equal(result.stats.hasRatings, true);
    assert.equal(result.enrich.ratings.cached, 3);
    assert.equal(result.enrich.ratings.needed, 0);
    assert.equal(result.enrich.ratings.processed, 0);
    assert.equal(harness.detailsCalls().length, 0);
    assert.deepEqual(harness.delays, [700]);
    assert.equal(harness.calls.length, 3);
    assert.ok(harness.progress.some(event => event.message === 'Жанры и режиссёры оценок уже в кэше'));
});

test('неполные оценки не попадают в снимок, чтобы не затереть прежние данные', async () => {
    const router = async (url, mode) => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: 1, watchlistItems: [] };
        }
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            return { total: 1, watchlistItems: [film(1)] };
        }
        if (parsed.pathname === '/user/4242/votes/') {
            if (parsed.searchParams.get('page') === '1') {
                return { total: 10, ratingsItems: [rating(31, '2025-01-02T00:00:00+03:00'), rating(32, '2025-01-01T00:00:00+03:00')] };
            }
            return new Error('HTTP 502');
        }
        if (parsed.pathname === '/film/1/') return DETAILS_OK(['Реж'], ['драма']);
        throw new Error(`Неожиданный запрос ${url} (${mode})`);
    };

    const fullHarness = createHarness(url => router(url, 'all'));
    const full = await fullHarness.run({ mode: 'all', ratingsPageLimit: 2 });

    assert.equal(full.ok, true);
    assert.equal(full.snapshot.ratings, undefined);
    assert.equal(full.stats.hasRatings, false);
    assert.equal(full.stats.ratingsSkipped, true);
    assert.equal(full.ratings.included, false);
    assert.equal(full.ratings.collected, 2);
    assert.equal(full.ratings.total, 10);
    assert.equal(full.snapshot.watchlist.films.length, 1);
    assert.ok(full.warnings.some(text => /Оценки собраны не полностью/.test(text)));
    assert.ok(full.warnings.some(text => /не потерять прежние оценки/.test(text)));
    assert.ok(full.warnings.some(text => /не удалось загрузить страницу 2/.test(text)));
    assert.deepEqual(fullHarness.delays, [700, 700]);
    assert.equal(fullHarness.detailsCalls().length, 0, 'детали оценок не дочитываются для неполного раздела');

    const ratingsOnlyHarness = createHarness(url => router(url, 'ratings'));
    const ratingsOnly = await ratingsOnlyHarness.run({ mode: 'ratings', ratingsPageLimit: 2 });

    assert.equal(ratingsOnly.ok, false);
    assert.equal(ratingsOnly.code, 'NO_DATA');
    assert.match(ratingsOnly.message, /Оценки собраны не полностью/);
    assert.ok(ratingsOnly.warnings.some(text => /не удалось загрузить страницу 2/.test(text)));
});

test('редирект на страницу входа с HTTP-ошибкой распознаётся как AUTH, а не NETWORK', async () => {
    const authRedirect = Object.assign(new Error('HTTP 403'), {
        name: 'HttpError',
        status: 403,
        url: 'https://passport.yandex.ru/auth?retpath=https%3A%2F%2Fwww.kinopoisk.ru%2Fmykp%2Fmovies%2F'
    });
    const auth = await createHarness(async () => authRedirect).run();
    assert.equal(auth.ok, false);
    assert.equal(auth.code, 'AUTH');
    assert.match(auth.message, /Войдите/);

    const captchaRedirect = Object.assign(new Error('HTTP 403'), {
        name: 'HttpError',
        status: 403,
        url: 'https://www.kinopoisk.ru/showcaptcha?retpath=x'
    });
    const captcha = await createHarness(async () => captchaRedirect).run();
    assert.equal(captcha.ok, false);
    assert.equal(captcha.code, 'CAPTCHA');
});

test('проверка входа, капча, сетевой сбой и изменившаяся разметка дают понятные ошибки', async () => {
    const auth = await createHarness(async () => ({ auth: true })).run();
    assert.equal(auth.ok, false);
    assert.equal(auth.code, 'AUTH');
    assert.match(auth.message, /Войдите/);
    assert.equal((await createHarness(async () => ({ auth: true })).run()).warnings.length, 0);

    const captcha = await createHarness(async () => ({ captcha: true })).run();
    assert.equal(captcha.ok, false);
    assert.equal(captcha.code, 'CAPTCHA');
    assert.match(captcha.message, /не робот/);

    const networkHarness = createHarness(async () => new Error('Failed to fetch'));
    const network = await networkHarness.run();
    assert.equal(network.ok, false);
    assert.equal(network.code, 'NETWORK');
    assert.equal(network.detail, 'Failed to fetch');
    assert.match(network.message, /Не удалось открыть Кинопоиск/);
    assert.equal(networkHarness.calls.length, 1);

    const pageCaptchaHarness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: 2, watchlistItems: [] };
        return { captcha: true };
    });
    const pageCaptcha = await pageCaptchaHarness.run();
    assert.equal(pageCaptcha.code, 'CAPTCHA');
    assert.equal(pageCaptcha.detail, 'watchlist page 1');
    assert.equal(pageCaptchaHarness.calls.length, 2);

    const markupHarness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: 2, watchlistItems: [] };
        return { hasWatchlistList: false, emptyWatchlist: false };
    });
    const markup = await markupHarness.run({ mode: 'watchlist' });
    assert.equal(markup.ok, false);
    assert.equal(markup.code, 'NO_DATA');
    assert.ok(markup.warnings.some(text => /разметка/.test(text)));
    assert.match(markup.message, /разметка|Не удалось собрать/);
});

test('пустой «Буду смотреть» и пустые оценки обрабатываются без лишних ошибок', async () => {
    const emptyInitial = { finalUrl: WATCH_BASE, userId: '4242', total: null, hasWatchlistList: false, emptyWatchlist: true, watchlistItems: [] };

    // Пустой список + есть оценки: снимок только с оценками.
    const withRatings = await createHarness(async url => {
        if (url === core.WATCHLIST_URL) return emptyInitial;
        const parsed = new URL(url);
        if (parsed.pathname === '/user/4242/votes/') return { total: 1, ratingsItems: [rating(41, '2025-01-01T00:00:00+03:00')] };
        if (parsed.pathname === '/film/41/') return DETAILS_OK(['Реж'], ['драма']);
        throw new Error(`Неожиданный запрос ${url}`);
    }).run({ mode: 'all' });

    assert.equal(withRatings.ok, true);
    assert.equal(withRatings.snapshot.watchlist, undefined);
    assert.equal(withRatings.snapshot.ratings.total, 1);
    assert.equal(withRatings.stats.watchlistEmpty, true);
    assert.equal(withRatings.stats.hasWatchlist, false);
    assert.equal(withRatings.warnings.length, 0);

    // Только «Буду смотреть» при пустом списке — понятная ошибка.
    const watchOnly = await createHarness(async () => emptyInitial).run({ mode: 'watchlist' });
    assert.equal(watchOnly.ok, false);
    assert.equal(watchOnly.code, 'NO_DATA');
    assert.match(watchOnly.message, /список «Буду смотреть» пуст/);

    // Оба списка пусты.
    const bothEmpty = await createHarness(async url => {
        if (url === core.WATCHLIST_URL) return emptyInitial;
        return { hasRatingsList: false, emptyRatings: true, ratingsItems: [] };
    }).run({ mode: 'all' });
    assert.equal(bothEmpty.ok, false);
    assert.equal(bothEmpty.code, 'NO_DATA');
    assert.match(bothEmpty.message, /список «Буду смотреть» и оценки пусты/);

    // Только оценки, когда оценок нет.
    const ratingsOnlyEmpty = await createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: null, watchlistItems: [] };
        return { hasRatingsList: false, emptyRatings: true, ratingsItems: [] };
    }).run({ mode: 'ratings' });
    assert.equal(ratingsOnlyEmpty.ok, false);
    assert.equal(ratingsOnlyEmpty.code, 'NO_DATA');
    assert.match(ratingsOnlyEmpty.message, /оценок пока нет/);
});

test('дочитывание деталей останавливается после 5 ошибок подряд и предупреждает', async () => {
    const items = [1, 2, 3, 4, 5, 6].map(kpId => film(kpId, {
        genres: ['драма...'],
        genresTruncated: true
    }));

    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: 6, watchlistItems: [] };
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') return { total: 6, watchlistItems: items };
        if (/^\/(film)\/\d+\/$/.test(parsed.pathname)) return { details: { ok: false, directors: [], genres: [] } };
        throw new Error(`Неожиданный запрос ${url}`);
    });

    const result = await harness.run({ mode: 'watchlist' });

    assert.equal(result.ok, true);
    assert.equal(harness.detailsCalls().length, core.MAX_CONSECUTIVE_DETAIL_FAILURES);
    assert.equal(result.enrich.watchlist.processed, 5);
    assert.equal(result.enrich.watchlist.failed, 5);
    assert.equal(result.enrich.watchlist.skipped, 1);
    assert.equal(result.stats.detailsBlocked, true);
    assert.ok(result.warnings.some(text => /перестал отдавать страницы фильмов/.test(text)));
    assert.equal(result.snapshot.watchlist.films.length, 6);
    assert.equal(result.snapshot.watchlist.complete, true);
    assert.deepEqual(result.snapshot.watchlist.films[5].genres, ['драма...']);
});

test('кэшированные режиссёры и жанры применяются без запросов к страницам фильмов', async () => {
    const items = [
        film(7, { type: 'series', genres: ['драма...'], genresTruncated: true, director: 'Реж...', directorTruncated: true }),
        film(8, { genres: ['ужасы...'], genresTruncated: true })
    ];

    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: 2, watchlistItems: [] };
        return { total: 2, watchlistItems: items };
    }, {
        caches: {
            director: { series7: ['Кэш Режиссёр'] },
            genre: { series7: ['кэш-жанр'], film8: ['ужасы'] }
        }
    });

    const result = await harness.run({ mode: 'watchlist' });

    assert.equal(result.ok, true);
    assert.equal(harness.detailsCalls().length, 0);
    assert.equal(harness.calls.length, 2);
    assert.equal(result.enrich.watchlist.needed, 0);
    assert.equal(result.snapshot.watchlist.films[0].director, 'Кэш Режиссёр');
    assert.deepEqual(result.snapshot.watchlist.films[0].genres, ['кэш-жанр']);
    assert.deepEqual(result.snapshot.watchlist.films[1].genres, ['ужасы']);
    assert.ok(harness.progress.some(event => event.message === 'Жанры и режиссёры «Буду смотреть» уже в кэше'));
    assert.equal(harness.cacheWrites.length, 0);
});

test('пустые записи кэша не считаются валидными: элемент остаётся в pending и дочитывается', async () => {
    const watchHarness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: 1, watchlistItems: [] };
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            return {
                total: 1,
                watchlistItems: [film(1, {
                    director: 'Реж...',
                    directorTruncated: true,
                    genres: ['драма...'],
                    genresTruncated: true
                })]
            };
        }
        if (parsed.pathname === '/film/1/') return DETAILS_OK(['Режиссёр'], ['драма']);
        throw new Error(`Неожиданный запрос ${url}`);
    }, {
        caches: {
            director: { film1: [] },
            genre: { film1: [] }
        }
    });

    const watchResult = await watchHarness.run({ mode: 'watchlist' });
    assert.equal(watchResult.ok, true);
    assert.equal(watchHarness.detailsCalls().length, 1);
    assert.equal(watchResult.enrich.watchlist.needed, 1);
    assert.equal(watchResult.snapshot.watchlist.films[0].director, 'Режиссёр');
    assert.deepEqual(watchResult.snapshot.watchlist.films[0].genres, ['драма']);
    assert.deepEqual(watchHarness.caches.director.film1, ['Режиссёр']);
    assert.deepEqual(watchHarness.caches.genre.film1, ['драма']);

    const ratingsHarness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) {
            return { finalUrl: WATCH_BASE, userId: '4242', total: null, hasWatchlistList: false, watchlistItems: [] };
        }
        const parsed = new URL(url);
        if (parsed.pathname === '/user/4242/votes/') {
            return { total: 1, ratingsItems: [rating(10, '2025-01-01T00:00:00+03:00')] };
        }
        if (parsed.pathname === '/film/10/') return DETAILS_OK(['Режиссёр'], ['драма']);
        throw new Error(`Неожиданный запрос ${url}`);
    }, {
        caches: {
            ratingsDetails: {
                film10: { ok: true, genres: [], directors: [] }
            }
        }
    });

    const ratingsResult = await ratingsHarness.run({ mode: 'ratings' });
    assert.equal(ratingsResult.ok, true);
    assert.equal(ratingsHarness.detailsCalls().length, 1);
    assert.equal(ratingsResult.enrich.ratings.needed, 1);
    assert.deepEqual(ratingsResult.snapshot.ratings.ratings[0].genres, ['драма']);
    assert.deepEqual(ratingsResult.snapshot.ratings.ratings[0].directors, ['Режиссёр']);
    assert.deepEqual(ratingsHarness.caches.ratingsDetails.film10, {
        ok: true,
        genres: ['драма'],
        directors: ['Режиссёр']
    });
});

test('невалидные legacy-записи кэша вычищаются из хранилища при загрузке', async () => {
    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: 1, watchlistItems: [] };
        return {
            total: 1,
            watchlistItems: [film(1, { genres: ['драма...'], genresTruncated: true })]
        };
    }, {
        caches: {
            director: { film1: ['Режиссёр'], film2: [] },
            genre: { film1: ['драма'], film2: [] }
        }
    });

    const result = await harness.run({ mode: 'watchlist' });

    assert.equal(result.ok, true);
    assert.equal(harness.detailsCalls().length, 0);
    assert.equal('film2' in harness.caches.director, false);
    assert.equal('film2' in harness.caches.genre, false);
    assert.deepEqual(harness.caches.director.film1, ['Режиссёр']);
    assert.deepEqual(harness.caches.genre.film1, ['драма']);
    assert.ok(harness.cacheWrites.some(entry => entry.name === 'director'));
    assert.ok(harness.cacheWrites.some(entry => entry.name === 'genre'));
});

test('пустой ответ страницы фильма не сохраняется в кэш как валидный', async () => {
    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: 1, watchlistItems: [] };
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            return { total: 1, watchlistItems: [film(1, { genres: ['драма...'], genresTruncated: true })] };
        }
        if (parsed.pathname === '/film/1/') return { details: { ok: true, directors: [], genres: [] } };
        throw new Error(`Неожиданный запрос ${url}`);
    }, {
        caches: {
            director: { film1: [] },
            genre: { film1: [] }
        }
    });

    const result = await harness.run({ mode: 'watchlist' });

    assert.equal(result.ok, true);
    assert.equal(harness.detailsCalls().length, 1);
    assert.equal('film1' in harness.caches.genre, false);
    assert.equal('film1' in harness.caches.director, false);
});

test('отмена сбора до запуска и во время обхода возвращает CANCELLED без исключения', async () => {
    const preAborted = createHarness(async () => {
        throw new Error('запрос не должен выполняться');
    });
    const controller = new AbortController();
    controller.abort();
    const pre = await preAborted.run({ signal: controller.signal });
    assert.deepEqual({ ok: pre.ok, code: pre.code, cancelled: pre.cancelled }, { ok: false, code: 'CANCELLED', cancelled: true });
    assert.equal(preAborted.calls.length, 0);

    const controller2 = new AbortController();
    const midHarness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: 1, watchlistItems: [] };
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') return { total: 1, watchlistItems: [film(1)] };
        throw new Error(`Неожиданный запрос после отмены ${url}`);
    }, {
        onProgress: event => {
            if (event.stage === 'watchlist') controller2.abort();
        }
    });

    const mid = await midHarness.run({ mode: 'all', signal: controller2.signal });

    assert.deepEqual({ ok: mid.ok, code: mid.code, cancelled: mid.cancelled }, { ok: false, code: 'CANCELLED', cancelled: true });
    assert.equal(midHarness.calls.length, 2, 'после отмены новые страницы и оценки не запрашиваются');
    assert.equal(midHarness.detailsCalls().length, 0);
    assert.equal(midHarness.caches.director.film1, undefined);
});

test('ошибка сохранения кэша деталей не ломает сбор, а лишь добавляет предупреждение', async () => {
    const harness = createHarness(async url => {
        if (url === core.WATCHLIST_URL) return { finalUrl: WATCH_BASE, userId: '4242', total: 1, watchlistItems: [] };
        const parsed = new URL(url);
        if (parsed.pathname === '/mykp/folders/42/') {
            return { total: 1, watchlistItems: [film(9, { genres: ['драма...'], genresTruncated: true })] };
        }
        if (parsed.pathname === '/film/9/') return DETAILS_OK(['Режиссёр'], ['драма']);
        throw new Error(`Неожиданный запрос ${url}`);
    });

    const originalSetCache = harness.deps.setCache;
    harness.deps.setCache = async () => {
        throw new Error('QuotaExceededError');
    };

    const result = await harness.run({ mode: 'watchlist' });

    assert.equal(result.ok, true);
    assert.equal(result.snapshot.watchlist.films[0].genres[0], 'драма');
    assert.ok(result.warnings.some(text => /Не удалось сохранить кэш деталей/.test(text)));
    assert.equal(typeof originalSetCache, 'function');
});

// ---------------------------------------------------------------------------
// Хранилище и сборка зависимостей
// ---------------------------------------------------------------------------

test('storage: снимок, запуск, задание и кэши переживают перезапуск страницы', async () => {
    const area = storageModule.createMemoryArea();
    const storage = storageModule.createStorage({ area });

    assert.equal(await storage.getLastSnapshot(), null);
    assert.equal(await storage.getLastRun(), null);
    assert.equal(await storage.getJobState(), null);
    assert.deepEqual(await storage.getCache('director'), {});
    assert.deepEqual(await storage.getCache('genre'), {});
    assert.deepEqual(await storage.getCache('ratingsDetails'), {});

    await storage.setCache('director', { film1: ['Режиссёр'] });
    await storage.setCache('genre', { film1: ['драма'] });
    await storage.setCache('ratingsDetails', { film2: { ok: true, genres: ['комедия'], directors: ['Реж'] } });

    await assert.rejects(storage.getCache('unknown'), /Неизвестный кэш/);
    await assert.rejects(storage.setCache('unknown', {}), /Неизвестный кэш/);

    const snapshotRecord = await storage.saveLastSnapshot({
        savedAt: '2026-06-01T10:00:00.000Z',
        json: '{"format":"kinoshny-snapshot"}',
        stats: { hasWatchlist: true, hasRatings: true, films: 4003, ratings: 1082, complete: true },
        mode: 'all',
        warnings: ['тест']
    });
    const runRecord = await storage.saveLastRun({
        status: 'error',
        finishedAt: '2026-06-01T10:01:00.000Z',
        startedAt: '2026-06-01T10:00:00.000Z',
        mode: 'ratings',
        code: 'AUTH',
        message: 'Войдите в аккаунт',
        warnings: []
    });
    const job = await storage.setJobState({
        running: true,
        mode: 'all',
        tabId: 5,
        windowId: 2,
        startedAt: '2026-06-01T10:00:00.000Z',
        heartbeatAt: '2026-06-01T10:00:05.000Z',
        stage: 'watchlist',
        message: 'Страница 1 из 21'
    });

    assert.equal(job.running, true);
    assert.equal(job.tabId, 5);

    // Второй экземпляр хранилища на той же области имитирует перезапуск страницы.
    const reopened = storageModule.createStorage({ area });
    assert.deepEqual(await reopened.getLastSnapshot(), snapshotRecord);
    assert.equal((await reopened.getLastSnapshot()).stats.films, 4003);
    assert.deepEqual(await reopened.getLastRun(), runRecord);
    assert.equal((await reopened.getJobState()).message, 'Страница 1 из 21');
    assert.deepEqual(await reopened.getCache('director'), { film1: ['Режиссёр'] });

    await reopened.clearCaches();
    assert.deepEqual(await reopened.getCache('director'), {});
    assert.deepEqual(await reopened.getCache('genre'), {});
    assert.deepEqual(await reopened.getCache('ratingsDetails'), {});
    assert.equal((await reopened.getLastSnapshot()).stats.films, 4003, 'снимок не должен очищаться вместе с кэшем');
});

test('storage: повреждённые записи игнорируются, ключи изолированы префиксом', async () => {
    const area = storageModule.createMemoryArea();

    await area.set({
        lastSnapshot: { json: 123 },
        lastRun: { status: 5 },
        jobState: 'строка',
        'cache:director': 'не объект'
    });

    const storage = storageModule.createStorage({ area });
    assert.equal(await storage.getLastSnapshot(), null);
    assert.equal(await storage.getLastRun(), null);
    assert.equal(await storage.getJobState(), null);
    assert.deepEqual(await storage.getCache('director'), {});

    await assert.rejects(storage.saveLastSnapshot({ savedAt: 'x' }), /Некорректная запись/);
    await assert.rejects(storage.saveLastRun({}), /Некорректная запись/);
    await assert.rejects(storage.setJobState(null), /Некорректное состояние/);

    const prefixed = storageModule.createStorage({ area, prefix: 'test:' });
    await prefixed.set('foo', 'bar');
    await prefixed.setCache('director', { film3: ['Реж'] });

    assert.equal(await prefixed.get('foo'), 'bar');
    assert.equal(await storage.get('foo', 'нет'), 'нет');
    assert.equal(await prefixed.get('foo', 'нет'), 'bar');
    assert.deepEqual(await prefixed.getCache('director'), { film3: ['Реж'] });
    assert.deepEqual(await storage.getCache('director'), {});

    await prefixed.remove('foo');
    assert.equal(await prefixed.get('foo', 'нет'), 'нет');

    // Нормализация отбрасывает лишние типы и сохраняет только известные поля.
    const normalized = storageModule.normalizeLastSnapshot({
        savedAt: '2026-01-01T00:00:00.000Z',
        json: '{}',
        stats: null,
        mode: 42,
        warnings: 'нет',
        extra: 'отбросить'
    });
    assert.deepEqual(normalized, {
        savedAt: '2026-01-01T00:00:00.000Z',
        json: '{}',
        stats: {},
        mode: 'all',
        warnings: []
    });
});

test('storage: работает с асинхронной областью в стиле chrome.storage.local', async () => {
    const data = {};
    const area = {
        async get(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            const result = {};
            for (const key of list) if (key in data) result[key] = data[key];
            return result;
        },
        async set(values) {
            Object.assign(data, values);
        },
        async remove(keys) {
            for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
        }
    };

    const storage = storageModule.createStorage({ area });
    await storage.setCache('genre', { film5: ['драма'] });
    await storage.saveLastRun({ status: 'ok', mode: 'watchlist', message: 'Готово' });

    assert.ok('cache:genre' in data);
    assert.ok('lastRun' in data);
    assert.deepEqual(await storage.getCache('genre'), { film5: ['драма'] });
    assert.equal((await storage.getLastRun()).status, 'ok');
});

test('browser-deps: собирает зависимости движка и проверяет обязательные части', async () => {
    assert.throws(() => browserDeps.createDeps({}), /модуль разбора/);
    assert.throws(() => browserDeps.createDeps({ extract: kp }), /модуль снимка/);
    assert.throws(() => browserDeps.createDeps({ extract: kp, snapshot }), /модуль хранилища/);
    assert.throws(() => browserDeps.createDeps({ extract: kp, snapshot, storage: {} }), /storage\.getCache/);
    assert.throws(
        () => browserDeps.createDeps({
            extract: kp,
            snapshot,
            storage: { getCache: async () => ({}), setCache: async () => {} }
        }),
        /fetchHtml/
    );

    const cacheCalls = [];
    const storage = {
        async getCache(name) {
            cacheCalls.push(['get', name]);
            return { film1: ['x'] };
        },
        async setCache(name, value) {
            cacheCalls.push(['set', name, value]);
        }
    };
    const progress = [];
    const fetchHtml = async () => ({ html: '', url: '' });
    const parseHtml = html => ({ html });
    const fixedNow = () => 123456789;

    const deps = browserDeps.createDeps({
        fetchHtml,
        parseHtml,
        extract: kp,
        snapshot,
        storage,
        now: fixedNow,
        onProgress: event => progress.push(event)
    });

    assert.equal(deps.fetchHtml, fetchHtml);
    assert.equal(deps.parseHtml, parseHtml);
    assert.equal(deps.classify, kp.detectPage);
    assert.equal(deps.findUserId, kp.findUserId);
    assert.equal(deps.readTotal, kp.readTotal);
    assert.equal(deps.buildPageUrl, kp.buildPageUrl);
    assert.equal(deps.extractWatchlist, kp.extractWatchlistPage);
    assert.equal(deps.extractRatings, kp.extractRatingsPage);
    assert.equal(deps.extractFilmDetails, kp.extractFilmDetails);
    assert.equal(deps.filmKey, kp.filmKey);
    assert.equal(deps.buildWatchlistPayload, kp.buildWatchlistPayload);
    assert.equal(deps.buildRatingsPayload, kp.buildRatingsPayload);
    assert.equal(deps.buildSnapshot, snapshot.buildSnapshot);
    assert.equal(deps.snapshotStats, snapshot.snapshotStats);
    assert.equal(deps.isAuthUrl, kp.isAuthUrl);
    assert.equal(deps.isCaptchaUrl, kp.isCaptchaUrl);
    assert.equal(deps.now, fixedNow);
    assert.equal(deps.sleep, undefined);

    assert.deepEqual(await deps.getCache('director'), { film1: ['x'] });
    await deps.setCache('director', { film2: ['y'] });
    assert.deepEqual(cacheCalls, [
        ['get', 'director'],
        ['set', 'director', { film2: ['y'] }]
    ]);

    deps.onProgress({ stage: 'prepare' });
    assert.deepEqual(progress, [{ stage: 'prepare' }]);

    const withoutNow = browserDeps.createDeps({
        fetchHtml,
        parseHtml,
        extract: kp,
        snapshot,
        storage
    });
    assert.equal(typeof withoutNow.now(), 'number');
});

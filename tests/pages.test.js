const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, 'site', name), 'utf8');
const PAGES = ['index.html', 'ratings.html'];

test('страницы подключают общую тему, тосты, PWA и переключатель темы', () => {
    for (const page of PAGES) {
        const html = read(page);

        assert.match(html, /<link rel="stylesheet" href="css\/ui\.css"/, `${page}: css/ui.css`);
        assert.match(html, /<script src="js\/theme\.js"><\/script>/, `${page}: js/theme.js`);
        assert.match(html, /<script src="js\/ui\.js"><\/script>/, `${page}: js/ui.js`);
        assert.match(html, /data-theme-toggle/, `${page}: кнопка темы`);
        assert.match(html, /<link rel="manifest" href="manifest\.webmanifest">/, `${page}: manifest`);
        assert.match(html, /<meta name="theme-color" content="#667eea">/, `${page}: theme-color`);
        assert.match(html, /<script src="js\/pwa\.js"><\/script>/, `${page}: pwa.js`);
        assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="icons\/icon\.svg">/, `${page}: иконка`);
        assert.match(html, /<link rel="apple-touch-icon" href="icons\/icon-192\.png">/, `${page}: apple-touch-icon`);
    }
});

test('страницы используют относительные пути и не ссылаются на старые имена файлов', () => {
    assert.match(read('index.html'), /href="ratings\.html"/);
    assert.match(read('ratings.html'), /href="index\.html"/);
    assert.match(read('index.html'), /href="extension\.html"/);
    assert.match(read('ratings.html'), /href="extension\.html"/);

    for (const page of PAGES) {
        const html = read(page);
        assert.equal(/Фильмы\.html|Оценки\.html/.test(html), false, `${page}: старые ссылки`);
        assert.equal(/(?:src|href)="\/(?!\/)/.test(html), false, `${page}: абсолютные пути ломаются на GitHub Pages в подпапке`);
    }
});

test('страницы подключают модули снимка в правильном порядке', () => {
    const films = read('index.html');
    const ratings = read('ratings.html');
    const sequence = [
        'utils.js',
        'logic/core.js',
        'logic/snapshot.js',
        'js/ui.js',
        'js/server-client.js',
        'js/snapshot-store.js',
        'js/data-source.js',
        'js/snapshot-ui.js',
        'js/pwa.js'
    ];

    for (const html of [films, ratings]) {
        let previous = -1;
        for (const src of sequence) {
            const position = html.indexOf(`<script src="${src}"></script>`);
            assert.ok(position > previous, `${src}: не подключён или нарушен порядок`);
            previous = position;
        }
    }

    assert.match(films, /logic\/films\.js[\s\S]*js\/films-page\.js/);
    assert.match(ratings, /logic\/forecast\.js[\s\S]*js\/ratings-page\.js/);
});

test('на страницах есть кнопки импорта/экспорта снимка и скрытый input файла', () => {
    for (const page of PAGES) {
        const html = read(page);

        assert.match(html, /onclick="openSnapshotImport\(\)"/, `${page}: импорт снимка`);
        assert.match(html, /onclick="exportSnapshot\(\)"/, `${page}: экспорт снимка`);
        assert.match(html, /<input type="file" id="snapshotFile"[^>]*onchange="importSnapshotFile\(event\)"/, `${page}: input снимка`);
        assert.match(html, /data-install-app/, `${page}: кнопка установки`);
    }
});

test('css/ui.css содержит тёмную тему, фокус-стили и тосты', () => {
    const css = read('css/ui.css');

    assert.match(css, /html\[data-theme="dark"\]/);
    assert.match(css, /:focus-visible/);
    assert.match(css, /\.toast-region/);
    assert.match(css, /\.theme-toggle/);
});

test('alert() заменён на тосты, поиск на странице оценок дебаунсится', () => {
    const filmsPage = read('js/films-page.js');
    const ratingsPage = read('js/ratings-page.js');

    assert.equal(/\balert\s*\(/.test(filmsPage), false);
    assert.match(filmsPage, /KinoUI\.toast/);
    assert.match(filmsPage, /debounce\(renderFilms/);
    assert.match(ratingsPage, /debounce\(renderForecast/);
    assert.match(ratingsPage, /debounce\(renderRatingsList/);

    const ratingsHtml = read('ratings.html');
    assert.match(ratingsHtml, /id="fcSearch"[^>]*oninput="scheduleForecastRender\(\)"/);
    assert.match(ratingsHtml, /id="rtSearch"[^>]*oninput="scheduleRatingsRender\(\)"/);
    assert.equal(/id="(?:fcSearch|rtSearch)"[^>]*oninput="render/.test(ratingsHtml), false);
});

test('список фильмов не считается пустым, если показаны сохранённые в браузере фильмы', () => {
    const filmsPage = read('js/films-page.js');

    assert.match(filmsPage, /films\.length > 0/);
    assert.match(filmsPage, /Показаны сохранённые фильмы из браузера/);
    assert.match(filmsPage, /server-offline/);
    assert.match(filmsPage, /server\.cmd/);
    assert.match(filmsPage, /films\.length === 0/);
});

test('films-page хранит в localStorage только ручные фильмы и мигрирует старый полный список', () => {
    const filmsPage = read('js/films-page.js');

    assert.match(filmsPage, /localStorage\.setItem\('manualFilms'/);
    assert.match(filmsPage, /localStorage\.removeItem\('films'\)/);
    assert.match(filmsPage, /restoreStoredManualFilms/);
    assert.equal(/localStorage\.setItem\('films'/.test(filmsPage), false);
});

test('статус автообновления берёт изменения из сводки синхронизации, а не из локального слияния', () => {
    const filmsPage = read('js/films-page.js');
    const filmsLogic = read('logic/films.js');

    assert.match(filmsPage, /Films\.describeSync\(result\)/);
    assert.equal(/stats\.added/.test(filmsPage), false);
    assert.match(filmsLogic, /data && data\.changes/);
    assert.match(filmsLogic, /function describeSync\(result\)/);
});

test('в «Буду смотреть» есть поиск по названию, а пустой результат фильтра не заменяется случайным фильмом', () => {
    const html = read('index.html');
    const filmsPage = read('js/films-page.js');

    assert.match(html, /<input type="search"[^>]*id="filterSearch"[^>]*oninput="scheduleRender\(\)"/);
    assert.match(filmsPage, /query: readFilterField\('filterSearch'\)/);
    assert.match(filmsPage, /const pool = getFilteredFilms\(\);/);
    assert.match(filmsPage, /pool\.length === 0/);
    assert.match(filmsPage, /По выбранным фильтрам ничего не найдено/);
    assert.equal(/source\.length > 0 \? source : films/.test(filmsPage), false);
    assert.equal(/pool\.length > 0 \? pool : films/.test(filmsPage), false);
});

test('фильтры и поиск сохраняются и восстанавливаются из localStorage на обеих страницах', () => {
    const filmsPage = read('js/films-page.js');
    const ratingsPage = read('js/ratings-page.js');

    assert.match(filmsPage, /FILTERS_STORAGE_KEY = 'filmsFilters'/);
    assert.match(filmsPage, /localStorage\.setItem\(FILTERS_STORAGE_KEY/);
    assert.match(filmsPage, /restoreFilters\(\)/);
    assert.match(filmsPage, /data\.genres = \[\.\.\.selectedGenres\]/);
    assert.match(filmsPage, /data\.countries = \[\.\.\.selectedCountries\]/);

    assert.match(ratingsPage, /FILTERS_STORAGE_KEY = 'ratingsFilters'/);
    assert.match(ratingsPage, /localStorage\.setItem\(FILTERS_STORAGE_KEY/);
    assert.match(ratingsPage, /restoreFilters\(\)/);
    assert.match(ratingsPage, /setupFilterPersistence\(\)/);
    assert.match(ratingsPage, /pendingGenres/);
});

test('сообщения об ошибке синхронизации указывают правильные пути к логам', () => {
    const filmsPage = read('js/films-page.js');
    const ratingsPage = read('js/ratings-page.js');

    assert.ok(filmsPage.includes('sync\\\\last-run.log'), 'страница фильмов должна ссылаться на sync\\last-run.log');
    assert.ok(ratingsPage.includes('sync\\\\ratings-last-run.log'), 'страница оценок должна ссылаться на sync\\ratings-last-run.log');
});

test('сводка прогноза использует Set вместо вложенного перебора оценок и фильмов', () => {
    const ratingsPage = read('js/ratings-page.js');

    assert.match(ratingsPage, /new Set\(\s*state\.films/);
    assert.match(ratingsPage, /filmIds\.has\(Number\(item\.kpId\)\)/);
    assert.equal(/state\.films\.some\(film => Number\(film\.kpId\) === Number\(item\.kpId\)\)/.test(ratingsPage), false);
});

test('GitHub Actions устанавливает Node.js и запускает npm test перед сборкой и публикацией', () => {
    const workflow = fs.readFileSync(path.join(root, '.github/workflows/pages.yml'), 'utf8');

    assert.match(workflow, /uses:\s*actions\/setup-node@v4/);
    assert.match(workflow, /node-version:\s*['"]?22['"]?/);
    assert.match(workflow, /run:\s*npm test/);
    assert.ok(workflow.indexOf('npm test') < workflow.indexOf('node scripts/build-extension-zip.js'), 'тесты должны идти до пересборки архива');
    assert.ok(workflow.indexOf('npm test') < workflow.indexOf('actions/upload-pages-artifact'), 'тесты должны идти до публикации');
});

test('вкладки на странице оценок размечены ARIA-атрибутами и доступны с клавиатуры', () => {
    const html = read('ratings.html');

    assert.match(html, /role="tablist"/);
    for (const tab of ['forecast', 'ratings', 'stats']) {
        assert.match(html, new RegExp(`role="tab" id="tabBtn-${tab}"[^>]*aria-selected="(?:true|false)"[^>]*aria-controls="tab-${tab}"`));
        assert.match(html, new RegExp(`role="tabpanel" id="tab-${tab}"[^>]*aria-labelledby="tabBtn-${tab}"`));
    }
    assert.match(html, /id="tab-ratings"[^>]*hidden/);
    assert.match(html, /id="tab-stats"[^>]*hidden/);

    const ratingsPage = read('js/ratings-page.js');
    assert.match(ratingsPage, /aria-selected/);
    assert.match(ratingsPage, /ArrowRight/);
    assert.match(ratingsPage, /ArrowLeft/);
});

test('страницы адаптированы под телефон: media queries для узких экранов', () => {
    const index = read('index.html');
    const ratings = read('ratings.html');

    assert.match(index, /@media \(max-width: 700px\)/);
    assert.match(index, /flex-direction: column/);
    assert.match(ratings, /@media \(max-width: 900px\)/);
    assert.match(ratings, /@media \(max-width: 560px\)/);
    assert.match(ratings, /\.head-actions/);
    assert.match(ratings, /\.tab-btn/);
});

test('PWA: manifest, иконки и service worker согласованы', () => {
    const manifest = JSON.parse(read('manifest.webmanifest'));

    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, './index.html');
    assert.equal(manifest.scope, './');
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);

    for (const icon of manifest.icons) {
        const file = path.join(root, 'site', icon.src);
        assert.ok(fs.existsSync(file), `нет иконки ${icon.src}`);
        assert.ok(fs.statSync(file).size > 100, `иконка ${icon.src} пустая`);
    }

    const sw = read('sw.js');
    for (const asset of [
        'index.html', 'ratings.html', 'extension.html', 'css/ui.css', 'utils.js',
        'logic/core.js', 'logic/films.js', 'logic/forecast.js', 'logic/snapshot.js',
        'js/ui.js', 'js/theme.js', 'js/server-client.js', 'js/snapshot-store.js',
        'js/data-source.js', 'js/snapshot-ui.js', 'js/pwa.js',
        'js/films-page.js', 'js/ratings-page.js',
        'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'
    ]) {
        assert.ok(sw.includes(`'./${asset}'`), `service worker не кэширует ${asset}`);
        assert.ok(fs.existsSync(path.join(root, 'site', asset)), `нет файла site/${asset}`);
    }

    const shellList = sw.match(/const SHELL_ASSETS = \[([\s\S]*?)\];/);
    assert.ok(shellList, 'service worker: нет списка SHELL_ASSETS');
    const shellAssets = shellList[1];
    assert.equal(shellAssets.includes('films-data.js'), false, 'service worker не должен кэшировать личные данные');
    assert.equal(shellAssets.includes('ratings-data.js'), false, 'service worker не должен кэшировать личные данные');
    assert.ok(sw.includes('/\\/extension(?:\\.html)?$/'), 'service worker должен распознавать маршрут /extension');
    assert.ok(sw.includes("fallbackPage = './extension.html'"), 'офлайн-фолбэк /extension должен вести на extension.html');
    assert.ok(sw.includes("fallbackPage = './ratings.html'"), 'офлайн-фолбэк /ratings должен вести на ratings.html');
    assert.ok(fs.existsSync(path.join(root, 'site', '.nojekyll')));
    assert.ok(fs.existsSync(path.join(root, '.github/workflows/pages.yml')));
    assert.ok(fs.existsSync(path.join(root, '.gitignore')));
});

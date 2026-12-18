const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createKinoServer, parseCliArgs, isAllowedHost, isAllowedOrigin } = require('../server.js');

function makeEnv() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kino-server-'));
    const rootDir = path.join(base, 'app');
    const syncDir = path.join(rootDir, 'sync');
    const backupDir = path.join(rootDir, 'backups');
    const siteDir = path.join(rootDir, 'site');
    fs.mkdirSync(path.join(siteDir, 'logic'), { recursive: true });
    fs.mkdirSync(path.join(siteDir, 'js'), { recursive: true });
    fs.mkdirSync(path.join(siteDir, 'css'), { recursive: true });
    fs.mkdirSync(path.join(siteDir, 'icons'), { recursive: true });
    fs.mkdirSync(path.join(siteDir, 'downloads'), { recursive: true });
    fs.mkdirSync(syncDir, { recursive: true });

    fs.writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><title>Фильмы</title>');
    fs.writeFileSync(path.join(siteDir, 'ratings.html'), '<!doctype html><title>Оценки</title>');
    fs.writeFileSync(path.join(siteDir, 'extension.html'), '<!doctype html><title>Расширение</title>');
    fs.writeFileSync(path.join(siteDir, 'downloads', 'kinoshny-extension.zip'), 'PK-test-archive');
    fs.writeFileSync(path.join(siteDir, 'manifest.webmanifest'), '{"name":"Киношный"}');
    fs.writeFileSync(path.join(siteDir, 'sw.js'), '// service worker');
    fs.writeFileSync(path.join(siteDir, 'logic', 'core.js'), '// core');
    fs.writeFileSync(path.join(siteDir, 'logic', 'snapshot.js'), '// snapshot');
    fs.writeFileSync(path.join(siteDir, 'js', 'films-page.js'), '// page');
    fs.writeFileSync(path.join(siteDir, 'css', 'ui.css'), '/* ui */');
    fs.writeFileSync(path.join(siteDir, 'icons', 'icon.svg'), '<svg></svg>');
    fs.writeFileSync(path.join(siteDir, 'utils.js'), '// utils');
    fs.writeFileSync(path.join(rootDir, 'films-data.js'), 'window.KINOPOISK_WATCHLIST = {"updatedAt":"2026-01-01T00:00:00.000Z","expectedTotal":2,"complete":true,"films":[{"kpId":1,"name":"A"},{"kpId":2,"name":"B"}]};\n');
    fs.writeFileSync(path.join(rootDir, 'ratings-data.js'), 'window.KINOPOISK_RATINGS = {"updatedAt":"2026-01-02T00:00:00.000Z","ratings":[{"kpId":1,"rating":8,"ratedAt":"2020-01-01T00:00:00.000Z"},{"kpId":2,"rating":9,"ratedAt":"2021-01-01T00:00:00.000Z"}]};\n');
    fs.writeFileSync(path.join(syncDir, 'config.json'), JSON.stringify({
        backup: { dir: '../backups', keep: 5, files: ['films-data.js', 'ratings-data.js'], dailyAt: '03:00' }
    }));
    fs.writeFileSync(path.join(syncDir, 'config-secret.json'), '{"secret":true}');
    fs.writeFileSync(path.join(syncDir, 'last-run.log'), 'line1\nline2\n');
    fs.writeFileSync(path.join(syncDir, 'ratings-last-run.log'), 'r1\n');
    fs.writeFileSync(path.join(syncDir, 'backup.log'), 'b1\n');

    return {
        base,
        rootDir,
        syncDir,
        backupDir,
        cleanup() {
            fs.rmSync(base, { recursive: true, force: true });
        }
    };
}

async function startTestServer(env, options = {}) {
    const logs = [];
    const app = createKinoServer({
        rootDir: env.rootDir,
        syncDir: env.syncDir,
        backupDir: env.backupDir,
        scheduler: false,
        log: line => logs.push(line),
        backupLogger: () => {},
        ...options
    });
    const address = await app.start();
    return { app, address, logs };
}

function rawRequest(port, { method = 'GET', path: requestPath = '/', headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: requestPath, headers }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                text: Buffer.concat(chunks).toString('utf8')
            }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('parseCliArgs: порт, хост, флаги', () => {
    assert.deepEqual(parseCliArgs(['--port', '5000', '--no-open', '--no-scheduler']), {
        port: '5000', host: '127.0.0.1', open: false, scheduler: false
    });
    assert.equal(parseCliArgs(['--port=6000']).port, '6000');
    assert.equal(parseCliArgs(['-p', '7000']).port, '7000');
    assert.equal(parseCliArgs(['--host=0.0.0.0']).host, '0.0.0.0');
    assert.equal(parseCliArgs(['--help']).help, true);
    assert.equal(parseCliArgs([]).open, true);
    assert.equal(parseCliArgs([]).scheduler, true);
});

test('isAllowedHost / isAllowedOrigin пускают только локальные адреса', () => {
    for (const host of ['localhost', 'localhost:4317', '127.0.0.1:4317', '[::1]:4317', '127.0.0.1']) {
        assert.equal(isAllowedHost(host), true, host);
    }
    for (const host of ['', 'evil.com', 'evil.com:4317', 'localhost.evil.com', '192.168.1.2:4317']) {
        assert.equal(isAllowedHost(host), false, host);
    }

    assert.equal(isAllowedOrigin(undefined), true);
    assert.equal(isAllowedOrigin('http://127.0.0.1:4317'), true);
    assert.equal(isAllowedOrigin('http://localhost:4317'), true);
    assert.equal(isAllowedOrigin('http://evil.com'), false);
    assert.equal(isAllowedOrigin('not a url'), false);
});

test('статика: страницы, скрипты и данные отдаются; sync/, backups/ и server.js закрыты', async () => {
    const env = makeEnv();
    let started;

    try {
        started = await startTestServer(env, { port: 0, host: '127.0.0.1' });
        const { port } = started.address;

        const root = await fetch(`http://127.0.0.1:${port}/`);
        assert.equal(root.status, 200);
        assert.match(await root.text(), /Фильмы/);
        assert.match(root.headers.get('content-type'), /text\/html/);
        assert.equal(root.headers.get('x-content-type-options'), 'nosniff');

        for (const [route, expected] of [
            ['/films', /Фильмы/],
            ['/index.html', /Фильмы/],
            ['/ratings', /Оценки/],
            ['/ratings.html', /Оценки/],
            ['/extension', /Расширение/],
            ['/extension.html', /Расширение/],
            ['/downloads/kinoshny-extension.zip', /PK-test-archive/],
            ['/manifest.webmanifest', /Киношный/],
            ['/sw.js', /service worker/],
            ['/logic/core.js', /\/\/ core/],
            ['/logic/snapshot.js', /\/\/ snapshot/],
            ['/js/films-page.js', /\/\/ page/],
            ['/css/ui.css', /\/\* ui \*\//],
            ['/utils.js', /\/\/ utils/],
            ['/icons/icon.svg', /<svg>/],
            ['/films-data.js', /KINOPOISK_WATCHLIST/],
            ['/ratings-data.js', /KINOPOISK_RATINGS/]
        ]) {
            const response = await fetch(`http://127.0.0.1:${port}${route}`);
            assert.equal(response.status, 200, route);
            assert.match(await response.text(), expected, route);
        }

        const manifestType = await fetch(`http://127.0.0.1:${port}/manifest.webmanifest`);
        assert.match(manifestType.headers.get('content-type'), /application\/manifest\+json/);

        const jsType = await fetch(`http://127.0.0.1:${port}/logic/core.js`);
        assert.match(jsType.headers.get('content-type'), /application\/javascript/);
        assert.equal(jsType.headers.get('cache-control'), 'no-store');

        const cssType = await fetch(`http://127.0.0.1:${port}/css/ui.css`);
        assert.match(cssType.headers.get('content-type'), /text\/css/);

        const zipType = await fetch(`http://127.0.0.1:${port}/downloads/kinoshny-extension.zip`);
        assert.match(zipType.headers.get('content-type'), /application\/zip/);
        assert.equal(zipType.headers.get('x-content-type-options'), 'nosniff');

        // Всё, чего нет в белом списке, недоступно.
        for (const blocked of [
            '/sync/config.json',
            '/sync/config-secret.json',
            '/sync/update.js',
            '/backups/2026-01-01_10-00-00/manifest.json',
            '/server.js',
            '/tests/server.test.js',
            '/site/index.html',
            '/site/sw.js',
            '/logic/../sync/config.json',
            '/%2e%2e/%2e%2e/Windows/win.ini',
            '/js/missing.js',
            '/css/missing.css',
            '/css/../sync/config.json',
            '/logic/secret.js',
            '/icons/missing.png',
            '/icons/../sync/config.json',
            '/downloads/other.zip',
            '/downloads/../server.js',
            '/downloads/kinoshny-extension.zip/extra',
            '/parser',
            '/Парсер.html'
        ]) {
            const response = await fetch(`http://127.0.0.1:${port}${blocked}`);
            assert.equal(response.status, 404, blocked);
        }

        const redirect = await fetch(`http://127.0.0.1:${port}/index.html`, { redirect: 'manual' });
        assert.equal(redirect.status, 200, 'index.html должен отдаваться напрямую: редирект ломает навигацию из service worker');
        assert.equal(redirect.headers.get('location'), null);

        const favicon = await fetch(`http://127.0.0.1:${port}/favicon.ico`);
        assert.equal(favicon.status, 204);
    } finally {
        if (started) await started.app.stop();
        env.cleanup();
    }
});

test('запросы с чужим Host или Origin отклоняются', async () => {
    const env = makeEnv();
    let started;

    try {
        started = await startTestServer(env, { port: 0 });
        const { port } = started.address;

        const badHost = await rawRequest(port, { path: '/api/status', headers: { Host: 'evil.com' } });
        assert.equal(badHost.status, 403);
        assert.equal(JSON.parse(badHost.text).error, 'forbidden-host');

        const badOrigin = await rawRequest(port, {
            method: 'POST',
            path: '/api/backup',
            headers: { Host: `127.0.0.1:${port}`, Origin: 'http://evil.com', 'Content-Type': 'application/json', 'Content-Length': 2 },
            body: '{}'
        });
        assert.equal(badOrigin.status, 403);
        assert.equal(JSON.parse(badOrigin.text).error, 'forbidden-origin');

        // Свой Origin разрешён.
        const goodOrigin = await rawRequest(port, {
            method: 'POST',
            path: '/api/backup',
            headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': 2 },
            body: '{}'
        });
        assert.equal(goodOrigin.status, 201);
    } finally {
        if (started) await started.app.stop();
        env.cleanup();
    }
});

test('GET /api/status отдаёт состояние данных, логов и бэкапов', async () => {
    const env = makeEnv();
    let started;

    try {
        started = await startTestServer(env, { port: 0 });
        const response = await fetch(`http://127.0.0.1:${started.address.port}/api/status`);
        assert.equal(response.status, 200);

        const status = await response.json();
        assert.equal(status.ok, true);
        assert.equal(status.server.version, '1.0.0');
        assert.equal(status.data.films.exists, true);
        assert.equal(status.data.films.total, 2);
        assert.equal(status.data.films.expectedTotal, 2);
        assert.equal(status.data.films.complete, true);
        assert.equal(status.data.ratings.total, 2);
        assert.equal(status.data.ratings.updatedAt, '2026-01-02T00:00:00.000Z');
        assert.equal(status.sync.running, false);
        assert.equal(status.sync.exitCode, null);
        assert.equal(status.backups.count, 0);
        assert.equal(status.backups.keep, 5);
        assert.equal(status.backups.dailyAt, '03:00');
        assert.deepEqual(status.logs.watchlist, ['line1', 'line2']);
        assert.deepEqual(status.logs.ratings, ['r1']);
        assert.deepEqual(status.logs.backup, ['b1']);

        // Данные напрямую тоже доступны.
        const films = await (await fetch(`http://127.0.0.1:${started.address.port}/api/data/films`)).json();
        assert.equal(films.films.length, 2);
        const ratings = await (await fetch(`http://127.0.0.1:${started.address.port}/api/data/ratings`)).json();
        assert.equal(ratings.ratings.length, 2);
    } finally {
        if (started) await started.app.stop();
        env.cleanup();
    }
});

test('POST /api/sync запускает runner, собирает вывод и не даёт запустить параллельно', async () => {
    const env = makeEnv();
    let started;

    try {
        let hooks = null;
        const targets = [];
        started = await startTestServer(env, {
            port: 0,
            syncRunner(target, runnerHooks) {
                targets.push(target);
                hooks = runnerHooks;
                runnerHooks.onOutput('строка 1\nстрока 2');
                return { kill() {} };
            }
        });
        const base = `http://127.0.0.1:${started.address.port}`;

        const first = await fetch(`${base}/api/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target: 'ratings' })
        });
        assert.equal(first.status, 202);
        const firstBody = await first.json();
        assert.equal(firstBody.ok, true);
        assert.equal(firstBody.sync.running, true);
        assert.equal(firstBody.sync.target, 'ratings');
        assert.deepEqual(targets, ['ratings']);
        assert.ok(started.logs.some(line => line.includes('Синхронизация «ratings» запущена')));

        const runningStatus = await (await fetch(`${base}/api/status`)).json();
        assert.equal(runningStatus.sync.running, true);
        assert.deepEqual(runningStatus.sync.output, ['строка 1', 'строка 2']);

        // Второй запуск во время первого — 409.
        const conflict = await fetch(`${base}/api/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
        });
        assert.equal(conflict.status, 409);
        assert.equal((await conflict.json()).error, 'already-running');
        assert.deepEqual(targets, ['ratings']);

        hooks.onOutput('ещё строка');
        hooks.onExit(0);
        // Повторный onExit не должен ничего ломать.
        hooks.onExit(1);

        const doneStatus = await (await fetch(`${base}/api/status`)).json();
        assert.equal(doneStatus.sync.running, false);
        assert.equal(doneStatus.sync.exitCode, 0);
        assert.ok(doneStatus.sync.finishedAt);
        assert.deepEqual(doneStatus.sync.output, ['строка 1', 'строка 2', 'ещё строка']);

        // После завершения можно запускать снова; цель по умолчанию — all.
        const second = await fetch(`${base}/api/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
        });
        assert.equal(second.status, 202);
        assert.equal((await second.json()).sync.target, 'all');
        hooks.onExit(2);
        const failed = await (await fetch(`${base}/api/status`)).json();
        assert.equal(failed.sync.exitCode, 2);

        // Некорректные запросы.
        const badTarget = await fetch(`${base}/api/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target: 'hack' })
        });
        assert.equal(badTarget.status, 400);
        assert.equal((await badTarget.json()).error, 'bad-target');

        const badMethod = await fetch(`${base}/api/sync`);
        assert.equal(badMethod.status, 405);
        assert.equal(badMethod.headers.get('allow'), 'POST');

        const badJson = await fetch(`${base}/api/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{oops'
        });
        assert.equal(badJson.status, 400);
        assert.equal((await badJson.json()).error, 'bad-json');
    } finally {
        if (started) await started.app.stop();
        env.cleanup();
    }
});

test('если runner бросает исключение, синхронизация завершается с кодом 1', async () => {
    const env = makeEnv();
    let started;

    try {
        started = await startTestServer(env, {
            port: 0,
            syncRunner() {
                throw new Error('нет места на диске');
            }
        });
        const base = `http://127.0.0.1:${started.address.port}`;
        const response = await fetch(`${base}/api/sync`, { method: 'POST', body: '{}' });
        assert.equal(response.status, 202);

        const status = await (await fetch(`${base}/api/status`)).json();
        assert.equal(status.sync.running, false);
        assert.equal(status.sync.exitCode, 1);
        assert.ok(status.sync.finishedAt);
        assert.ok(started.logs.some(line => line.includes('нет места на диске')));
    } finally {
        if (started) await started.app.stop();
        env.cleanup();
    }
});

test('API бэкапов: создание, список, дедупликация, восстановление и ошибки', async () => {
    const env = makeEnv();
    let started;

    try {
        started = await startTestServer(env, { port: 0 });
        const base = `http://127.0.0.1:${started.address.port}`;

        const created = await fetch(`${base}/api/backup`, { method: 'POST', body: '{}' });
        assert.equal(created.status, 201);
        const createdBody = await created.json();
        assert.equal(createdBody.ok, true);
        assert.equal(createdBody.skipped, false);
        assert.equal(createdBody.backup.files.length, 2);
        const backupName = createdBody.backup.name;

        // Повтор без force — 200 и skipped.
        const unchanged = await fetch(`${base}/api/backup`, { method: 'POST', body: '{}' });
        assert.equal(unchanged.status, 200);
        assert.equal((await unchanged.json()).reason, 'unchanged');

        const list = await (await fetch(`${base}/api/backups`)).json();
        assert.equal(list.ok, true);
        assert.equal(list.backups.length, 1);
        assert.equal(list.backups[0].name, backupName);

        // Портим файл и восстанавливаем.
        fs.writeFileSync(path.join(env.rootDir, 'films-data.js'), 'сломано');
        const restore = await fetch(`${base}/api/backups/restore`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: backupName })
        });
        assert.equal(restore.status, 200);
        const restoreBody = await restore.json();
        assert.equal(restoreBody.ok, true);
        assert.deepEqual(restoreBody.restored, ['films-data.js', 'ratings-data.js']);
        assert.ok(restoreBody.safetyBackup);
        assert.match(fs.readFileSync(path.join(env.rootDir, 'films-data.js'), 'utf8'), /KINOPOISK_WATCHLIST/);

        // Ошибки восстановления.
        const badName = await fetch(`${base}/api/backups/restore`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: '../sync' })
        });
        assert.equal(badName.status, 400);

        const missing = await fetch(`${base}/api/backups/restore`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: '2099-01-01_00-00-00' })
        });
        assert.equal(missing.status, 404);

        const noName = await fetch(`${base}/api/backups/restore`, { method: 'POST', body: '{}' });
        assert.equal(noName.status, 400);

        // Порча бэкапа.
        const newest = (await (await fetch(`${base}/api/backups`)).json()).backups.find(item => item.name === backupName);
        assert.ok(newest);
        fs.writeFileSync(path.join(env.backupDir, backupName, 'films-data.js'), 'битые байты');
        const corrupt = await fetch(`${base}/api/backups/restore`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: backupName })
        });
        assert.equal(corrupt.status, 422);
        assert.equal((await corrupt.json()).error, 'corrupt-backup');

        const badMethod = await fetch(`${base}/api/backup`);
        assert.equal(badMethod.status, 405);
    } finally {
        if (started) await started.app.stop();
        env.cleanup();
    }
});

test('планировщик автобэкапа срабатывает один раз в сутки после dailyAt', async () => {
    const env = makeEnv();
    let started;

    try {
        started = await startTestServer(env, { port: 0 });
        const { app } = started;

        const morning = new Date(2026, 4, 10, 2, 0);
        const day = new Date(2026, 4, 10, 4, 0);
        const again = new Date(2026, 4, 10, 23, 0);

        assert.equal(app.checkScheduledBackup(morning).ran, false);
        assert.equal(app.checkScheduledBackup(day).ran, true);
        assert.equal(app.status().backups.count, 1);
        assert.equal(app.status().backups.lastScheduledDate, '2026-05-10');

        // В тот же день больше не срабатывает.
        assert.equal(app.checkScheduledBackup(again).ran, false);
        assert.equal(app.status().backups.count, 1);

        // На следующий день — снова (если данные поменялись).
        fs.writeFileSync(path.join(env.rootDir, 'films-data.js'), 'window.KINOPOISK_WATCHLIST = {"films": "new"};\n');
        assert.equal(app.checkScheduledBackup(new Date(2026, 4, 11, 5, 0)).ran, true);
        assert.equal(app.status().backups.count, 2);
    } finally {
        if (started) await started.app.stop();
        env.cleanup();
    }
});

test('большой запрос и некорректные методы API обрабатываются без падения', async () => {
    const env = makeEnv();
    let started;

    try {
        started = await startTestServer(env, { port: 0 });
        const base = `http://127.0.0.1:${started.address.port}`;

        const huge = await fetch(`${base}/api/backup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) })
        });
        assert.equal(huge.status, 413);
        assert.equal((await huge.json()).error, 'body-too-large');

        assert.equal((await fetch(`${base}/api/status`, { method: 'POST' })).status, 405);
        assert.equal((await fetch(`${base}/api/backups`, { method: 'POST' })).status, 405);
        assert.equal((await fetch(`${base}/api/backups/restore`)).status, 405);
        assert.equal((await fetch(`${base}/api/data/films`, { method: 'POST' })).status, 405);
        assert.equal((await fetch(`${base}/api/unknown`)).status, 404);
        assert.equal((await fetch(`${base}/`, { method: 'POST' })).status, 405);

        // Сервер продолжает работать.
        assert.equal((await fetch(`${base}/api/status`)).status, 200);
    } finally {
        if (started) await started.app.stop();
        env.cleanup();
    }
});

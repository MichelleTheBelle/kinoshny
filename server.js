// Локальный сервер «Киношного»: отдаёт страницы приложения и данные,
// даёт API статуса, запуска синхронизации и управления резервными копиями.
// Без внешних зависимостей, слушает только локальный адрес (127.0.0.1).
//
// Запуск: node server.js [--port 4317] [--host 127.0.0.1] [--no-open] [--no-scheduler]

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { createLogger } = require('./sync/logging');
const { readDataFile } = require('./sync/data-files');
const {
    loadBackupConfig,
    listBackups,
    createBackup,
    restoreBackup,
    isScheduledBackupDue,
    localDateKey
} = require('./sync/backup');

const VERSION = '1.0.0';
const DEFAULT_PORT = 4317;
const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 64 * 1024;
const SYNC_TARGETS = new Set(['all', 'watchlist', 'ratings']);
const ALLOWED_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// Белый список статики: только файлы приложения. sync/ (профиль с cookies!),
// backups/, server.js и прочее через статику недоступны.
// Публичная часть лежит в site/ — только она попадает на GitHub Pages.
// Данные Кинопоиска (films-data.js, ratings-data.js) остаются в корне проекта
// и отдаются локальным сервером по отдельным адресам.
const DATA_FILES = new Set(['films-data.js', 'ratings-data.js']);
const STATIC_ROUTES = new Map([
    ['/', 'index.html'],
    ['/films', 'index.html'],
    ['/ratings', 'ratings.html'],
    ['/extension', 'extension.html']
]);
const STATIC_FILE_RE = /^\/(?:index\.html|ratings\.html|extension\.html|manifest\.webmanifest|sw\.js|utils\.js|logic\/[a-z0-9-]+\.js|js\/[a-z0-9-]+\.js|css\/[a-z0-9-]+\.css|icons\/[a-z0-9-]+\.(?:svg|png)|downloads\/kinoshny-extension\.zip)$/;

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.zip': 'application/zip'
};

class HttpError extends Error {
    constructor(status, code) {
        super(code);
        this.status = status;
        this.code = code;
    }
}

function hostnameOfHostHeader(header) {
    const value = String(header || '').trim().toLowerCase();
    if (!value) return '';

    if (value.startsWith('[')) {
        const end = value.indexOf(']');
        return end === -1 ? value : value.slice(0, end + 1);
    }

    return value.split(':')[0];
}

function isAllowedHost(header) {
    return ALLOWED_HOSTNAMES.has(hostnameOfHostHeader(header));
}

function isAllowedOrigin(origin) {
    if (!origin) return true;

    try {
        return ALLOWED_HOSTNAMES.has(new URL(origin).hostname.toLowerCase());
    } catch {
        return false;
    }
}

function sendJson(res, status, payload, extraHeaders = {}) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders
    });
    res.end(body);
}

function sendText(res, status, text) {
    const body = Buffer.from(text, 'utf8');
    res.writeHead(status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
    });
    res.end(body);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let failed = false;

        req.on('data', chunk => {
            if (failed) return;
            size += chunk.length;

            if (size > MAX_BODY_BYTES) {
                failed = true;
                reject(new HttpError(413, 'body-too-large'));
                return;
            }

            chunks.push(chunk);
        });

        req.on('end', () => {
            if (failed) return;
            const text = Buffer.concat(chunks).toString('utf8').trim();
            if (!text) {
                resolve({});
                return;
            }

            try {
                const parsed = JSON.parse(text);
                resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
            } catch {
                reject(new HttpError(400, 'bad-json'));
            }
        });

        req.on('error', () => {
            if (failed) return;
            failed = true;
            reject(new HttpError(400, 'request-error'));
        });
    });
}

function createKinoServer(options = {}) {
    const rootDir = path.resolve(options.rootDir || __dirname);
    const syncDir = path.resolve(options.syncDir || path.join(rootDir, 'sync'));
    const staticDir = path.resolve(options.staticDir || path.join(rootDir, 'site'));
    const log = typeof options.log === 'function' ? options.log : (line => console.log(line));

    const backupCfg = loadBackupConfig({
        syncDir,
        rootDir,
        backupDir: options.backupDir,
        keep: options.keep,
        files: options.files,
        dailyAt: options.dailyAt
    });

    const backupOptions = {
        syncDir,
        rootDir,
        backupDir: backupCfg.backupDir,
        keep: backupCfg.keep,
        files: backupCfg.files,
        dailyAt: backupCfg.dailyAt
    };

    const backupLog = typeof options.backupLogger === 'function'
        ? options.backupLogger
        : createLogger(path.join(syncDir, 'backup.log'));

    const schedulerStateFile = path.join(backupOptions.backupDir, '.scheduler.json');
    const dataCache = new Map();
    let schedulerTimer = null;
    let schedulerStartTimer = null;

    const syncState = {
        running: false,
        target: null,
        startedAt: null,
        finishedAt: null,
        exitCode: null,
        output: [],
        child: null
    };

    // ---------- Данные ----------

    function readData(name) {
        const filePath = path.join(rootDir, name);
        let stat;

        try {
            stat = fs.statSync(filePath);
        } catch {
            return { exists: false, payload: null, bytes: 0 };
        }

        const stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
        const cached = dataCache.get(filePath);
        if (cached && cached.stamp === stamp) return cached;

        const entry = {
            stamp,
            exists: true,
            payload: readDataFile(filePath),
            bytes: stat.size
        };
        dataCache.set(filePath, entry);
        return entry;
    }

    function dataSummary() {
        const films = readData('films-data.js');
        const ratings = readData('ratings-data.js');
        const filmsPayload = films.payload || {};
        const ratingsPayload = ratings.payload || {};

        return {
            films: films.exists
                ? {
                    exists: true,
                    updatedAt: filmsPayload.updatedAt || null,
                    total: Array.isArray(filmsPayload.films) ? filmsPayload.films.length : 0,
                    expectedTotal: Number.isFinite(filmsPayload.expectedTotal) ? filmsPayload.expectedTotal : null,
                    complete: filmsPayload.complete !== false,
                    bytes: films.bytes
                }
                : { exists: false, updatedAt: null, total: 0, expectedTotal: null, complete: false, bytes: 0 },
            ratings: ratings.exists
                ? {
                    exists: true,
                    updatedAt: ratingsPayload.updatedAt || null,
                    total: Array.isArray(ratingsPayload.ratings) ? ratingsPayload.ratings.length : (Number(ratingsPayload.total) || 0),
                    bytes: ratings.bytes
                }
                : { exists: false, updatedAt: null, total: 0, bytes: 0 }
        };
    }

    function readLogTail(name, maxLines = 12) {
        try {
            const lines = fs.readFileSync(path.join(syncDir, name), 'utf8')
                .split(/\r?\n/)
                .filter(Boolean);
            return lines.slice(-maxLines);
        } catch {
            return [];
        }
    }

    function syncSnapshot() {
        return {
            running: syncState.running,
            target: syncState.target,
            startedAt: syncState.startedAt,
            finishedAt: syncState.finishedAt,
            exitCode: syncState.exitCode,
            output: syncState.output.slice(-60)
        };
    }

    function readSchedulerState() {
        try {
            return JSON.parse(fs.readFileSync(schedulerStateFile, 'utf8')) || {};
        } catch {
            return {};
        }
    }

    function writeSchedulerState(state) {
        try {
            fs.mkdirSync(path.dirname(schedulerStateFile), { recursive: true });
            fs.writeFileSync(schedulerStateFile, JSON.stringify(state, null, 2) + '\n', 'utf8');
        } catch {
            // состояние планировщика — не критично
        }
    }

    function statusPayload() {
        const backups = listBackups({ backupDir: backupOptions.backupDir });
        const scheduler = readSchedulerState();

        return {
            ok: true,
            server: {
                version: VERSION,
                time: new Date().toISOString()
            },
            data: dataSummary(),
            sync: syncSnapshot(),
            backups: {
                count: backups.length,
                latest: backups[0] || null,
                keep: backupOptions.keep,
                dailyAt: backupOptions.dailyAt,
                lastScheduledDate: scheduler.lastScheduledDate || null
            },
            logs: {
                watchlist: readLogTail('last-run.log'),
                ratings: readLogTail('ratings-last-run.log'),
                backup: readLogTail('backup.log')
            }
        };
    }

    // ---------- Синхронизация ----------

    function defaultSyncRunner(target, hooks) {
        const scripts = { all: 'daily.js', watchlist: 'update.js', ratings: 'ratings.js' };
        const script = scripts[target] || scripts.all;
        const args = [path.join(syncDir, script), '--headless', '--no-notify'];
        const child = spawn(process.execPath, args, {
            cwd: syncDir,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe']
        });

        const handleData = chunk => {
            for (const line of String(chunk).split(/\r?\n/)) {
                if (line.trim()) hooks.onOutput(line);
            }
        };

        child.stdout.on('data', handleData);
        child.stderr.on('data', handleData);
        child.on('error', error => hooks.onExit(1, null, error));
        child.on('close', code => hooks.onExit(code == null ? 1 : code, null, null));
        return child;
    }

    function startSync(target = 'all', runnerOverride) {
        const normalizedTarget = SYNC_TARGETS.has(target) ? target : null;
        if (!normalizedTarget) return { started: false, reason: 'bad-target' };
        if (syncState.running) return { started: false, reason: 'already-running' };

        const runner = runnerOverride || options.syncRunner || defaultSyncRunner;
        let finished = false;

        syncState.running = true;
        syncState.target = normalizedTarget;
        syncState.startedAt = new Date().toISOString();
        syncState.finishedAt = null;
        syncState.exitCode = null;
        syncState.output = [];

        const hooks = {
            onOutput(text) {
                for (const line of String(text ?? '').split(/\r?\n/)) {
                    if (!line.trim()) continue;
                    syncState.output.push(line);
                    if (syncState.output.length > 80) syncState.output.shift();
                    if (options.echoSyncOutput) log(line);
                }
            },
            onExit(code, signal, error) {
                if (finished) return;
                finished = true;
                const exitCode = Number.isFinite(code) ? code : 1;
                syncState.running = false;
                syncState.exitCode = exitCode;
                syncState.finishedAt = new Date().toISOString();
                syncState.child = null;
                const suffix = error ? ` (${error.message})` : (signal ? ` (signal ${signal})` : '');
                log(`Синхронизация «${normalizedTarget}» завершена: код ${exitCode}${suffix}`);
            }
        };

        try {
            syncState.child = runner(normalizedTarget, hooks);
        } catch (error) {
            hooks.onExit(1, null, error);
        }

        log(`Синхронизация «${normalizedTarget}» запущена`);
        return { started: true, sync: syncSnapshot() };
    }

    // ---------- Бэкапы ----------

    function performBackup(extra = {}) {
        return createBackup({
            ...backupOptions,
            ...extra,
            log: backupLog
        });
    }

    function checkScheduledBackup(now = new Date()) {
        const state = readSchedulerState();

        if (!isScheduledBackupDue(now, state.lastScheduledDate, backupOptions.dailyAt)) {
            return { ran: false, reason: 'not-due' };
        }

        try {
            const result = performBackup({ now, force: false });
            writeSchedulerState({
                ...state,
                lastScheduledDate: localDateKey(now),
                lastBackupAt: now.toISOString()
            });
            return { ran: true, result };
        } catch (error) {
            log(`Плановый бэкап не создан: ${error.message}`);
            return { ran: false, reason: 'error', error: error.message };
        }
    }

    function startScheduler() {
        if (options.scheduler === false) return;

        const intervalMs = Math.max(5000, Number(options.schedulerIntervalMs) || 60000);
        const tick = () => {
            try {
                checkScheduledBackup(new Date());
            } catch (error) {
                log(`Планировщик бэкапов: ${error.message}`);
            }
        };

        schedulerStartTimer = setTimeout(tick, 1500);
        schedulerStartTimer.unref?.();
        schedulerTimer = setInterval(tick, intervalMs);
        schedulerTimer.unref?.();
    }

    function stopScheduler() {
        if (schedulerTimer) clearInterval(schedulerTimer);
        if (schedulerStartTimer) clearTimeout(schedulerStartTimer);
        schedulerTimer = null;
        schedulerStartTimer = null;
    }

    // ---------- HTTP ----------

    async function handleApi(req, res, pathname) {
        const method = req.method || 'GET';

        if (pathname === '/api/status') {
            if (method !== 'GET' && method !== 'HEAD') {
                sendJson(res, 405, { ok: false, error: 'method-not-allowed' }, { Allow: 'GET, HEAD' });
                return;
            }
            sendJson(res, 200, statusPayload());
            return;
        }

        if (pathname === '/api/sync') {
            if (method !== 'POST') {
                sendJson(res, 405, { ok: false, error: 'method-not-allowed' }, { Allow: 'POST' });
                return;
            }
            const body = await readJsonBody(req);
            const target = body.target === undefined ? 'all' : body.target;
            if (!SYNC_TARGETS.has(target)) {
                sendJson(res, 400, { ok: false, error: 'bad-target' });
                return;
            }
            const result = startSync(target, options.syncRunner || null);
            if (!result.started) {
                sendJson(res, 409, { ok: false, error: result.reason, sync: syncSnapshot() });
                return;
            }
            sendJson(res, 202, { ok: true, sync: result.sync });
            return;
        }

        if (pathname === '/api/backups') {
            if (method !== 'GET' && method !== 'HEAD') {
                sendJson(res, 405, { ok: false, error: 'method-not-allowed' }, { Allow: 'GET, HEAD' });
                return;
            }
            sendJson(res, 200, { ok: true, backups: listBackups({ backupDir: backupOptions.backupDir }) });
            return;
        }

        if (pathname === '/api/backup') {
            if (method !== 'POST') {
                sendJson(res, 405, { ok: false, error: 'method-not-allowed' }, { Allow: 'POST' });
                return;
            }
            const body = await readJsonBody(req);
            const result = performBackup({ force: body.force === true });
            sendJson(res, result.skipped ? 200 : 201, { ok: true, ...result });
            return;
        }

        if (pathname === '/api/backups/restore') {
            if (method !== 'POST') {
                sendJson(res, 405, { ok: false, error: 'method-not-allowed' }, { Allow: 'POST' });
                return;
            }
            const body = await readJsonBody(req);
            if (typeof body.name !== 'string' || !body.name) {
                sendJson(res, 400, { ok: false, error: 'bad-name' });
                return;
            }
            try {
                const result = restoreBackup(body.name, { ...backupOptions, log: backupLog });
                sendJson(res, 200, { ok: true, ...result });
            } catch (error) {
                if (error.code === 'BAD_NAME') {
                    sendJson(res, 400, { ok: false, error: 'bad-name' });
                } else if (error.code === 'NOT_FOUND') {
                    sendJson(res, 404, { ok: false, error: 'not-found' });
                } else if (error.code === 'CORRUPT') {
                    sendJson(res, 422, { ok: false, error: 'corrupt-backup', message: error.message });
                } else {
                    throw error;
                }
            }
            return;
        }

        if (pathname === '/api/data/films') {
            if (method !== 'GET' && method !== 'HEAD') {
                sendJson(res, 405, { ok: false, error: 'method-not-allowed' }, { Allow: 'GET, HEAD' });
                return;
            }
            const data = readData('films-data.js');
            if (!data.exists || !data.payload) {
                sendJson(res, 404, { ok: false, error: 'no-data' });
                return;
            }
            sendJson(res, 200, data.payload);
            return;
        }

        if (pathname === '/api/data/ratings') {
            if (method !== 'GET' && method !== 'HEAD') {
                sendJson(res, 405, { ok: false, error: 'method-not-allowed' }, { Allow: 'GET, HEAD' });
                return;
            }
            const data = readData('ratings-data.js');
            if (!data.exists || !data.payload) {
                sendJson(res, 404, { ok: false, error: 'no-data' });
                return;
            }
            sendJson(res, 200, data.payload);
            return;
        }

        sendJson(res, 404, { ok: false, error: 'not-found' });
    }

    function serveStatic(req, res, pathname) {
        const method = req.method || 'GET';
        if (method !== 'GET' && method !== 'HEAD') {
            sendText(res, 405, 'Method Not Allowed');
            return;
        }

        const relative = STATIC_ROUTES.has(pathname) ? STATIC_ROUTES.get(pathname) : null;
        const isDataFile = !relative && DATA_FILES.has(pathname.slice(1));

        if (!relative && !isDataFile) {
            if (!STATIC_FILE_RE.test(pathname) || pathname.includes('..') || pathname.includes('\\') || pathname.includes('\0')) {
                sendText(res, 404, 'Not Found');
                return;
            }
        }

        const baseDir = isDataFile ? rootDir : staticDir;
        const relativePath = relative || (isDataFile ? pathname.slice(1) : pathname.replace(/^\//, ''));
        const filePath = path.resolve(baseDir, relativePath);
        const rootPrefix = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;

        if (!filePath.startsWith(rootPrefix)) {
            sendText(res, 404, 'Not Found');
            return;
        }

        let stat;

        try {
            stat = fs.statSync(filePath);
        } catch {
            sendText(res, 404, 'Not Found');
            return;
        }

        if (!stat.isFile()) {
            sendText(res, 404, 'Not Found');
            return;
        }

        const headers = {
            'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
            'Content-Length': stat.size,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
        };

        res.writeHead(200, headers);

        if (method === 'HEAD') {
            res.end();
            return;
        }

        const stream = fs.createReadStream(filePath);
        stream.on('error', () => res.destroy());
        stream.pipe(res);
    }

    async function handleRequest(req, res) {
        if (!isAllowedHost(req.headers.host)) {
            sendJson(res, 403, { ok: false, error: 'forbidden-host' });
            return;
        }

        const method = req.method || 'GET';

        if (method !== 'GET' && method !== 'HEAD' && !isAllowedOrigin(req.headers.origin)) {
            sendJson(res, 403, { ok: false, error: 'forbidden-origin' });
            return;
        }

        let pathname;

        try {
            const url = new URL(req.url || '/', 'http://localhost');
            pathname = decodeURIComponent(url.pathname);
        } catch {
            sendText(res, 400, 'Bad Request');
            return;
        }

        if (pathname.startsWith('/api/')) {
            await handleApi(req, res, pathname);
            return;
        }

        if (pathname === '/index.html') {
            res.writeHead(302, { Location: '/' });
            res.end();
            return;
        }

        if (pathname === '/favicon.ico') {
            res.writeHead(204, { 'Cache-Control': 'no-store' });
            res.end();
            return;
        }

        serveStatic(req, res, pathname);
    }

    const server = http.createServer((req, res) => {
        handleRequest(req, res).catch(error => {
            if (error instanceof HttpError) {
                if (!res.headersSent) sendJson(res, error.status, { ok: false, error: error.code });
                else res.end();
                return;
            }

            log(`Ошибка сервера: ${error && error.stack ? error.stack : error}`);
            if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal-error' });
            else res.end();
        });
    });

    async function start() {
        const host = options.host || DEFAULT_HOST;
        const port = options.port !== undefined ? Number(options.port) : DEFAULT_PORT;

        await new Promise((resolve, reject) => {
            const onError = error => {
                server.removeListener('listening', onListening);
                reject(error);
            };
            const onListening = () => {
                server.removeListener('error', onError);
                resolve();
            };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, host);
        });

        startScheduler();

        const address = server.address();
        const urlHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
        const url = `http://${urlHost.includes(':') ? `[${urlHost}]` : urlHost}:${address.port}/`;

        return { port: address.port, host: address.address, url };
    }

    async function stop() {
        stopScheduler();

        await new Promise(resolve => {
            server.close(() => resolve());
            server.closeAllConnections?.();
        });
    }

    return {
        server,
        start,
        stop,
        status: statusPayload,
        startSync,
        performBackup,
        checkScheduledBackup,
        data: readData,
        getState: () => syncState
    };
}

function parseCliArgs(argv) {
    const result = {
        port: process.env.KINOSHNY_PORT || process.env.PORT || String(DEFAULT_PORT),
        host: DEFAULT_HOST,
        open: true,
        scheduler: true
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === '--no-open') result.open = false;
        else if (arg === '--no-scheduler') result.scheduler = false;
        else if (arg === '--port' || arg === '-p') result.port = argv[++i];
        else if (arg.startsWith('--port=')) result.port = arg.slice('--port='.length);
        else if (arg === '--host') result.host = argv[++i];
        else if (arg.startsWith('--host=')) result.host = arg.slice('--host='.length);
        else if (arg === '--help' || arg === '-h') result.help = true;
    }

    return result;
}

function openBrowser(url) {
    try {
        let child;

        if (process.platform === 'win32') {
            child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
        } else if (process.platform === 'darwin') {
            child = spawn('open', [url], { detached: true, stdio: 'ignore' });
        } else {
            child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
        }

        child.on('error', () => {});
        child.unref();
    } catch {
        // не смогли открыть браузер — не критично
    }
}

async function main() {
    const cli = parseCliArgs(process.argv.slice(2));

    if (cli.help) {
        console.log('Использование: node server.js [--port 4317] [--host 127.0.0.1] [--no-open] [--no-scheduler]');
        return;
    }

    const port = Number(cli.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        console.error('Некорректный порт:', cli.port);
        process.exitCode = 1;
        return;
    }

    const app = createKinoServer({
        port,
        host: cli.host,
        scheduler: cli.scheduler,
        echoSyncOutput: false
    });

    let address;

    try {
        address = await app.start();
    } catch (error) {
        if (error.code === 'EADDRINUSE') {
            console.error(`Порт ${port} уже занят. Запустите с другим портом: node server.js --port ${port + 1}`);
        } else {
            console.error('Не удалось запустить сервер:', error.message);
        }
        process.exitCode = 1;
        return;
    }

    console.log(`Киношный запущен: ${address.url}`);
    console.log('Страницы: / — фильмы, /ratings — оценки и прогноз, /api/backups — резервные копии');
    console.log('Остановить: Ctrl+C');

    if (cli.open) openBrowser(address.url);

    const shutdown = async () => {
        try {
            await app.stop();
        } catch {
            // игнорируем ошибки остановки
        }
        process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

if (require.main === module) {
    main();
}

module.exports = {
    VERSION,
    DEFAULT_PORT,
    DEFAULT_HOST,
    createKinoServer,
    parseCliArgs,
    isAllowedHost,
    isAllowedOrigin
};

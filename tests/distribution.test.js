const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { buildExtensionZip } = require('../scripts/build-extension-zip.js');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const EXT = path.join(ROOT, 'extension');
const ZIP = path.join(SITE, 'downloads', 'kinoshny-extension.zip');

function listRelativeFiles(dir, prefix = '') {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter(entry => !entry.name.startsWith('.'))
        .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    const result = [];

    for (const entry of entries) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);

        if (entry.isDirectory()) result.push(...listRelativeFiles(full, relative));
        else if (entry.isFile()) result.push(relative);
    }

    return result;
}

function readZipEntries(buffer) {
    assert.ok(buffer.length >= 22, 'ZIP слишком короткий');
    const eocd = buffer.length - 22;
    assert.equal(buffer.readUInt32LE(eocd), 0x06054b50, 'нет подписи EOCD');
    assert.equal(buffer.readUInt16LE(eocd + 4), 0, 'многотомный архив');
    assert.equal(buffer.readUInt16LE(eocd + 6), 0, 'многотомный архив');
    assert.equal(buffer.readUInt16LE(eocd + 20), 0, 'комментарий к архиву не ожидается');

    const count = buffer.readUInt16LE(eocd + 10);
    const centralSize = buffer.readUInt32LE(eocd + 12);
    const centralOffset = buffer.readUInt32LE(eocd + 16);
    assert.equal(buffer.readUInt16LE(eocd + 8), count, 'число записей в EOCD');
    assert.equal(centralOffset + centralSize, eocd, 'границы центрального каталога');

    const entries = [];
    let pos = centralOffset;

    for (let i = 0; i < count; i++) {
        assert.equal(buffer.readUInt32LE(pos), 0x02014b50, `запись ${i}: подпись центрального каталога`);
        const flags = buffer.readUInt16LE(pos + 8);
        const method = buffer.readUInt16LE(pos + 10);
        const compressedSize = buffer.readUInt32LE(pos + 20);
        const size = buffer.readUInt32LE(pos + 24);
        const nameLength = buffer.readUInt16LE(pos + 28);
        const extraLength = buffer.readUInt16LE(pos + 30);
        const commentLength = buffer.readUInt16LE(pos + 32);
        const localOffset = buffer.readUInt32LE(pos + 42);
        const name = buffer.subarray(pos + 46, pos + 46 + nameLength).toString('utf8');

        assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50, `${name}: подпись локального заголовка`);
        const localNameLength = buffer.readUInt16LE(localOffset + 26);
        const localExtraLength = buffer.readUInt16LE(localOffset + 28);
        const localName = buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength).toString('utf8');
        assert.equal(localName, name, `${name}: имя в локальном заголовке`);

        const dataStart = localOffset + 30 + localNameLength + localExtraLength;
        const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
        assert.ok(dataStart + compressedSize <= centralOffset, `${name}: данные выходят за границы архива`);

        let data;
        if (method === 0) data = Buffer.from(compressed);
        else if (method === 8) data = zlib.inflateRawSync(compressed);
        else assert.fail(`${name}: неожиданный метод сжатия ${method}`);

        assert.equal(data.length, size, `${name}: размер после распаковки`);
        entries.push({ name, flags, method, data });
        pos += 46 + nameLength + extraLength + commentLength;
    }

    assert.equal(pos, centralOffset + centralSize, 'центральный каталог разобран не до конца');
    return entries;
}

test('архив расширения на сайте собран из extension/ и воспроизводится сборкой', () => {
    assert.ok(fs.existsSync(ZIP), 'нет site/downloads/kinoshny-extension.zip');
    const sourceFiles = listRelativeFiles(EXT);
    assert.ok(sourceFiles.includes('manifest.json'), 'в extension/ нет manifest.json');

    const committedBuffer = fs.readFileSync(ZIP);
    const entries = readZipEntries(committedBuffer);
    assert.deepEqual(entries.map(entry => entry.name), sourceFiles, 'состав архива не совпадает с extension/');

    for (const entry of entries) {
        assert.ok(entry.flags & 0x0800, `${entry.name}: имена файлов должны быть в UTF-8`);
        const source = fs.readFileSync(path.join(EXT, entry.name));
        assert.deepEqual(entry.data, source, `${entry.name}: содержимое отличается от extension/`);
    }

    const manifest = JSON.parse(entries.find(entry => entry.name === 'manifest.json').data.toString('utf8'));
    assert.equal(manifest.manifest_version, 3);

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kino-extension-zip-'));
    try {
        const outFile = path.join(tempDir, 'kinoshny-extension.zip');
        const built = buildExtensionZip({ extDir: EXT, outFile });
        assert.deepEqual(built.files, sourceFiles);
        assert.equal(built.bytes, committedBuffer.length);
        assert.deepEqual(fs.readFileSync(outFile), committedBuffer, 'ZIP в site/downloads устарел: выполните npm run build:extension');
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('архив не содержит личных данных, скрытых файлов и файлов вне расширения', () => {
    const entries = readZipEntries(fs.readFileSync(ZIP));
    const names = entries.map(entry => entry.name);

    for (const name of names) {
        assert.equal(name.startsWith('/') || name.includes('\\') || name.split('/').includes('..'), false, `${name}: недопустимый путь`);
        assert.equal(/(^|\/)\./.test(name), false, `${name}: скрытый файл`);
        assert.equal(/(snapshot|films-data|ratings-data|config|profile|cookies)/i.test(name) && name !== 'lib/snapshot.js', false, `${name}: лишний файл`);
    }

    assert.ok(names.includes('manifest.json'));
    assert.equal(names.some(name => /\.zip$/.test(name)), false, 'архив не должен включать сам себя');
});

test('страница установки расширения ведёт на готовый архив, использует относительные пути и объясняет шаги', () => {
    const html = fs.readFileSync(path.join(SITE, 'extension.html'), 'utf8');

    assert.match(html, /<a[^>]*href="downloads\/kinoshny-extension\.zip"[^>]*download="kinoshny-extension\.zip"/);
    assert.match(html, /<link rel="stylesheet" href="css\/ui\.css">/);
    assert.match(html, /<script src="js\/theme\.js"><\/script>/);
    assert.match(html, /<script src="js\/ui\.js"><\/script>/);
    assert.match(html, /<script src="js\/pwa\.js"><\/script>/);
    assert.match(html, /data-theme-toggle/);
    assert.match(html, /href="index\.html"/);
    assert.match(html, /href="ratings\.html"/);

    for (const text of [
        'edge://extensions',
        'chrome://extensions',
        'Режим разработчика',
        'Загрузить распакованное расширение',
        'manifest.json',
        'kinoshny-snapshot.json',
        'Импорт снимка',
        'kinopoisk.ru'
    ]) {
        assert.ok(html.includes(text), `страница установки: нет «${text}»`);
    }

    assert.equal(/https?:\/\//.test(html), false, 'страница установки не должна ссылаться на сторонние адреса');
    assert.equal(/(?:src|href)="\/(?!\/)/.test(html), false, 'абсолютные пути ломаются на GitHub Pages в подпапке');

    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]);
    for (const ref of refs) {
        assert.equal(/^(?:[a-z]+:)?\/\//i.test(ref), false, `внешняя ссылка ${ref}`);
        const target = ref.split(/[?#]/)[0];
        assert.ok(fs.existsSync(path.join(SITE, decodeURIComponent(target))), `нет локального файла ${ref}`);
    }

    assert.ok(fs.existsSync(path.join(SITE, 'downloads', 'kinoshny-extension.zip')));
});

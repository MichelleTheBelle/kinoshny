const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { trimLogFile, countLines, createLogger, DEFAULT_MAX_LINES } = require('../sync/logging.js');

function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kino-log-'));
    try {
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

test('DEFAULT_MAX_LINES равен 1000', () => {
    assert.equal(DEFAULT_MAX_LINES, 1000);
});

test('trimLogFile оставляет ровно maxLines последних строк', () => {
    withTempDir(dir => {
        const file = path.join(dir, 'test.log');

        // Файла нет — false.
        assert.equal(trimLogFile(file, 10), false);
        assert.equal(countLines(file), 0);

        // Короткий файл не трогаем.
        fs.writeFileSync(file, 'a\nb\nc\n', 'utf8');
        assert.equal(trimLogFile(file, 10), false);
        assert.equal(countLines(file), 3);

        // Длинный — обрезаем, сохраняя последние строки.
        const lines = Array.from({ length: 1300 }, (_, i) => `строка ${i + 1}`);
        fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
        assert.equal(trimLogFile(file), true);
        assert.equal(countLines(file), DEFAULT_MAX_LINES);

        const kept = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
        assert.equal(kept.length, 1000);
        assert.equal(kept[0], 'строка 301');
        assert.equal(kept[999], 'строка 1300');

        // Жёсткий лимит работает и для маленького maxLines.
        fs.writeFileSync(file, '1\n2\n3\n4\n5', 'utf8');
        assert.equal(trimLogFile(file, 2), true);
        assert.deepEqual(fs.readFileSync(file, 'utf8').trimEnd().split('\n'), ['4', '5']);

        // Пустой файл — false.
        fs.writeFileSync(file, '', 'utf8');
        assert.equal(trimLogFile(file, 2), false);
    });
});

test('createLogger пишет строки с временем и не даёт файлу расти больше лимита', () => {
    withTempDir(dir => {
        const file = path.join(dir, 'run.log');
        const log = createLogger(file, { maxLines: 5 });

        for (let i = 1; i <= 8; i++) log(`сообщение ${i}`);

        assert.equal(countLines(file), 5);
        const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
        assert.equal(lines.length, 5);
        assert.match(lines[0], /^\[\d{4}-\d{2}-\d{2}T.*Z\] сообщение 4$/);
        assert.match(lines[4], /^\[\d{4}-\d{2}-\d{2}T.*Z\] сообщение 8$/);
    });
});

test('createLogger обрезает существующий большой файл при старте', () => {
    withTempDir(dir => {
        const file = path.join(dir, 'run.log');
        fs.writeFileSync(file, Array.from({ length: 1200 }, (_, i) => `old ${i}`).join('\n') + '\n', 'utf8');

        const log = createLogger(file);
        log('новая строка');

        assert.equal(countLines(file), 1000);
        const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
        assert.equal(lines[999].includes('новая строка'), true);
    });
});

test('createLogger не падает, если каталог для лога недоступен', () => {
    const file = path.join(os.tmpdir(), 'kino-missing-dir-' + process.pid, 'sub', 'run.log');
    const log = createLogger(file);

    assert.equal(typeof log('текст'), 'string');
});

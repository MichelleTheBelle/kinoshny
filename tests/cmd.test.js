const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', 'profile', 'backups', 'debug']);

function findCmdFiles(dir, result = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            findCmdFiles(full, result);
        } else if (entry.name.toLowerCase().endsWith('.cmd')) {
            result.push(full);
        }
    }

    return result;
}

// cmd.exe разбирает .cmd по строкам и с одними \n (без \r) ломает
// комментарии с кириллицей: части строк пытаются выполниться как команды
// («'http:' is not recognized...»). Поэтому в .cmd нужны CRLF и нет BOM.
test('командные файлы .cmd используют CRLF и не содержат BOM', () => {
    const files = findCmdFiles(root);
    assert.ok(files.length > 0, 'не найдено ни одного .cmd');

    for (const file of files) {
        const buffer = fs.readFileSync(file);
        const text = buffer.toString('latin1');
        const relative = path.relative(root, file).replace(/\\/g, '/');

        assert.equal(buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF, false, `${relative}: UTF-8 BOM`);
        assert.ok(text.includes('\r\n'), `${relative}: нет ни одного CRLF`);

        const withoutCrlf = text.replace(/\r\n/g, '');
        assert.equal(withoutCrlf.includes('\n'), false, `${relative}: есть одиночные LF`);
        assert.equal(withoutCrlf.includes('\r'), false, `${relative}: есть одиночные CR`);
    }
});

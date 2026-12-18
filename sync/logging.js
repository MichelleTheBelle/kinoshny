// Общие функции для логов синхронизации.
// Держим в файле только последние maxLines строк, чтобы last-run.log
// и ratings-last-run.log не росли бесконечно.

const fs = require('fs');

const DEFAULT_MAX_LINES = 1000;

function trimLogFile(filePath, maxLines = DEFAULT_MAX_LINES) {
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        if (!content) return false;

        const lines = content.split(/\r?\n/);
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        if (lines.length <= maxLines) return false;

        fs.writeFileSync(filePath, lines.slice(-maxLines).join('\n') + '\n', 'utf8');
        return true;
    } catch {
        return false;
    }
}

function countLines(filePath) {
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        if (!content) return 0;

        const lines = content.split(/\r?\n/);
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        return lines.length;
    } catch {
        return 0;
    }
}

function createLogger(logFile, options = {}) {
    const maxLines = options.maxLines || DEFAULT_MAX_LINES;

    // Обрезаем при старте: даже если прошлый запуск упал, файл не разрастётся.
    trimLogFile(logFile, maxLines);
    let lineCount = countLines(logFile);

    return function log(...parts) {
        const line = `[${new Date().toISOString()}] ${parts.join(' ')}`;
        console.log(line);

        try {
            fs.appendFileSync(logFile, line + '\n');
            lineCount++;

            // Долгий запуск тоже не должен раздувать файл: держим ровно maxLines.
            if (lineCount > maxLines) {
                trimLogFile(logFile, maxLines);
                lineCount = countLines(logFile);
            }
        } catch {
            // лог — не критично
        }

        return line;
    };
}

module.exports = { trimLogFile, countLines, createLogger, DEFAULT_MAX_LINES };

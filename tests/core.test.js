const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../site/logic/core.js');

test('mean, median, std', () => {
    assert.equal(core.mean([]), 0);
    assert.equal(core.mean([1, 2, 3, 4]), 2.5);
    assert.equal(core.median([]), 0);
    assert.equal(core.median([3, 1, 2]), 2);
    assert.equal(core.median([4, 1, 2, 3]), 2.5);
    assert.equal(core.std([5]), 0);
    assert.ok(Math.abs(core.std([2, 4, 4, 4, 5, 5, 7, 9]) - Math.sqrt(32 / 7)) < 1e-12);
});

test('clamp и normalCdf', () => {
    assert.equal(core.clamp(5, 1, 10), 5);
    assert.equal(core.clamp(-3, 1, 10), 1);
    assert.equal(core.clamp(30, 1, 10), 10);
    assert.ok(Math.abs(core.normalCdf(0) - 0.5) < 1e-9);
    assert.ok(Math.abs(core.normalCdf(1.96) - 0.975) < 0.001);
    assert.ok(core.normalCdf(-100) < 0.001);
});

test('ratingWeight: свежие оценки весят больше, старые не обнуляются', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const at = yearsAgo => new Date(now - yearsAgo * core.YEAR_MS).toISOString();

    assert.equal(core.ratingWeight({ ratedAt: at(0) }, now), 1);
    assert.ok(Math.abs(core.ratingWeight({ ratedAt: at(5) }, now) - 0.5) < 1e-9);
    assert.ok(Math.abs(core.ratingWeight({ ratedAt: at(10) }, now) - 0.35) < 1e-9);
    assert.equal(core.ratingWeight({ ratedAt: '' }, now), 1);
    assert.equal(core.ratingWeight({}, now), 1);
    // Будущая дата считается свежей.
    assert.equal(core.ratingWeight({ ratedAt: at(-3) }, now), 1);
});

test('weightedMean учитывает свежесть оценок', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const items = [
        { rating: 10, ratedAt: new Date(now).toISOString() },
        { rating: 2, ratedAt: new Date(now - 15 * core.YEAR_MS).toISOString() } // вес 0.35
    ];
    const expected = (10 * 1 + 2 * 0.35) / 1.35;
    assert.ok(Math.abs(core.weightedMean(items, now) - expected) < 1e-9);
    assert.ok(core.weightedMean(items, now) > core.mean([10, 2]));
    assert.equal(core.weightedMean([], now), 0);
});

test('normalizeKey приводит регистр, ё и пробелы', () => {
    assert.equal(core.normalizeKey('  Ёлка   и Ёжик '), 'елка и ежик');
    assert.equal(core.normalizeKey(null), '');
    assert.equal(core.normalizeKey('Драма'), 'драма');
});

test('normalizeSearchText нормализует регистр, ё/е и пробелы', () => {
    assert.equal(core.normalizeSearchText('  ЁЖИК   В ТУМАНЕ '), 'ежик в тумане');
    assert.equal(core.normalizeSearchText('Пётр'), 'петр');
    assert.equal(core.normalizeSearchText(null), '');
});

test('getPlural и formatTotalWatchTime', () => {
    assert.equal(core.getPlural(1, 'день', 'дня', 'дней'), 'день');
    assert.equal(core.getPlural(2, 'день', 'дня', 'дней'), 'дня');
    assert.equal(core.getPlural(5, 'день', 'дня', 'дней'), 'дней');
    assert.equal(core.getPlural(11, 'день', 'дня', 'дней'), 'дней');
    assert.equal(core.getPlural(21, 'день', 'дня', 'дней'), 'день');

    assert.equal(core.formatTotalWatchTime(0), '0 минут');
    assert.equal(core.formatTotalWatchTime(61), '1 час, 1 минута');
    assert.equal(core.formatTotalWatchTime(2 * 1440 + 3 * 60 + 5), '2 дня, 3 часа, 5 минут');
    assert.equal(core.formatTotalWatchTime(2 * 1440 + 5 * 60), '2 дня, 5 часов');
});

test('formatDate и formatDateShort обрабатывают пустые и некорректные даты', () => {
    assert.equal(core.formatDate(''), '');
    assert.equal(core.formatDate('not-a-date'), '');
    assert.equal(core.formatDateShort(null), '');
    assert.ok(core.formatDate('2026-12-18T13:12:05.000Z').length > 5);
    assert.ok(core.formatDateShort('2026-12-18T13:12:05.000Z').length >= 8);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const utils = require('../site/utils.js');

test('normalizeText сжимает пробелы и обрезает края', () => {
    assert.equal(utils.normalizeText('  a   b\n\tc  '), 'a b c');
    assert.equal(utils.normalizeText(null), '');
    assert.equal(utils.normalizeText(undefined), '');
});

test('uniqBy убирает дубли по ключу, сохраняя порядок', () => {
    const items = [{ id: 1, name: 'a' }, { id: 1, name: 'b' }, { id: 2, name: 'c' }];
    assert.deepEqual(utils.uniqBy(items, item => item.id).map(item => item.name), ['a', 'c']);
});

test('escapeHtml экранирует спецсимволы', () => {
    assert.equal(utils.escapeHtml('<b class="x">&\'</b>'), '&lt;b class=&quot;x&quot;&gt;&amp;&#39;&lt;/b&gt;');
    assert.equal(utils.escapeHtml(null), 'null');
});

test('debounce откладывает вызов и передаёт последние аргументы', async () => {
    const calls = [];
    const fn = utils.debounce(value => calls.push(value), 25);

    fn('a');
    fn('b');
    fn('c');
    assert.deepEqual(calls, []);

    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(calls, ['c']);
});

test('debounce: cancel отменяет вызов, flush выполняет сразу', () => {
    const calls = [];
    const fn = utils.debounce(value => calls.push(value), 1000);

    fn(1);
    fn.cancel();
    fn.flush();
    assert.deepEqual(calls, []);

    fn(2);
    fn.flush();
    assert.deepEqual(calls, [2]);

    assert.throws(() => utils.debounce(null), TypeError);
});

test('utils.js в браузере без CommonJS выставляет глобальные функции', () => {
    const context = {};
    context.self = context;
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(root, 'site', 'utils.js'), 'utf8'), context);

    assert.equal(typeof context.normalizeText, 'function');
    assert.equal(typeof context.uniqBy, 'function');
    assert.equal(typeof context.escapeHtml, 'function');
    assert.equal(typeof context.KinoUtils.debounce, 'function');
    assert.equal(context.KinoUtils.normalizeText(' a  b '), 'a b');
});

test('logic-модули загружаются как браузерные скрипты по порядку', () => {
    const context = {};
    context.self = context;
    vm.createContext(context);

    for (const file of ['utils.js', 'logic/core.js', 'logic/films.js', 'logic/forecast.js', 'logic/snapshot.js']) {
        vm.runInContext(fs.readFileSync(path.join(root, 'site', file), 'utf8'), context, { filename: file });
    }

    assert.equal(typeof context.KinoLogic.core.mean, 'function');
    assert.equal(typeof context.KinoLogic.films.filterFilms, 'function');
    assert.equal(typeof context.KinoLogic.forecast.buildForecast, 'function');
    assert.equal(typeof context.KinoLogic.snapshot.buildSnapshot, 'function');
    assert.equal(context.KinoLogic.films.normalizeCountries('США, СССР').join(','), 'США,СССР');
    assert.equal(context.KinoLogic.films.normalizeGenres('драма, 2020').length, 1);
});

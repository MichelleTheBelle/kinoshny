const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const themeSource = fs.readFileSync(path.join(root, 'site/js/theme.js'), 'utf8');

function createButton() {
    const attrs = {};
    const icon = { textContent: '' };

    return {
        attrs,
        icon,
        title: '',
        setAttribute(name, value) { attrs[name] = String(value); },
        getAttribute(name) { return name in attrs ? attrs[name] : null; },
        querySelector(selector) { return selector === '[data-theme-icon]' ? icon : null; }
    };
}

function loadTheme({ stored = null, systemDark = false } = {}) {
    const storage = new Map();
    if (stored !== null) storage.set('kinoTheme', stored);

    const attrs = {};
    const buttons = [createButton()];
    const mediaListeners = [];
    const document = {
        readyState: 'complete',
        documentElement: {
            style: {},
            setAttribute(name, value) { attrs[name] = String(value); },
            getAttribute(name) { return name in attrs ? attrs[name] : null; }
        },
        querySelectorAll(selector) {
            return selector === '[data-theme-toggle]' ? buttons : [];
        },
        addEventListener() {}
    };

    const context = {
        document,
        localStorage: {
            getItem(key) { return storage.has(key) ? storage.get(key) : null; },
            setItem(key, value) { storage.set(key, String(value)); }
        },
        matchMedia(query) {
            return {
                matches: query.includes('dark') ? systemDark : false,
                addEventListener(type, handler) {
                    if (type === 'change') mediaListeners.push(handler);
                }
            };
        }
    };

    context.window = context;
    context.self = context;
    vm.createContext(context);
    vm.runInContext(themeSource, context, { filename: 'js/theme.js' });

    return { context, storage, attrs, buttons, mediaListeners };
}

test('тема: без сохранённого выбора берётся системная', () => {
    const light = loadTheme();
    assert.equal(light.attrs['data-theme'], 'light');
    assert.equal(light.buttons[0].attrs['aria-pressed'], 'false');
    assert.equal(light.buttons[0].icon.textContent, '🌙');

    const dark = loadTheme({ systemDark: true });
    assert.equal(dark.attrs['data-theme'], 'dark');
    assert.equal(dark.buttons[0].attrs['aria-pressed'], 'true');
    assert.equal(dark.buttons[0].attrs['aria-label'], 'Включить светлую тему');
    assert.equal(dark.buttons[0].icon.textContent, '☀️');
});

test('тема: сохранённый выбор важнее системного', () => {
    const loaded = loadTheme({ stored: 'dark', systemDark: false });
    assert.equal(loaded.attrs['data-theme'], 'dark');
    assert.equal(loaded.buttons[0].attrs['aria-pressed'], 'true');

    const invalid = loadTheme({ stored: 'sepia', systemDark: true });
    assert.equal(invalid.attrs['data-theme'], 'dark');
    assert.equal(invalid.storage.get('kinoTheme'), 'sepia');
});

test('тема: toggle и set сохраняют выбор в localStorage', () => {
    const loaded = loadTheme({ stored: 'dark', systemDark: false });

    assert.equal(loaded.context.KinoTheme.get(), 'dark');
    assert.equal(loaded.context.KinoTheme.toggle(), 'light');
    assert.equal(loaded.attrs['data-theme'], 'light');
    assert.equal(loaded.storage.get('kinoTheme'), 'light');
    assert.equal(loaded.buttons[0].attrs['aria-pressed'], 'false');
    assert.equal(loaded.buttons[0].icon.textContent, '🌙');

    assert.equal(loaded.context.KinoTheme.set('dark'), 'dark');
    assert.equal(loaded.storage.get('kinoTheme'), 'dark');
    assert.equal(loaded.context.KinoTheme.set('invalid'), 'light');
});

test('тема: следит за системной, пока пользователь не выбрал свою', () => {
    const loaded = loadTheme({ systemDark: false });
    assert.equal(loaded.attrs['data-theme'], 'light');

    loaded.mediaListeners[0]({ matches: true });
    assert.equal(loaded.attrs['data-theme'], 'dark');

    loaded.context.KinoTheme.set('light');
    loaded.mediaListeners[0]({ matches: true });
    assert.equal(loaded.attrs['data-theme'], 'light');
});

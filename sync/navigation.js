// Навигация с повторами: Кинопоиск иногда не отвечает на первую загрузку
// (особенно сразу после выхода компьютера из сна), хотя сеть уже работает.
// Повторяем goto несколько раз, прежде чем считать запуск неудачным.

async function gotoWithRetry(page, url, options = {}) {
    const {
        attempts = 3,
        timeout = 90000,
        delayMs = 5000,
        waitUntil = 'domcontentloaded',
        log = () => {}
    } = options;

    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            await page.goto(url, { waitUntil, timeout });
            return;
        } catch (error) {
            lastError = error;
            log(`Загрузка ${url}: попытка ${attempt}/${attempts} не удалась (${error.message.split('\n')[0]})`);

            if (attempt < attempts) {
                await page.waitForTimeout(delayMs);
            }
        }
    }

    throw lastError;
}

module.exports = { gotoWithRetry };

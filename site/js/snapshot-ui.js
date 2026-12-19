// Импорт и экспорт снимка Кинопоиска (KinoSnapshot v1) — общий код обеих страниц.
// Кнопки в разметке вызывают openSnapshotImport(), importSnapshotFile(event),
// exportSnapshot(); страница регистрирует обработчик применения снимка через
// KinoSnapshotUI.setApplyHandler(fn).
(function (root) {
    const MAX_FILE_BYTES = 50 * 1024 * 1024;
    let applyHandler = null;

    function toast(message, type = 'info') {
        if (root.KinoUI && typeof root.KinoUI.toast === 'function') {
            root.KinoUI.toast(message, { type });
        }
    }

    function snapshotLogic() {
        return root.KinoLogic && root.KinoLogic.snapshot ? root.KinoLogic.snapshot : null;
    }

    function setApplyHandler(handler) {
        applyHandler = typeof handler === 'function' ? handler : null;
    }

    function openImport() {
        const input = root.document && root.document.getElementById('snapshotFile');
        if (!input) return;
        input.value = '';
        input.click();
    }

    function readFileText(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(new Error('не удалось прочитать файл'));
            reader.readAsText(file);
        });
    }

    async function importFile(file) {
        const logic = snapshotLogic();
        if (!logic) {
            toast('Модуль снимков не загружен.', 'error');
            return { ok: false, code: 'NO_LOGIC' };
        }
        if (!file) return { ok: false, code: 'NO_FILE' };

        if (Number(file.size) > MAX_FILE_BYTES) {
            toast('Файл слишком большой для снимка (больше 50 МБ).', 'error');
            return { ok: false, code: 'TOO_LARGE' };
        }

        let text;
        try {
            text = await readFileText(file);
        } catch (error) {
            toast('Не удалось прочитать файл: ' + error.message, 'error');
            return { ok: false, code: 'READ_ERROR' };
        }

        const parsed = logic.parseSnapshot(text);
        if (!parsed.ok) {
            toast(parsed.error, 'error');
            return parsed;
        }

        const snapshot = parsed.snapshot;
        const stats = logic.snapshotStats(snapshot);
        const store = root.KinoSnapshots;

        // Если в новом снимке только одна секция (например, только оценки),
        // прежняя вторая секция в браузере сохраняется — не затираем её.
        let toStore = snapshot;
        let keptSections = false;
        let keptFullWatchlist = false;

        if (store && typeof store.save === 'function') {
            try {
                const existing = typeof store.load === 'function' ? await store.load() : null;
                const previous = existing && existing.snapshot;

                if (previous) {
                    const merged = { ...snapshot };
                    for (const section of ['watchlist', 'ratings']) {
                        if (!merged[section] && previous[section]) {
                            merged[section] = previous[section];
                            keptSections = true;
                        }
                    }

                    // Неполный список из импортируемого снимка не должен затирать
                    // ранее сохранённый полный список в IndexedDB.
                    if (
                        merged.watchlist
                        && merged.watchlist.complete === false
                        && previous.watchlist
                        && previous.watchlist.complete === true
                    ) {
                        merged.watchlist = previous.watchlist;
                        keptFullWatchlist = true;
                    }

                    if (keptSections || keptFullWatchlist) toStore = merged;
                }

                const saved = await store.save(toStore);

                if (saved && saved.ok === false) {
                    toast('Снимок не удалось сохранить в браузере — данные могут пропасть после закрытия вкладки.', 'warning');
                } else if (saved && saved.persistent === false) {
                    toast('Снимок загружен, но браузер не сохранил его надолго: после закрытия вкладки данные могут пропасть.', 'warning');
                }

                if (typeof store.persist === 'function') await store.persist();
            } catch {
                toast('Снимок не удалось сохранить в браузере — данные доступны до закрытия вкладки.', 'warning');
            }
        }

        // Страница получает исходный импортированный снимок (не toStore),
        // чтобы применить именно то, что выбрал пользователь.
        if (applyHandler) await applyHandler(snapshot, { stats });

        const parts = [];
        if (stats.hasWatchlist) parts.push(`фильмов: ${stats.films}`);
        if (stats.hasRatings) parts.push(`оценок: ${stats.ratings}`);
        const keptNote = keptSections ? ' Прежние данные из другой секции сохранены.' : '';
        const partialNote = keptFullWatchlist
            ? ' Прежний полный список «Буду смотреть» сохранён в браузере: новый снимок неполный.'
            : '';
        toast(`Снимок загружен (${parts.join(', ')}).${keptNote}${partialNote}`, keptFullWatchlist ? 'warning' : 'success');

        return { ok: true, snapshot, stats };
    }

    function importFromInput(event) {
        const input = event && event.target;
        const file = input && input.files ? input.files[0] : null;
        if (input) input.value = '';
        return importFile(file);
    }

    async function exportSnapshot() {
        const logic = snapshotLogic();
        const source = root.KinoDataSource;

        if (!logic || !source) {
            toast('Модуль снимков не загружен.', 'error');
            return { ok: false };
        }

        try {
            const gathered = await source.gatherPayloads();
            const snapshot = logic.buildSnapshot({
                watchlist: gathered.watchlist.payload,
                ratings: gathered.ratings.payload,
                source: 'export'
            });

            if (!snapshot) {
                toast('Нет данных для экспорта: сначала синхронизируйте Кинопоиск или импортируйте снимок.', 'warning');
                return { ok: false };
            }

            const content = JSON.stringify(snapshot, null, 2);
            const blob = new Blob([content], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const link = root.document.createElement('a');
            link.href = url;
            link.download = logic.EXPORT_FILENAME;
            root.document.body.appendChild(link);
            link.click();
            root.document.body.removeChild(link);
            setTimeout(() => URL.revokeObjectURL(url), 1000);

            const stats = logic.snapshotStats(snapshot);
            toast(`Снимок сохранён: фильмов ${stats.films}, оценок ${stats.ratings}.`, 'success');
            return { ok: true, snapshot };
        } catch (error) {
            toast('Не удалось экспортировать снимок: ' + error.message, 'error');
            return { ok: false };
        }
    }

    root.openSnapshotImport = openImport;
    root.importSnapshotFile = importFromInput;
    root.exportSnapshot = exportSnapshot;

    root.KinoSnapshotUI = {
        setApplyHandler,
        openImport,
        importFile,
        importFromInput,
        exportSnapshot
    };
})(window);

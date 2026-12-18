// Скачивание текстового файла (снимка) средствами браузера, без chrome.downloads.
(function (root, factory) {
    const api = factory(root);

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.KinoDownload = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    function downloadText(filename, text, mime = 'application/json;charset=utf-8') {
        if (!root || !root.document || typeof root.Blob !== 'function') {
            throw new Error('Скачивание доступно только в браузере');
        }

        const blob = new root.Blob([text], { type: mime });
        const url = root.URL.createObjectURL(blob);
        const link = root.document.createElement('a');

        link.href = url;
        link.download = filename;
        link.rel = 'noopener';
        link.style.display = 'none';
        root.document.body.appendChild(link);
        link.click();
        link.remove();

        root.setTimeout(() => {
            try {
                root.URL.revokeObjectURL(url);
            } catch {
                // ссылка уже могла быть освобождена
            }
        }, 60000);
    }

    return { downloadText };
});

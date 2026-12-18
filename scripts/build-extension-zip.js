// Собирает готовый архив расширения для страницы установки:
// site/downloads/kinoshny-extension.zip из папки extension/.
// Без внешних зависимостей: минимальный ZIP-писатель на встроенном zlib.
//
// Запуск: node scripts/build-extension-zip.js
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const OUT_FILE = path.join(ROOT, 'site', 'downloads', 'kinoshny-extension.zip');

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let value = i;
        for (let bit = 0; bit < 8; bit++) {
            value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
        }
        table[i] = value >>> 0;
    }
    return table;
})();

function crc32(buffer) {
    let crc = 0xffffffff;
    for (let i = 0; i < buffer.length; i++) {
        crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function listFiles(dir, prefix = '') {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter(entry => !entry.name.startsWith('.'))
        .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
    const files = [];

    for (const entry of entries) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);

        if (entry.isDirectory()) files.push(...listFiles(full, relative));
        else if (entry.isFile()) files.push({ name: relative, file: full });
    }

    return files;
}

function buildZipBuffer(entries) {
    const chunks = [];
    const central = [];
    let offset = 0;

    for (const { name, data } of entries) {
        const nameBytes = Buffer.from(name, 'utf8');
        const checksum = crc32(data);
        const deflated = zlib.deflateRawSync(data, { level: 9 });
        const useDeflate = deflated.length < data.length;
        const method = useDeflate ? 8 : 0;
        const payload = useDeflate ? deflated : data;
        const flags = 0x0800; // имена файлов в UTF-8

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0x0021, 12); // 1980-01-01: архив воспроизводим
        local.writeUInt32LE(checksum, 14);
        local.writeUInt32LE(payload.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);
        local.writeUInt16LE(0, 28);
        chunks.push(local, nameBytes, payload);

        const directory = Buffer.alloc(46);
        directory.writeUInt32LE(0x02014b50, 0);
        directory.writeUInt16LE(0x0314, 4);
        directory.writeUInt16LE(20, 6);
        directory.writeUInt16LE(flags, 8);
        directory.writeUInt16LE(method, 10);
        directory.writeUInt16LE(0, 12);
        directory.writeUInt16LE(0x0021, 14);
        directory.writeUInt32LE(checksum, 16);
        directory.writeUInt32LE(payload.length, 20);
        directory.writeUInt32LE(data.length, 24);
        directory.writeUInt16LE(nameBytes.length, 28);
        directory.writeUInt16LE(0, 30);
        directory.writeUInt16LE(0, 32);
        directory.writeUInt16LE(0, 34);
        directory.writeUInt16LE(0, 36);
        directory.writeUInt32LE((0o100644 << 16) >>> 0, 38);
        directory.writeUInt32LE(offset, 42);
        central.push(directory, nameBytes);

        offset += local.length + nameBytes.length + payload.length;
    }

    const centralBytes = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBytes.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);

    return Buffer.concat([...chunks, centralBytes, end]);
}

function buildExtensionZip(options = {}) {
    const extDir = options.extDir || EXT_DIR;
    const outFile = options.outFile || OUT_FILE;
    const files = listFiles(extDir);

    if (!files.some(item => item.name === 'manifest.json')) {
        throw new Error('В extension/ нет manifest.json');
    }

    const entries = files.map(item => ({
        name: item.name,
        data: fs.readFileSync(item.file)
    }));
    const zip = buildZipBuffer(entries);

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, zip);

    return {
        outFile,
        bytes: zip.length,
        files: entries.map(entry => entry.name)
    };
}

if (require.main === module) {
    const result = buildExtensionZip();
    console.log(
        `Собран ${path.relative(ROOT, result.outFile)}: ` +
        `${result.files.length} файлов, ${result.bytes} байт`
    );
}

module.exports = { buildExtensionZip, listFiles, buildZipBuffer, crc32 };

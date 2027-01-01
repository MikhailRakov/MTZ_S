// Вьювер .vtr файлов (VTK XML RectilinearGrid)
// Парсит XML, извлекает координаты и значения удельного сопротивления
// и отображает 3D модель через единый модальный viewer.
import { showModelViewer } from './viewerModal.js';
import { t } from '../i18n/i18n.js';

// Парсит содержимое .vtr файла и возвращает модель в формате,
// который понимает ResultViewer ({nX, nY, nZ, xCells, yCells, zCells, rhoValues})
export async function parseVtrFile(xmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror')) {
        throw new Error(t('Некорректный XML в .vtr файле'));
    }

    const grid = doc.querySelector('RectilinearGrid');
    const piece = doc.querySelector('Piece');
    if (!grid || !piece) {
        throw new Error(t('Файл не похож на VTK RectilinearGrid (.vtr)'));
    }

    // Атрибут compressor обычно лежит на корневом <VTKFile>, а не на каждом DataArray
    const compressor = doc.documentElement?.getAttribute('compressor') || null;

    // Extent: "x0 x1 y0 y1 z0 z1" — индексы узлов
    const extentAttr = piece.getAttribute('Extent') || grid.getAttribute('WholeExtent');
    if (!extentAttr) {
        throw new Error(t('Не найден атрибут Extent в .vtr файле'));
    }
    const ext = extentAttr.trim().split(/\s+/).map(Number);
    let nX = ext[1] - ext[0];
    let nY = ext[3] - ext[2];
    let nZ = ext[5] - ext[4];

    // Координатные массивы (узлы): X, Y, Z
    const coordEls = doc.querySelectorAll('Coordinates > DataArray');
    if (coordEls.length < 3) {
        throw new Error(t('Не найдены координатные массивы (Coordinates)'));
    }
    const xCoords = await readDataArray(coordEls[0], doc, compressor);
    const yCoords = await readDataArray(coordEls[1], doc, compressor);
    const zCoords = await readDataArray(coordEls[2], doc, compressor);

    // Если координат не совпадает с Extent — доверяем координатам
    if (xCoords.length !== nX + 1) nX = Math.max(1, xCoords.length - 1);
    if (yCoords.length !== nY + 1) nY = Math.max(1, yCoords.length - 1);
    if (zCoords.length !== nZ + 1) nZ = Math.max(1, zCoords.length - 1);

    // Данные ячеек: ищем массив с именем, содержащим 'rho' (сопротивление),
    // иначе берём первый попавшийся
    const cellDataEls = doc.querySelectorAll('CellData > DataArray');
    if (cellDataEls.length === 0) {
        throw new Error(t('В .vtr файле нет данных ячеек (CellData)'));
    }
    const valueEl =
        Array.from(cellDataEls).find(el => (el.getAttribute('Name') || '').toLowerCase().includes('rho')) ||
        cellDataEls[0];

    const rhoValues = await readDataArray(valueEl, doc, compressor);
    if (rhoValues.length < nX * nY * nZ) {
        throw new Error(t(`Недостаточно значений данных: ${rhoValues.length} из ${nX * nY * nZ}`));
    }

    return {
        nX, nY, nZ,
        xCells: toCellSizes(xCoords),
        yCells: toCellSizes(yCoords),
        zCells: toCellSizes(zCoords),
        rhoValues,
        dataName: valueEl.getAttribute('Name') || 'data'
    };
}

// Открывает единое модальное окно с 3D визуализацией .vtr файла
export async function showVtrViewer(vtrText, fileName) {
    await showModelViewer(
        () => parseVtrFile(vtrText),
        { title: `3D Визуализация: ${fileName}` }
    );
}

// === Вспомогательные функции парсинга VTK XML ===

// === Inline Web Worker для тяжёлых операций парсинга ===
// Выносит CPU-intensive работу (парсинг чисел из текста, zlib-декомпрессию)
// из main thread, чтобы не блокировать UI на мобильных / слабых устройствах.
const _vtrWorkerCode = `
self.onmessage = async function(e) {
    const { id, task, data } = e.data;
    try {
        if (task === 'parseNumbers') {
            // Парсинг чисел из текста (ascii format DataArray)
            const text = data.text;
            const parts = text.trim().split(/\\s+/);
            const result = new Float64Array(parts.length);
            for (let i = 0; i < parts.length; i++) result[i] = +parts[i];
            self.postMessage({ id, buffer: result.buffer }, [result.buffer]);
        } else if (task === 'decompress') {
            // Zlib-декомпрессия через DecompressionStream
            const bytes = new Uint8Array(data.bytes);
            const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
            const buffer = await new Response(stream).arrayBuffer();
            self.postMessage({ id, buffer }, [buffer]);
        } else if (task === 'typedConvert') {
            // Конвертация ArrayBuffer в нужный TypedArray → Float64Array
            const buf = data.buffer;
            const type = data.type;
            let arr;
            switch (type) {
                case 'Float64': case 'Double':
                    arr = new Float64Array(buf); break;
                case 'Int32':
                    arr = new Int32Array(buf); break;
                case 'Float32': case 'Float': default:
                    arr = new Float32Array(buf); break;
            }
            const out = new Float64Array(arr.length);
            for (let i = 0; i < arr.length; i++) out[i] = arr[i];
            self.postMessage({ id, buffer: out.buffer }, [out.buffer]);
        }
    } catch (err) {
        self.postMessage({ id, error: err.message || String(err) });
    }
};
`;

let _vtrWorker = null;
let _vtrWorkerReqId = 0;
const _vtrWorkerCallbacks = new Map();

function _getVtrWorker() {
    if (_vtrWorker) return _vtrWorker;
    try {
        const blob = new Blob([_vtrWorkerCode], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        _vtrWorker = new Worker(url);
        URL.revokeObjectURL(url);
        _vtrWorker.onmessage = (e) => {
            const { id, buffer, error } = e.data;
            const cb = _vtrWorkerCallbacks.get(id);
            if (cb) {
                _vtrWorkerCallbacks.delete(id);
                if (error) cb.reject(new Error(error));
                else cb.resolve(buffer);
            }
        };
        _vtrWorker.onerror = (err) => {
            console.warn('[VTR WORKER] Worker error, falling back to main thread:', err);
            _vtrWorker.terminate();
            _vtrWorker = null;
            // Reject all pending
            for (const [id, cb] of _vtrWorkerCallbacks) {
                cb.reject(new Error('Worker terminated'));
            }
            _vtrWorkerCallbacks.clear();
        };
        return _vtrWorker;
    } catch (err) {
        console.warn('[VTR WORKER] Cannot create worker, using main thread:', err);
        return null;
    }
}

function _workerTask(task, data, transferables) {
    return new Promise((resolve, reject) => {
        const worker = _getVtrWorker();
        if (!worker) { reject(new Error('No worker')); return; }
        const id = ++_vtrWorkerReqId;
        _vtrWorkerCallbacks.set(id, { resolve, reject });
        worker.postMessage({ id, task, data }, transferables || []);
    });
}

/** Парсит числа из текста в worker (fallback: main thread). */
async function parseNumbersInWorker(text) {
    try {
        const buf = await _workerTask('parseNumbers', { text });
        return new Float64Array(buf);
    } catch (_) {
        // Fallback: main thread
        return text.trim().split(/\s+/).filter(Boolean).map(Number);
    }
}

/** Декомпрессия zlib в worker (fallback: main thread). */
async function decompressInWorker(bytes) {
    try {
        const copy = new Uint8Array(bytes); // can't transfer shared buffer
        const buf = await _workerTask('decompress', { bytes: copy.buffer }, [copy.buffer]);
        return new Uint8Array(buf);
    } catch (_) {
        return decompressZlib(bytes);
    }
}

/** Конвертация typed array в worker (fallback: main thread). */
async function typedConvertInWorker(buffer, type) {
    try {
        const copy = buffer.slice(0);
        const buf = await _workerTask('typedConvert', { buffer: copy, type }, [copy]);
        return Array.from(new Float64Array(buf));
    } catch (_) {
        return typedArrayToArray(buffer, type);
    }
}

// Читает DataArray в зависимости от формата: ascii, binary (inline base64), appended.
// Если у элемента есть атрибут compressor (например, "vtkZLibDataCompressor") —
// либо на самом DataArray, либо на корневом <VTKFile>, — данные лежат в формате
// сжатых блоков VTK и читаются отдельно.
// Тяжёлые операции (парсинг чисел, декомпрессия) вынесены в Web Worker.
function readDataArray(el, doc, fileCompressor) {
    const format = el.getAttribute('format') || 'ascii';
    const type = el.getAttribute('type') || 'Float32';
    const compressor = el.getAttribute('compressor') || fileCompressor;

    if (format === 'ascii') {
        // Тяжёлая операция — вынесена в Web Worker для неблокирующего UI
        return parseNumbersInWorker(el.textContent);
    }

    if (format === 'binary') {
        const bytes = base64ToBytes(el.textContent.trim());
        if (compressor) {
            return readCompressedDataArray(bytes, type);
        }
        return decodeBlock(bytes, type);
    }

    if (format === 'appended') {
        const appendedBytes = getAppendedBytes(doc);
        if (!appendedBytes) {
            throw new Error(t('Не найден блок AppendedData для format="appended"'));
        }
        const offset = parseInt(el.getAttribute('offset') || '0', 10);
        const data = appendedBytes.subarray(offset);
        if (compressor) {
            return readCompressedDataArray(data, type);
        }
        return decodeBlock(data, type);
    }

    throw new Error(t(`Не поддерживаемый формат данных: ${format}`));
}

// Бинарный блок начинается с 4-байтового заголовка (размер данных в байтах)
function decodeBlock(bytes, type) {
    if (bytes.length < 4) {
        throw new Error(t('Слишком короткий бинарный блок'));
    }
    const headerView = new DataView(bytes.buffer, bytes.byteOffset, 4);
    const dataSize = headerView.getUint32(0, true);

    // Копируем в новый буфер, чтобы гарантировать выравнивание для TypedArray
    const data = bytes.buffer.slice(bytes.byteOffset + 4, bytes.byteOffset + 4 + dataSize);

    return typedConvertInWorker(data, type);
}

function typedArrayToArray(buffer, type) {
    switch (type) {
        case 'Float64':
        case 'Double':
            return Array.from(new Float64Array(buffer));
        case 'Int32':
            return Array.from(new Int32Array(buffer));
        case 'Int64':
            return Array.from(new BigInt64Array(buffer), Number);
        case 'Float32':
        case 'Float':
        default:
            return Array.from(new Float32Array(buffer));
    }
}

// Распаковывает сжатые данные VTK (vtkZLibDataCompressor):
// заголовок = [numBlocks:u32, maxBlockSize:u32, lastBlockUncompressedSize:u32,
//               compressedSize[0..numBlocks-1]:u32],
// затем numBlocks zlib-блоков, лежащих подряд.
async function readCompressedDataArray(bytes, type) {
    if (bytes.length < 12) {
        throw new Error(t('Слишком короткий сжатый блок VTK'));
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const numBlocks = view.getUint32(0, true);
    const maxBlockSize = view.getUint32(4, true);
    const lastBlockUncompressedSize = view.getUint32(8, true);
    if (numBlocks === 0 || numBlocks > 1_000_000) {
        throw new Error(t(`Подозрительное число блоков: ${numBlocks}`));
    }

    const headerSize = 12 + numBlocks * 4;
    if (bytes.length < headerSize) {
        throw new Error(t('Обрезанный заголовок сжатого блока VTK'));
    }
    const sizes = [];
    for (let i = 0; i < numBlocks; i++) {
        sizes.push(view.getUint32(12 + i * 4, true));
    }

    // Суммарный распакованный размер
    const totalUncompressed = maxBlockSize * (numBlocks - 1) + lastBlockUncompressedSize;
    const result = new Uint8Array(totalUncompressed);
    let outOffset = 0;
    let inOffset = headerSize;
    for (let i = 0; i < numBlocks; i++) {
        const sz = sizes[i];
        const compressed = bytes.subarray(inOffset, inOffset + sz);
        inOffset += sz;
        const expected = (i === numBlocks - 1) ? lastBlockUncompressedSize : maxBlockSize;
        const decompressed = await decompressZlib(compressed, expected);
        result.set(decompressed, outOffset);
        outOffset += decompressed.length;
    }

    return typedConvertInWorker(result.buffer, type);
}

// Декодирует zlib-обёртку (0x78 0x9c/0x01/0x5e и т.п.) через браузерный DecompressionStream.
async function decompressZlib(bytes, expectedSize) {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error(t('Браузер не поддерживает DecompressionStream (нужен Chrome 80+, Firefox 113+, Safari 16.4+)'));
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    const buffer = await new Response(stream).arrayBuffer();
    const out = new Uint8Array(buffer);
    if (expectedSize != null && out.length !== expectedSize) {
        throw new Error(t(`Размер после распаковки ${out.length} не совпадает с ожидаемым ${expectedSize}`));
    }
    return out;
}

// Извлекает байты из блока AppendedData (поддерживается encoding="base64")
function getAppendedBytes(doc) {
    const appended = doc.querySelector('AppendedData');
    if (!appended) return null;

    const encoding = appended.getAttribute('encoding') || 'base64';
    if (encoding !== 'base64') {
        throw new Error(t('Поддерживается только base64-кодирование AppendedData'));
    }

    // Содержимое начинается с символа "_"
    const text = appended.textContent.trim().replace(/^_/, '');
    return base64ToBytes(text);
}

function base64ToBytes(base64) {
    // В XML тексте внутри блоков встречаются переносы строк и пробелы —
    // убираем их все, иначе atob бросает InvalidCharacterError.
    const clean = base64.replace(/\s+/g, '');

    // Обычный случай: один корректный base64-блоб (format="binary" у DataArray).
    // atob спокойно переваривает padding "==" в конце строки.
    try {
        return decodeBase64Chunk(clean);
    } catch (e) {
        // падаем в ветку для сцепленных фрагментов ниже
    }

    // Сцепленные base64-фрагменты (AppendedData с несколькими блоками):
    // '=' в base64 — только padding, данных не несёт, поэтому режем по нему
    // и дописываем каждому куску ровно столько '=', сколько не хватает
    // до кратности 4 (а не всегда "==", как было раньше).
    const parts = clean.split('=').filter(Boolean);
    const buffers = [];
    let totalLen = 0;
    for (const part of parts) {
        const pad = (4 - (part.length % 4)) % 4;
        const decoded = decodeBase64Chunk(part + '='.repeat(pad));
        buffers.push(decoded);
        totalLen += decoded.length;
    }
    const out = new Uint8Array(totalLen);
    let off = 0;
    for (const b of buffers) {
        out.set(b, off);
        off += b.length;
    }
    return out;
}

function decodeBase64Chunk(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

// Размеры ячеек из координат узлов. Берём модуль разности — на случай,
// если координаты записаны в порядке убывания (например, отметки высоты)
function toCellSizes(coords) {
    const cells = [];
    for (let i = 1; i < coords.length; i++) {
        cells.push(Math.abs(coords[i] - coords[i - 1]));
    }
    return cells;
}
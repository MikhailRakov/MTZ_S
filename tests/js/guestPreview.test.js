import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    PREVIEW_ZIP_URL,
    selectPreviewVtrNames,
} from '../../front/js/utils/guestPreview.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRONT = path.join(HERE, '..', '..', 'front');

test('guest preview: отбирает только .vtr из архива', () => {
    const names = selectPreviewVtrNames([
        'model_000.vtr',
        'README.txt',
        'model_001.VTR',
        '',
        null,
        42,
        'folder/other.vtr',
    ]);
    assert.deepEqual(names, [
        'folder/other.vtr',
        'model_000.vtr',
        'model_001.VTR',
    ]);
});

test('guest preview: сортирует модели в числовом порядке (model_000…model_012)', () => {
    const shuffled = ['model_010.vtr', 'model_002.vtr', 'model_012.vtr', 'model_000.vtr', 'model_001.vtr'];
    const sorted = selectPreviewVtrNames(shuffled);
    assert.deepEqual(sorted, [
        'model_000.vtr',
        'model_001.vtr',
        'model_002.vtr',
        'model_010.vtr',
        'model_012.vtr',
    ]);
    // По умолчанию показывается последняя (итоговая) модель
    assert.equal(sorted[sorted.length - 1], 'model_012.vtr');
});

test('guest preview: пустой или некорректный список даёт пустой результат', () => {
    assert.deepEqual(selectPreviewVtrNames([]), []);
    assert.deepEqual(selectPreviewVtrNames(null), []);
    assert.deepEqual(selectPreviewVtrNames('model_000.vtr'), []);
});

test('guest preview: preview.zip лежит в front/ и отдаётся по /preview.zip', () => {
    assert.equal(PREVIEW_ZIP_URL, '/preview.zip');
    const zipPath = path.join(FRONT, 'preview.zip');
    assert.ok(fs.existsSync(zipPath), 'front/preview.zip должен существовать');
    const buf = fs.readFileSync(zipPath);
    assert.ok(buf.length > 0, 'архив не должен быть пустым');
    assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK', 'файл должен быть zip-архивом');
});

test('guest preview: dashboard.html содержит кнопку входа и секцию предпросмотра', () => {
    const html = fs.readFileSync(path.join(FRONT, 'dashboard.html'), 'utf8');
    assert.ok(html.includes('id="google-login-btn"'), 'кнопка входа в шапке');
    assert.ok(html.includes('id="guest-preview-section"'), 'секция гостевого предпросмотра');
    assert.ok(html.includes('id="guest-preview-viewer"'), 'контейнер вьювера');
    assert.ok(!/href=["'][^"']*login\.html/.test(html), 'dashboard.html не должен ссылаться на login.html');
});

test('guest preview: статика login.html удалена', () => {
    assert.ok(!fs.existsSync(path.join(FRONT, 'login.html')), 'front/login.html удалён');
});

test('guest preview: гостевой вьювер содержит фильтр сопротивления', () => {
    const src = fs.readFileSync(path.join(FRONT, 'js', 'utils', 'guestPreview.js'), 'utf8');
    assert.ok(src.includes("from './rhoTransferFunction.js'"), 'импорт createRhoTransferFunction');
    assert.ok(src.includes('createRhoTransferFunction('), 'фильтр создаётся для гостевой модели');
    assert.ok(src.includes('guest-preview-transfer-chart'), 'контейнер диаграммы фильтра в разметке');
    assert.ok(src.includes('guest-preview-transfer-hint'), 'подсказка фильтра в разметке');
    assert.ok(src.includes('viewer-settings-panel'), 'панель настроек под вьювером');
    assert.ok(src.includes('activeTransferFilter'), 'фильтр освобождается вместе с вьювером');
});

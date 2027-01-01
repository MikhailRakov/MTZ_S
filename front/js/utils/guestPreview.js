// Гостевой предпросмотр 3D-модели на dashboard.html.
//
// Неавторизованный пользователь видит встроенный (не модальный) вьювер с
// моделью из статического архива /preview.zip (front/preview.zip): архив
// скачивается через fetch, распаковывается JSZip, .vtr разбирается
// parseVtrFile() и отображается ResultViewer.
//
// Модуль импортируется и в Node-тестах (tests/js/guestPreview.test.js),
// поэтому не обращается к document/window на верхнем уровне.

import { parseVtrFile } from './vtrViewer.js';
import { ResultViewer } from './resultViewer.js';
import { createRhoTransferFunction } from './rhoTransferFunction.js';
import { t } from '../i18n/i18n.js';
import { escapeHtml } from './html.js';

export const PREVIEW_ZIP_URL = '/preview.zip';

let initialized = false;      // UI построен и загрузка архива запущена
let initSeq = 0;              // поколение init/teardown — защита от гонок
let renderSeq = 0;            // поколение показа модели
let containerEl = null;
let selectEl = null;
let stageEl = null;
let transferChartEl = null;
let transferHintEl = null;
let statusEl = null;
let changeHandler = null;
let activeViewer = null;
let activeTransferFilter = null;
let entries = new Map();      // имя .vtr в архиве → JSZip entry
let parsedModels = new Map(); // имя .vtr → распарсенная модель (ResultViewer)

/**
 * Отбирает .vtr из списка файлов архива и сортирует «естественно»:
 * model_000.vtr, model_001.vtr, …, model_012.vtr (числовой порядок).
 * @param {string[]} fileNames
 * @returns {string[]}
 */
export function selectPreviewVtrNames(fileNames) {
    return (Array.isArray(fileNames) ? fileNames : [])
        .filter((name) => typeof name === 'string' && name.toLowerCase().endsWith('.vtr'))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

function basename(name) {
    return String(name).split('/').pop() || String(name);
}

function setStatus(message, isError = false) {
    if (!statusEl) return;
    statusEl.textContent = message || '';
    statusEl.classList.toggle('guest-preview-status--error', Boolean(message) && isError);
    statusEl.classList.toggle('hidden', !message);
}

function disposeActiveViewer() {
    if (activeTransferFilter) {
        const filter = activeTransferFilter;
        activeTransferFilter = null;
        try {
            filter.destroy();
        } catch (error) {
            console.warn('[GUEST PREVIEW] transfer filter destroy failed:', error);
        }
    }
    if (!activeViewer) return;
    const viewer = activeViewer;
    activeViewer = null;
    try {
        viewer.dispose();
    } catch (error) {
        console.warn('[GUEST PREVIEW] dispose failed:', error);
    }
}

async function loadPreviewZip() {
    if (typeof fetch !== 'function') {
        throw new Error(t('fetch недоступен'));
    }
    if (typeof JSZip === 'undefined') {
        throw new Error(t('JSZip не загружен'));
    }
    const response = await fetch(PREVIEW_ZIP_URL, { cache: 'no-store' });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return JSZip.loadAsync(await response.arrayBuffer());
}

function buildMarkup() {
    return `
        <div class="guest-preview-toolbar">
            <label class="guest-preview-model-label" for="guest-preview-model-select">${escapeHtml(t('Модель'))}</label>
            <select id="guest-preview-model-select" class="guest-preview-model-select" disabled></select>
            <span id="guest-preview-status" class="guest-preview-status hidden" role="status" aria-live="polite"></span>
        </div>
        <div class="guest-preview-layout">
            <div class="viewer-3d-wrap guest-preview-3d-wrap">
                <div id="guest-preview-3d-container" class="viewer-3d-container"></div>
            </div>
            <aside class="viewer-settings-panel guest-preview-settings">
                <div class="settings-section settings-section--transfer">
                    <div class="settings-label-row">
                        <span class="settings-label">${escapeHtml(t('Фильтр сопротивления (Ω·м)'))}</span>
                        <span class="settings-hint" id="guest-preview-transfer-hint">${escapeHtml(t('Линия — alpha(ρ)'))}</span>
                    </div>
                    <div id="guest-preview-transfer-chart" class="rho-transfer-chart"></div>
                    <div class="rho-transfer-help">${escapeHtml(t('Столбики — распределение ρ. Тяните линию, точку или столбик вниз до 0, чтобы скрыть это сопротивление; двойной клик по точке удаляет её.'))}</div>
                </div>
            </aside>
        </div>
    `;
}

/**
 * Показывает выбранную модель .vtr в гостевом вьювере.
 * @param {string} name — имя файла внутри архива
 */
async function showPreviewModel(name) {
    if (!initialized || !stageEl) return;
    const seq = ++renderSeq;
    const label = basename(name);

    setStatus(t('Загрузка модели…'));

    try {
        let modelData = parsedModels.get(name);
        if (!modelData) {
            const entry = entries.get(name);
            if (!entry) throw new Error(t('Файл {0} не найден в архиве', label));
            const text = await entry.async('string');
            if (seq !== renderSeq || !initialized) return;
            modelData = await parseVtrFile(text);
            if (seq !== renderSeq || !initialized) return;
            parsedModels.set(name, modelData);
        }

        if (seq !== renderSeq || !initialized || !stageEl) return;

        disposeActiveViewer();
        const viewer = new ResultViewer();
        activeViewer = viewer;
        await viewer.init3DVisualization(stageEl, modelData);

        // Пока инициализировался WebGL, модель могли переключить или
        // пользователь вошёл в аккаунт — тогда этот viewer уже устарел.
        if (seq !== renderSeq || !initialized || activeViewer !== viewer) {
            if (activeViewer === viewer) activeViewer = null;
            try {
                viewer.dispose();
            } catch (error) {
                console.warn('[GUEST PREVIEW] dispose failed:', error);
            }
            return;
        }

        // Фильтр сопротивления — тот же, что в модальном вьювере решений:
        // гистограмма ρ + ломаная alpha(ρ), скрывающая ячейки с alpha = 0.
        if (transferChartEl) {
            try {
                activeTransferFilter = createRhoTransferFunction(
                    transferChartEl,
                    modelData,
                    viewer,
                    { hintEl: transferHintEl },
                );
            } catch (filterError) {
                console.warn('[GUEST PREVIEW] Не удалось построить фильтр сопротивления:', filterError);
            }
        }
        setStatus('');
    } catch (error) {
        if (seq !== renderSeq || !initialized) return;
        console.error('[GUEST PREVIEW] Не удалось отобразить модель:', error);
        setStatus(t('Ошибка отображения: {0}', error?.message || String(error)), true);
    }
}

/**
 * Инициализирует гостевой предпросмотр в контейнере. Идемпотентно:
 * повторный вызов до teardownGuestPreview() ничего не делает.
 * @param {HTMLElement} container
 */
export async function initGuestPreview(container) {
    if (initialized) return;
    if (!container) return;
    initialized = true;
    const seq = ++initSeq;

    containerEl = container;
    container.innerHTML = buildMarkup();
    selectEl = container.querySelector('#guest-preview-model-select');
    stageEl = container.querySelector('#guest-preview-3d-container');
    transferChartEl = container.querySelector('#guest-preview-transfer-chart');
    transferHintEl = container.querySelector('#guest-preview-transfer-hint');
    statusEl = container.querySelector('#guest-preview-status');
    entries = new Map();
    parsedModels = new Map();

    changeHandler = () => {
        const name = selectEl ? selectEl.value : '';
        if (name) showPreviewModel(name);
    };
    if (selectEl) selectEl.addEventListener('change', changeHandler);

    setStatus(t('Загрузка модели…'));

    try {
        const zip = await loadPreviewZip();
        if (seq !== initSeq || !initialized) return;

        const names = selectPreviewVtrNames(
            Object.values(zip.files).filter((f) => !f.dir).map((f) => f.name)
        );
        if (names.length === 0) {
            throw new Error(t('В архиве нет файлов .vtr'));
        }

        for (const name of names) {
            const entry = zip.files[name];
            if (entry) entries.set(name, entry);
        }

        selectEl.innerHTML = '';
        for (const name of names) {
            const opt = document.createElement('option');
            opt.value = name;
            opt.textContent = basename(name);
            selectEl.appendChild(opt);
        }
        selectEl.disabled = names.length <= 1;

        // По умолчанию — последняя по номеру модель (итог инверсии),
        // model_000 — стартовая модель.
        const defaultName = names[names.length - 1];
        selectEl.value = defaultName;
        await showPreviewModel(defaultName);
    } catch (error) {
        if (seq !== initSeq || !initialized) return;
        console.error('[GUEST PREVIEW] Не удалось загрузить предпросмотр:', error);
        setStatus(t('Не удалось загрузить предпросмотр: {0}', error?.message || String(error)), true);
    }
}

/**
 * Останавливает гостевой предпросмотр и освобождает WebGL-ресурсы.
 * Вызывается при входе пользователя (и при повторной инициализации).
 */
export function teardownGuestPreview() {
    initialized = false;
    initSeq++;
    renderSeq++;
    disposeActiveViewer();
    if (selectEl && changeHandler) {
        selectEl.removeEventListener('change', changeHandler);
    }
    changeHandler = null;
    if (containerEl) containerEl.innerHTML = '';
    containerEl = null;
    selectEl = null;
    stageEl = null;
    transferChartEl = null;
    transferHintEl = null;
    statusEl = null;
    entries = new Map();
    parsedModels = new Map();
}

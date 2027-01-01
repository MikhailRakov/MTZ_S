/**
 * Единое модальное окно 3D-вьювера MTZ_S.
 *
 * Все входные точки — .vtr из готовых решений, .dat из результатов
 * расчёта, объёмные модели SimPEG и редактор Coarse.dat — используют этот
 * модуль. Он создаёт одинаковую разметку, панель настроек, легенду,
 * статистику и, при необходимости, панель редактирования сопротивлений.
 */

import { ResultViewer } from './resultViewer.js';
import { formatRho } from './colorScaleLegend.js';
import { createRhoTransferFunction } from './rhoTransferFunction.js';
import { t, getLocale } from '../i18n/i18n.js';

let activeViewer = null;

/**
 * Закрывает текущий вьювер и освобождает WebGL-ресурсы.
 */
export function closeModelViewer() {
    if (!activeViewer) return;
    const current = activeViewer;
    activeViewer = null;
    current.disposed = true;

    try {
        if (current.viewer) current.viewer.dispose();
    } catch (error) {
        console.warn('[MODEL VIEWER] dispose failed:', error);
    }
    if (current.modal?.parentNode) {
        current.modal.parentNode.removeChild(current.modal);
    }
}

/**
 * Открывает единый 3D-вьювер.
 *
 * @param {object|Function} modelOrLoader — модель или async-функция её загрузки:
 *   { nX, nY, nZ, xCells, yCells, zCells, rhoValues }
 * @param {object} [options]
 * @param {string} [options.title]
 * @param {object|null} [options.editing] — настройки редактора Coarse.dat
 * @param {string} [options.hint] — подсказка под статистикой
 */
export async function showModelViewer(modelOrLoader, options = {}) {
    closeModelViewer();

    const editing = options.editing || null;
    const title = escapeHtml(options.title || t('Объёмная модель'));

    const modal = document.createElement('div');
    modal.className = `file-viewer-modal result-viewer-modal-large${editing ? ' result-viewer-modal--editing' : ''}`;
    modal.innerHTML = `
        <div class="file-viewer-content result-viewer-content-large">
            <div class="file-viewer-header">
                <h3>${title}</h3>
                <button class="file-viewer-close" type="button" aria-label="Закрыть">&times;</button>
            </div>
            <div class="result-viewer-layout">
                <div class="viewer-3d-wrap">
                    <div class="viewer-3d-container" id="model-viewer-3d-container"></div>
                </div>
                <aside class="viewer-settings-panel" id="model-viewer-settings">
                    <div class="settings-section settings-section--transfer">
                        <div class="settings-label-row">
                            <span class="settings-label">Фильтр сопротивления (Ω·м)</span>
                            <span class="settings-hint" id="settings-transfer-hint">Линия — alpha(ρ)</span>
                        </div>
                        <div id="settings-transfer-chart" class="rho-transfer-chart"></div>
                        <div class="rho-transfer-help">
                            Столбики — распределение ρ. Тяните линию, точку или столбик вниз до 0, чтобы скрыть это сопротивление; двойной клик по точке удаляет её.
                        </div>
                    </div>
                    <div class="settings-section">
                        <label class="settings-label" for="settings-colormap">Цветовая палитра</label>
                        <select class="viewer-select" id="settings-colormap"></select>
                    </div>
                    <div class="settings-section">
                        <div class="settings-label-row">
                            <span class="settings-label">Прозрачность</span>
                            <span class="settings-hint" id="settings-opacity-hint">100%</span>
                        </div>
                        <input type="range" class="opacity-slider" id="settings-opacity" min="0" max="100" step="1" value="100" />
                    </div>
                    <div class="settings-section">
                        <label class="settings-toggle">
                            <input type="checkbox" id="settings-wireframe" />
                            <span class="toggle-track"><span class="toggle-thumb"></span></span>
                            <span class="settings-label">Контур (wireframe)</span>
                        </label>
                    </div>
                    <div class="settings-section">
                        <button class="viewer-reset-btn" id="settings-reset" type="button">Сбросить настройки</button>
                    </div>
                </aside>
                <div id="model-viewer-stats" class="vtr-stats">
                    <p style="color: var(--color-text-tertiary);">Загрузка модели…</p>
                </div>
            </div>
            <div id="model-viewer-edit-host"></div>
        </div>
    `;

    document.body.appendChild(modal);

    const container = modal.querySelector('#model-viewer-3d-container');
    const statsDiv = modal.querySelector('#model-viewer-stats');
    const editHost = modal.querySelector('#model-viewer-edit-host');
    const colormapSelect = modal.querySelector('#settings-colormap');
    const transferChart = modal.querySelector('#settings-transfer-chart');
    const transferHint = modal.querySelector('#settings-transfer-hint');
    const opacityInput = modal.querySelector('#settings-opacity');
    const opacityHint = modal.querySelector('#settings-opacity-hint');
    const wireframeInput = modal.querySelector('#settings-wireframe');
    const resetBtn = modal.querySelector('#settings-reset');

    const state = {
        modal,
        viewer: null,
        disposed: false,
        transferFilter: null,
    };
    activeViewer = state;

    const close = () => {
        if (state.disposed) return;
        state.disposed = true;
        if (activeViewer === state) closeModelViewer();
        else {
            if (state.viewer) state.viewer.dispose();
            if (modal.parentNode) modal.parentNode.removeChild(modal);
        }
    };

    modal.querySelector('.file-viewer-close').addEventListener('click', close);
    modal.addEventListener('click', (event) => {
        if (event.target === modal) close();
    });

    const setControlsDisabled = (disabled) => {
        modal.querySelectorAll(
            '#model-viewer-settings input, #model-viewer-settings select, #model-viewer-settings button'
        ).forEach((el) => { el.disabled = disabled; });
    };
    setControlsDisabled(true);

    try {
        const modelData = typeof modelOrLoader === 'function'
            ? await modelOrLoader()
            : modelOrLoader;
        if (state.disposed) return;
        validateModelData(modelData);

        const viewer = new ResultViewer();
        state.viewer = viewer;
        await viewer.init3DVisualization(container, modelData);
        if (state.disposed) {
            viewer.dispose();
            return;
        }

        for (const name of ResultViewer.getColormapNames()) {
            const opt = document.createElement('option');
            opt.value = name;
            opt.textContent = name.charAt(0).toUpperCase() + name.slice(1);
            if (name === viewer.settings.colormap) opt.selected = true;
            colormapSelect.appendChild(opt);
        }
        setControlsDisabled(false);

        const transferFilter = createRhoTransferFunction(
            transferChart,
            modelData,
            viewer,
            { hintEl: transferHint },
        );
        state.transferFilter = transferFilter;

        const resetSettingsUI = () => {
            colormapSelect.value = viewer.settings.colormap;
            opacityInput.value = Math.round(viewer.settings.opacity * 100);
            opacityHint.textContent = `${opacityInput.value}%`;
            wireframeInput.checked = viewer.settings.wireframe;
        };

        const updateStats = () => {
            statsDiv.innerHTML = renderStatsHtml(modelData, options.hint);
        };

        colormapSelect.addEventListener('change', () => {
            viewer.setColormap(colormapSelect.value);
            transferFilter?.redraw();
        });
        opacityInput.addEventListener('input', () => {
            const alpha = parseInt(opacityInput.value, 10) / 100;
            viewer.setOpacity(alpha);
            opacityHint.textContent = `${opacityInput.value}%`;
        });
        wireframeInput.addEventListener('change', () => {
            viewer.setWireframe(wireframeInput.checked);
        });
        resetBtn.addEventListener('click', () => {
            viewer.resetSettings();
            transferFilter?.reset();
            resetSettingsUI();
        });

        updateStats();

        if (editing) {
            editHost.innerHTML = buildEditingToolbarHtml(modelData, editing.defaultRho > 0 ? editing.defaultRho : 100);
            setupEditingPanel(viewer, modal, editing, modelData, {
                onChanged: () => {
                    updateStats();
                    transferFilter?.refresh();
                },
                onResetFilter: () => {
                    transferFilter?.reset();
                },
            });
        }
    } catch (error) {
        if (state.disposed) return;
        console.error('[MODEL VIEWER] Ошибка открытия 3D-вьювера:', error);
        try {
            if (state.viewer) state.viewer.dispose();
        } catch (disposeError) {
            console.warn('[MODEL VIEWER] dispose after init error failed:', disposeError);
        }
        state.viewer = null;
        container.innerHTML = '';
        statsDiv.innerHTML = `<p style="color: var(--color-danger);">Ошибка отображения: ${escapeHtml(error.message || String(error))}</p>`;
    }
}

function validateModelData(modelData) {
    if (!modelData || !modelData.rhoValues || typeof modelData.rhoValues.length !== 'number') {
        throw new Error(t('Некорректный формат модели: отсутствует rhoValues'));
    }
    const nX = Number(modelData.nX);
    const nY = Number(modelData.nY);
    const nZ = Number(modelData.nZ);
    if (!(nX > 0) || !(nY > 0) || !(nZ > 0)) {
        throw new Error(t('Некорректный формат модели: не заданы размеры сетки'));
    }
    if (!Array.isArray(modelData.xCells) || !Array.isArray(modelData.yCells) || !Array.isArray(modelData.zCells)) {
        throw new Error(t('Некорректный формат модели: отсутствуют размеры ячеек'));
    }
}

function renderStatsHtml(modelData, hint) {
    const totalCells = modelData.nX * modelData.nY * modelData.nZ;
    const xExtent = sumValues(modelData.xCells);
    const yExtent = sumValues(modelData.yCells);
    const zExtent = sumValues(modelData.zCells);
    const { minRho, maxRho, avgRho, count } = rhoStats(modelData.rhoValues);
    const locale = getLocale();

    return `
        <div class="vtr-stats-grid">
            <div>
                <div class="vtr-stats-label">Размер модели</div>
                <div class="vtr-stats-value">${modelData.nX} × ${modelData.nY} × ${modelData.nZ}</div>
            </div>
            <div>
                <div class="vtr-stats-label">Всего ячеек</div>
                <div class="vtr-stats-value">${totalCells.toLocaleString(locale)}</div>
            </div>
            <div>
                <div class="vtr-stats-label">Область (X × Y)</div>
                <div class="vtr-stats-value">${Math.round(xExtent).toLocaleString(locale)} × ${Math.round(yExtent).toLocaleString(locale)} м</div>
            </div>
            <div>
                <div class="vtr-stats-label">Глубина</div>
                <div class="vtr-stats-value">${Math.round(zExtent).toLocaleString(locale)} м</div>
            </div>
            <div>
                <div class="vtr-stats-label">Мин. сопротивление</div>
                <div class="vtr-stats-value">${count > 0 ? formatRho(minRho) : '—'} Ω·м</div>
            </div>
            <div>
                <div class="vtr-stats-label">Макс. сопротивление</div>
                <div class="vtr-stats-value">${count > 0 ? formatRho(maxRho) : '—'} Ω·м</div>
            </div>
            <div>
                <div class="vtr-stats-label">Среднее</div>
                <div class="vtr-stats-value">${count > 0 ? formatRho(avgRho) : '—'} Ω·м</div>
            </div>
        </div>
        <div class="vtr-stats-hint">
            ${escapeHtml(hint || 'Используйте мышь для вращения, масштабирования и панорамирования модели')}
        </div>
    `;
}

function rhoStats(rhoValues) {
    let minRho = Infinity;
    let maxRho = -Infinity;
    let sum = 0;
    let count = 0;
    for (let i = 0; i < rhoValues.length; i++) {
        const v = rhoValues[i];
        if (isFinite(v) && v > 0) {
            if (v < minRho) minRho = v;
            if (v > maxRho) maxRho = v;
            sum += v;
            count++;
        }
    }
    return { minRho, maxRho, avgRho: count > 0 ? sum / count : 0, count };
}

function sumValues(values) {
    let total = 0;
    for (let i = 0; i < values.length; i++) total += values[i];
    return total;
}

function buildEditingToolbarHtml(modelData, defaultRho = 100) {
    return `
        <div class="volume-edit-toolbar" id="volume-edit-toolbar">
            <div class="edit-row">
                <span class="edit-group-label">Априорная информация</span>
                <label class="edit-radio"><input type="radio" name="volume-edit-mode" value="paint" checked> Кисть</label>
                <label class="edit-radio"><input type="radio" name="volume-edit-mode" value="select"> Выделение</label>
                <span class="edit-sep"></span>
                <label class="edit-field">ρ =
                    <input type="number" id="volume-edit-rho" min="0.01" step="any" value="${defaultRho}">
                    <span class="edit-unit">Ом·м</span>
                </label>
                <label class="edit-check settings-toggle" title="${t('Применять кисть/выделение ко всей колонке по Z')}">
                    <input type="checkbox" id="volume-edit-column">
                    <span class="toggle-track"><span class="toggle-thumb"></span></span>
                    <span>вся колонка Z</span>
                </label>
            </div>
            <div class="edit-row">
                <span class="edit-group-label">Слой Z</span>
                <label class="edit-check settings-toggle" title="Показывать и редактировать только выбранный слой; остальные скрыты и некликабельны">
                    <input type="checkbox" id="volume-edit-layer-on">
                    <span class="toggle-track"><span class="toggle-thumb"></span></span>
                    <span>только этот слой</span>
                </label>
                <input type="range" class="edit-layer-slider" id="volume-edit-layer" min="0" max="${Math.max(0, modelData.nZ - 1)}" step="1" value="0" title="Номер слоя: 0 — верхний (у поверхности)">
                <span class="edit-layer-info" id="volume-edit-layer-info">—</span>
                <span class="edit-sep"></span>
                <label class="edit-check settings-toggle" title="Линии границ ячеек всей модели">
                    <input type="checkbox" id="volume-edit-grid">
                    <span class="toggle-track"><span class="toggle-thumb"></span></span>
                    <span>показать сетку</span>
                </label>
            </div>
            <div class="edit-row">
                <span class="edit-group-label">Фильтр ρ</span>
                <span class="edit-range-hint">${t('Настраивается кривой alpha(ρ) в панели под моделью')}</span>
                <button type="button" class="btn btn-sm btn-secondary" id="volume-edit-range-reset" title="${t('Сбросить фильтр и показать весь диапазон сопротивлений')}">${t('Показать весь диапазон')}</button>
            </div>
            <div class="edit-row">
                <button type="button" class="btn btn-sm" id="volume-edit-apply" disabled>Применить к выделенным</button>
                <button type="button" class="btn btn-sm btn-secondary" id="volume-edit-clear">Снять выделение</button>
                <button type="button" class="btn btn-sm btn-danger-ghost" id="volume-edit-reset">Сбросить все изменения</button>
                <span class="edit-counter" id="volume-edit-count">Изменено ячеек: 0</span>
            </div>
            <div class="edit-row edit-hover-row" id="volume-edit-hover">
                Наведите курсор на ячейку…
            </div>
        </div>
    `;
}

function setupEditingPanel(viewer, modal, editing, modelData, callbacks = {}) {
    const defaultRho = editing.defaultRho > 0 ? editing.defaultRho : 100;
    const rhoInput = modal.querySelector('#volume-edit-rho');
    const countEl = modal.querySelector('#volume-edit-count');
    const hoverEl = modal.querySelector('#volume-edit-hover');
    const applyBtn = modal.querySelector('#volume-edit-apply');
    if (!rhoInput || !countEl || !hoverEl || !applyBtn) return null;
    rhoInput.value = defaultRho;

    const updateCount = () => {
        const n = editing.getModifiedCount ? editing.getModifiedCount() : 0;
        countEl.textContent = `Изменено ячеек: ${n.toLocaleString(getLocale())}`;
        countEl.classList.toggle('has-edits', n > 0);
    };

    viewer.enableEditing({
        defaultRho,
        brushRho: parseFloat(rhoInput.value) || defaultRho,
        onCellsEdited: (indices, rho) => {
            if (editing.onCellsEdited) {
                try { editing.onCellsEdited(indices, rho); }
                catch (err) { console.error('[VOLUME EDIT] onCellsEdited failed:', err); }
            }
            updateCount();
            if (callbacks.onChanged) callbacks.onChanged();
        },
        onHoverCell: (info) => {
            if (!info) {
                hoverEl.textContent = 'Наведите курсор на ячейку…';
                return;
            }
            const dTop = Math.round(info.depthTop).toLocaleString(getLocale());
            const dBot = Math.round(info.depthBottom).toLocaleString(getLocale());
            hoverEl.textContent = t(
                'Ячейка [X:{0}, Y:{1}, Z:{2}] · глубина {3}–{4} м · ρ = {5} Ом·м',
                info.ix, info.iy, info.iz, dTop, dBot, formatRho(info.rho)
            );
        },
        onSelectionChanged: (n) => {
            applyBtn.disabled = n === 0;
            applyBtn.textContent = n > 0
                ? `Применить к выделенным (${n.toLocaleString(getLocale())})`
                : 'Применить к выделенным';
        },
    });

    modal.querySelectorAll('input[name="volume-edit-mode"]').forEach((radio) => {
        radio.addEventListener('change', () => {
            if (radio.checked) viewer.setEditMode(radio.value);
        });
    });

    rhoInput.addEventListener('input', () => {
        viewer.setBrushRho(parseFloat(rhoInput.value));
    });

    modal.querySelector('#volume-edit-column')?.addEventListener('change', (e) => {
        viewer.setColumnMode(e.target.checked);
    });

    const layerSlider = modal.querySelector('#volume-edit-layer');
    const layerOn = modal.querySelector('#volume-edit-layer-on');
    const layerInfo = modal.querySelector('#volume-edit-layer-info');
    const fmtM = (v) => Math.round(v).toLocaleString(getLocale());
    const updateLayerInfo = () => {
        if (!layerSlider || !layerInfo) return;
        const k = parseInt(layerSlider.value, 10);
        const dr = viewer.getLayerDepthRange(k);
        layerInfo.innerHTML = dr
            ? `<strong>${k + 1}</strong> / ${modelData.nZ} · глубина ${fmtM(dr.top)}–${fmtM(dr.bottom)} м`
            : '—';
    };
    let layerRaf = 0;
    layerSlider?.addEventListener('input', () => {
        updateLayerInfo();
        if (!layerOn?.checked) return;
        if (layerRaf) return;
        layerRaf = requestAnimationFrame(() => {
            layerRaf = 0;
            viewer.setLayerFilter(parseInt(layerSlider.value, 10));
        });
    });
    layerOn?.addEventListener('change', () => {
        viewer.setLayerFilter(layerOn.checked ? parseInt(layerSlider.value, 10) : null);
    });
    updateLayerInfo();

    modal.querySelector('#volume-edit-grid')?.addEventListener('change', (e) => {
        viewer.setWireframe(e.target.checked);
    });

    modal.querySelector('#volume-edit-range-reset')?.addEventListener('click', () => {
        viewer.setRange(viewer.colorScale.dataMin, viewer.colorScale.dataMax);
        if (callbacks.onResetFilter) callbacks.onResetFilter();
    });

    applyBtn.addEventListener('click', () => {
        const rho = parseFloat(rhoInput.value);
        if (!(rho > 0) || !isFinite(rho)) {
            alert(t('Введите корректное положительное сопротивление'));
            return;
        }
        viewer.applyRhoToSelection(rho);
    });

    modal.querySelector('#volume-edit-clear')?.addEventListener('click', () => {
        viewer.clearSelection();
    });

    modal.querySelector('#volume-edit-reset')?.addEventListener('click', () => {
        const n = viewer.resetAllCells();
        if (n > 0) updateCount();
    });

    updateCount();
    return null;
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = String(text ?? '');
    return div.innerHTML;
}

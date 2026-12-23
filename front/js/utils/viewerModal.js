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
    modal.className = 'file-viewer-modal result-viewer-modal-large';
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
                    <div class="settings-section">
                        <label class="settings-label" for="settings-colormap">Цветовая палитра</label>
                        <select class="viewer-select" id="settings-colormap"></select>
                    </div>
                    <div class="settings-section">
                        <div class="settings-label-row">
                            <span class="settings-label">Диапазон сопротивления (Ω·м)</span>
                            <span class="settings-hint" id="settings-range-hint"></span>
                        </div>
                        <div class="range-slider">
                            <div class="range-track"></div>
                            <div class="range-fill" id="settings-range-fill"></div>
                            <input type="range" class="range-input range-min" id="settings-range-min" min="0" max="10000" step="1" value="0" />
                            <input type="range" class="range-input range-max" id="settings-range-max" min="0" max="10000" step="1" value="10000" />
                        </div>
                        <div class="range-bounds">
                            <span id="settings-range-min-label"></span>
                            <span id="settings-range-max-label"></span>
                        </div>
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
            </div>
            <div id="model-viewer-edit-host"></div>
            <div id="model-viewer-stats" class="vtr-stats">
                <p style="color: var(--color-text-tertiary);">Загрузка модели…</p>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    const container = modal.querySelector('#model-viewer-3d-container');
    const statsDiv = modal.querySelector('#model-viewer-stats');
    const editHost = modal.querySelector('#model-viewer-edit-host');
    const colormapSelect = modal.querySelector('#settings-colormap');
    const rangeMinInput = modal.querySelector('#settings-range-min');
    const rangeMaxInput = modal.querySelector('#settings-range-max');
    const rangeFill = modal.querySelector('#settings-range-fill');
    const rangeMinLabel = modal.querySelector('#settings-range-min-label');
    const rangeMaxLabel = modal.querySelector('#settings-range-max-label');
    const rangeHint = modal.querySelector('#settings-range-hint');
    const opacityInput = modal.querySelector('#settings-opacity');
    const opacityHint = modal.querySelector('#settings-opacity-hint');
    const wireframeInput = modal.querySelector('#settings-wireframe');
    const resetBtn = modal.querySelector('#settings-reset');

    const state = {
        modal,
        viewer: null,
        disposed: false,
        syncEditorRange: null,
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

        let dataMinRho = viewer.colorScale.dataMin;
        let dataMaxRho = viewer.colorScale.dataMax;

        const rangeBounds = () => {
            let lo = dataMinRho;
            let hi = dataMaxRho;
            if (!(hi > lo)) {
                lo = Math.max(lo / 10, Number.MIN_VALUE);
                hi = Math.max(hi * 10, lo * 10);
            }
            return [Math.log10(lo), Math.log10(hi)];
        };

        const renderTopRange = (vMin, vMax) => {
            if (!viewer.colorScale) return;
            const [logLo, logHi] = rangeBounds();
            const span = (logHi - logLo) || 1;

            const minRho = Math.pow(10, logLo + (vMin / 10000) * span);
            const maxRho = Math.pow(10, logLo + (vMax / 10000) * span);

            rangeMinInput.value = vMin;
            rangeMaxInput.value = vMax;
            rangeFill.style.left = `${vMin / 100}%`;
            rangeFill.style.width = `${(vMax - vMin) / 100}%`;
            rangeMinLabel.textContent = formatRho(minRho);
            rangeMaxLabel.textContent = formatRho(maxRho);
            rangeHint.textContent = `${formatRho(minRho)} … ${formatRho(maxRho)} Ω·м`;
            return [minRho, maxRho];
        };

        const applyRangeFromSlider = () => {
            if (!viewer.colorScale) return;
            let vMin = parseInt(rangeMinInput.value, 10);
            let vMax = parseInt(rangeMaxInput.value, 10);
            if (vMin > vMax) [vMin, vMax] = [vMax, vMin];
            const [minRho, maxRho] = renderTopRange(vMin, vMax);
            viewer.setRange(minRho, maxRho);
            state.syncEditorRange?.();
        };

        const syncRangeFromViewer = () => {
            if (!viewer.colorScale) return;
            dataMinRho = viewer.colorScale.dataMin;
            dataMaxRho = viewer.colorScale.dataMax;

            const [logLo, logHi] = rangeBounds();
            const span = (logHi - logLo) || 1;
            const toSlider = (rho) => {
                if (!(rho > 0) || !isFinite(rho)) return 0;
                const pos = ((Math.log10(rho) - logLo) / span) * 10000;
                return Math.max(0, Math.min(10000, Math.round(pos)));
            };
            let vMin = toSlider(viewer.settings.minRho);
            let vMax = toSlider(viewer.settings.maxRho);
            if (vMin > vMax) [vMin, vMax] = [vMax, vMin];
            renderTopRange(vMin, vMax);
        };

        const resetSettingsUI = () => {
            colormapSelect.value = viewer.settings.colormap;
            opacityInput.value = Math.round(viewer.settings.opacity * 100);
            opacityHint.textContent = `${opacityInput.value}%`;
            wireframeInput.checked = viewer.settings.wireframe;
            syncRangeFromViewer();
            state.syncEditorRange?.();
        };

        const updateStats = () => {
            statsDiv.innerHTML = renderStatsHtml(modelData, options.hint);
        };

        colormapSelect.addEventListener('change', () => {
            viewer.setColormap(colormapSelect.value);
        });
        rangeMinInput.addEventListener('input', applyRangeFromSlider);
        rangeMaxInput.addEventListener('input', applyRangeFromSlider);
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
            resetSettingsUI();
        });

        updateStats();
        syncRangeFromViewer();

        if (editing) {
            editHost.innerHTML = buildEditingToolbarHtml(modelData, editing.defaultRho > 0 ? editing.defaultRho : 100);
            state.syncEditorRange = setupEditingPanel(viewer, modal, editing, modelData, {
                onChanged: () => {
                    updateStats();
                    syncRangeFromViewer();
                    state.syncEditorRange?.();
                },
                onRangeChanged: syncRangeFromViewer,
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
        throw new Error('Некорректный формат модели: отсутствует rhoValues');
    }
    const nX = Number(modelData.nX);
    const nY = Number(modelData.nY);
    const nZ = Number(modelData.nZ);
    if (!(nX > 0) || !(nY > 0) || !(nZ > 0)) {
        throw new Error('Некорректный формат модели: не заданы размеры сетки');
    }
    if (!Array.isArray(modelData.xCells) || !Array.isArray(modelData.yCells) || !Array.isArray(modelData.zCells)) {
        throw new Error('Некорректный формат модели: отсутствуют размеры ячеек');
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
                <label class="edit-check"><input type="checkbox" id="volume-edit-column"> вся колонка Z</label>
            </div>
            <div class="edit-row">
                <span class="edit-group-label">Слой Z</span>
                <label class="edit-check" title="Показывать и редактировать только выбранный слой; остальные скрыты и некликабельны"><input type="checkbox" id="volume-edit-layer-on"> только этот слой</label>
                <input type="range" class="edit-layer-slider" id="volume-edit-layer" min="0" max="${Math.max(0, modelData.nZ - 1)}" step="1" value="0" title="Номер слоя: 0 — верхний (у поверхности)">
                <span class="edit-layer-info" id="volume-edit-layer-info">—</span>
                <span class="edit-sep"></span>
                <label class="edit-check" title="Линии границ ячеек всей модели"><input type="checkbox" id="volume-edit-grid"> показать сетку</label>
            </div>
            <div class="edit-row">
                <span class="edit-group-label" title="Показывать только ячейки с ρ в выбранном диапазоне; скрытые ячейки не кликабельны">Фильтр ρ</span>
                <div class="edit-range-wrap">
                    <div class="edit-range-labels">
                        <span id="volume-edit-range-min-label">—</span>
                        <span class="edit-range-hint" id="volume-edit-range-hint">—</span>
                        <span id="volume-edit-range-max-label">—</span>
                    </div>
                    <div class="range-slider">
                        <div class="range-track"></div>
                        <div class="range-fill" id="volume-edit-range-fill"></div>
                        <input type="range" class="range-input range-min" id="volume-edit-range-min" min="0" max="10000" step="1" value="0" />
                        <input type="range" class="range-input range-max" id="volume-edit-range-max" min="0" max="10000" step="1" value="10000" />
                    </div>
                </div>
                <button type="button" class="btn btn-sm btn-secondary" id="volume-edit-range-reset" title="Показать ячейки всего диапазона сопротивлений">Весь диапазон</button>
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
            hoverEl.textContent =
                `Ячейка [X:${info.ix}, Y:${info.iy}, Z:${info.iz}] · ` +
                `глубина ${dTop}–${dBot} м · ρ = ${formatRho(info.rho)} Ом·м`;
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

    const rMinInput = modal.querySelector('#volume-edit-range-min');
    const rMaxInput = modal.querySelector('#volume-edit-range-max');
    const rFill = modal.querySelector('#volume-edit-range-fill');
    const rMinLabel = modal.querySelector('#volume-edit-range-min-label');
    const rMaxLabel = modal.querySelector('#volume-edit-range-max-label');
    const rHint = modal.querySelector('#volume-edit-range-hint');

    const rangeBounds = () => {
        let lo = viewer.colorScale.dataMin;
        let hi = viewer.colorScale.dataMax;
        if (!(hi > lo)) { lo = Math.max(lo / 10, Number.MIN_VALUE); hi = Math.max(hi * 10, lo * 10); }
        return [Math.log10(lo), Math.log10(hi)];
    };

    const renderRangeUI = (vMin, vMax) => {
        if (!viewer.colorScale || !rMinInput || !rMaxInput) return;
        const [logLo, logHi] = rangeBounds();
        const span = (logHi - logLo) || 1;
        const minRho = Math.pow(10, logLo + (vMin / 10000) * span);
        const maxRho = Math.pow(10, logLo + (vMax / 10000) * span);
        rMinInput.value = vMin;
        rMaxInput.value = vMax;
        if (rFill) {
            rFill.style.left = `${vMin / 100}%`;
            rFill.style.width = `${(vMax - vMin) / 100}%`;
        }
        if (rMinLabel) rMinLabel.textContent = formatRho(minRho);
        if (rMaxLabel) rMaxLabel.textContent = formatRho(maxRho);
        if (rHint) rHint.textContent = `${formatRho(minRho)} … ${formatRho(maxRho)} Ω·м`;
        return [minRho, maxRho];
    };

    const applyRangeFromSlider = () => {
        if (!viewer.colorScale || !rMinInput || !rMaxInput) return;
        let vMin = parseInt(rMinInput.value, 10);
        let vMax = parseInt(rMaxInput.value, 10);
        if (vMin > vMax) [vMin, vMax] = [vMax, vMin];
        const [minRho, maxRho] = renderRangeUI(vMin, vMax);
        viewer.setRange(minRho, maxRho);
        if (callbacks.onRangeChanged) callbacks.onRangeChanged();
    };

    const syncRangeUI = () => {
        if (!viewer.colorScale || !rMinInput || !rMaxInput) return;
        const [logLo, logHi] = rangeBounds();
        const span = (logHi - logLo) || 1;
        const toSlider = (rho) => Math.max(0, Math.min(10000,
            Math.round(((Math.log10(rho) - logLo) / span) * 10000)));
        let vMin = toSlider(viewer.settings.minRho);
        let vMax = toSlider(viewer.settings.maxRho);
        if (vMin > vMax) [vMin, vMax] = [vMax, vMin];
        renderRangeUI(vMin, vMax);
    };

    let rangeRaf = 0;
    const onRangeInput = () => {
        if (rangeRaf) return;
        rangeRaf = requestAnimationFrame(() => {
            rangeRaf = 0;
            applyRangeFromSlider();
        });
    };
    rMinInput?.addEventListener('input', onRangeInput);
    rMaxInput?.addEventListener('input', onRangeInput);
    modal.querySelector('#volume-edit-range-reset')?.addEventListener('click', () => {
        viewer.setRange(viewer.colorScale.dataMin, viewer.colorScale.dataMax);
        syncRangeUI();
        if (callbacks.onRangeChanged) callbacks.onRangeChanged();
    });
    syncRangeUI();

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
    return syncRangeUI;
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = String(text ?? '');
    return div.innerHTML;
}

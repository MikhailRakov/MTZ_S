/**
 * Совместимая обёртка для объёмного просмотра/редактирования модели.
 * Вся разметка и настройки живут в едином ./viewerModal.js.
 */

import { showModelViewer } from './viewerModal.js';

export async function showVolumeModal(modelData, title = 'Объёмная модель', options = {}) {
    const editing = options.editing || null;
    const hint = editing
        ? 'Кисть: зажмите левую кнопку и ведите по ячейкам — ρ применяется сразу. ' +
          'Выделение: клик по ячейке, Ctrl/Shift+клик — добавить; затем «Применить к выделенным» (пурпурный контур). ' +
          'Слой Z: включите «только этот слой» — остальные слои скроются, правки попадут строго в выбранный срез. ' +
          'Сетка — линии границ ячеек. Колесо — масштаб, правая кнопка — панорама.'
        : undefined;
    return showModelViewer(modelData, { title, editing, hint });
}

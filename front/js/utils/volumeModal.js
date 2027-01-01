/**
 * Совместимая обёртка для объёмного просмотра/редактирования модели.
 * Вся разметка и настройки живут в едином ./viewerModal.js.
 */

import { showModelViewer } from './viewerModal.js';
import { t } from '../i18n/i18n.js';

export async function showVolumeModal(modelData, title = 'Объёмная модель', options = {}) {
    const editing = options.editing || null;
    const hint = editing
        ? [
            t('Кисть: зажмите левую кнопку и ведите по ячейкам — ρ применяется сразу.'),
            t('Выделение: клик по ячейке, Ctrl/Shift+клик — добавить; затем «Применить к выделенным» (пурпурный контур).'),
            t('Слой Z: включите «только этот слой» — остальные слои скроются, правки попадут строго в выбранный срез.'),
            t('Сетка — линии границ ячеек. Колесо — масштаб, правая кнопка — панорама.'),
        ].join(' ')
        : undefined;
    return showModelViewer(modelData, { title: t(title), editing, hint });
}

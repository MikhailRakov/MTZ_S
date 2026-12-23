// Dashboard Coarse Generator Integration — оркестратор вкладок импорта.
// Реальная логика разнесена по папкам:
//   js/import/profiles/  — Profiles.dat + Coarse-генератор
//   js/import/simpeg/    — SimPEG .npz → Profiles.dat / Coarse.dat
//   js/import/phoenix/   — сырые данные Phoenix MT (.zip) → S3 + очередь
//   js/import/importTabs.js — переключение вкладок
import { initProfilesImport, isProfilesInitialized, resetProfiles } from '../import/profiles/profilesImport.js';
import { initSimpegImport } from '../import/simpeg/simpegImport.js';
import { initImportTabs } from '../import/importTabs.js';
import { resetPhoenixUI, initPhoenixImport } from '../import/phoenix/phoenixImport.js';

// Совместимость: main.js и тесты могут продолжать импортировать Phoenix-экспорты отсюда
export { initPhoenixImport, disableCalCurvesEditor } from '../import/phoenix/phoenixImport.js';

let simpegApi = null;
let profilesApi = null;

/**
 * Инициализация всех вкладок импорта на dashboard.
 * Вызывается один раз при загрузке страницы из main.js.
 */
export function initCoarseGenerator() {
    profilesApi = initProfilesImport();
    if (!profilesApi) {
        // Не страница dashboard — но Phoenix-вкладку всё равно инициализируем,
        // если её разметка есть (сама initPhoenixImport выйдет, если нет DOM).
        initPhoenixImport(null);
        return;
    }

    initImportTabs();
    simpegApi = initSimpegImport(profilesApi);
    initPhoenixImport(profilesApi);
}

/**
 * Сброс состояния всех вкладок импорта при переключении решений.
 * Вызывается из load_and_display_solution_details.js.
 */
export function resetCoarseGenerator() {
    if (!isProfilesInitialized()) return;

    resetProfiles();

    if (simpegApi) {
        simpegApi.resetUI();
    }
    resetPhoenixUI();

    console.log('[COARSE GENERATOR] State reset for new solution');
}

/**
 * Загрузить существующий Profiles.dat (например, из результатов другого
 * решения) во вкладку Profiles.dat и передать его в генератор Coarse.dat.
 *
 * @param {File} file - файл Profiles.dat, скачанный из S3
 * @returns {boolean} true, если вкладка импорта инициализирована и файл передан
 */
export function useSolutionProfilesFile(file) {
    if (!profilesApi || typeof profilesApi.useProfilesFile !== 'function') {
        return false;
    }

    profilesApi.useProfilesFile(file);
    return true;
}

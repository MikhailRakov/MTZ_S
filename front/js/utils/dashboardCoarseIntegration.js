// Dashboard Coarse Generator Integration — оркестратор вкладок импорта.
// Реальная логика разнесена по папкам:
//   js/import/profiles/  — Profiles.dat + Coarse-генератор
//   js/import/simpeg/    — SimPEG .npz → Profiles.dat / Coarse.dat
//   js/import/phoenix/   — сырые данные Phoenix MT (.zip)
//   js/import/importTabs.js — переключение вкладок
import { initProfilesImport, isProfilesInitialized, resetProfiles } from '../import/profiles/profilesImport.js';
import { initSimpegImport } from '../import/simpeg/simpegImport.js';
import { initImportTabs } from '../import/importTabs.js';
import { resetPhoenixUI, initPhoenixImport } from '../import/phoenix/phoenixImport.js';

// Совместимость: main.js и тесты могут продолжать импортировать Phoenix-экспорты отсюда
export { initPhoenixImport, disableCalCurvesEditor } from '../import/phoenix/phoenixImport.js';

let simpegApi = null;

/**
 * Инициализация всех вкладок импорта на dashboard.
 * Вызывается один раз при загрузке страницы из main.js.
 */
export function initCoarseGenerator() {
    const profilesApi = initProfilesImport();
    if (!profilesApi) {
        // Не страница dashboard — но Phoenix-вкладку всё равно инициализируем,
        // если её разметка есть (сама initPhoenixImport выйдет, если нет DOM).
        initPhoenixImport(null);
        return;
    }

    initImportTabs();
    simpegApi = initSimpegImport(profilesApi);
    // Phoenix-вкладка получает тот же profilesApi: после расчёта импеданса на
    // очереди MTZ_Phoenix Profiles.dat подставляется на вкладку «Profiles.dat».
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

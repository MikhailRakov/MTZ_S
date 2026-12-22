// Dashboard Coarse Generator Integration — оркестратор вкладок импорта.
// Реальная логика разнесена по папкам:
//   js/import/profiles/  — Profiles.dat + Coarse-генератор
//   js/import/simpeg/    — SimPEG .npz → Profiles.dat / Coarse.dat
//   js/import/phoenix/   — сырые данные Phoenix MT (.zip) → S3 + очередь
//   js/import/importTabs.js — переключение вкладок
import { initProfilesImport, isProfilesInitialized, resetProfiles } from '../import/profiles/profilesImport.js';
import { initSimpegImport } from '../import/simpeg/simpegImport.js';
import { initPhoenixImport } from '../import/phoenix/phoenixImport.js';
import { initImportTabs } from '../import/importTabs.js';

let simpegApi = null;
let phoenixApi = null;

/**
 * Инициализация всех вкладок импорта на dashboard.
 * Вызывается один раз при загрузке страницы из main.js.
 */
export function initCoarseGenerator() {
    const profilesApi = initProfilesImport();
    if (!profilesApi) {
        return;
    }

    initImportTabs();
    simpegApi = initSimpegImport(profilesApi);
    phoenixApi = initPhoenixImport();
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
    if (phoenixApi) {
        phoenixApi.resetUI();
    }

    console.log('[COARSE GENERATOR] State reset for new solution');
}

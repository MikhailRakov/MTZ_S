// Клиент API MTZ_Phoenix для вкладки «Phoenix» (через прокси /api/impedance/*).
//
// Выделен из phoenixImport.js, чтобы логику отправки/опроса можно было
// тестировать без DOM: все побочные зависимости (fetch, sleep, часы)
// передаются через опции.

export const IMPEDANCE_TASKS_URL = '/api/impedance/tasks';

/**
 * Привести код станции к виду, который сервер использует для
 * coordinate_overrides: 7 цифр + буква, без ведущего нуля
 * («01332813A» и «1332813A» → «1332813A»). Нестандартный код — как есть.
 * @param {string} id
 * @returns {string}
 */
export function normalizeStationCode(id) {
    const s = String(id ?? '').trim().toUpperCase();
    const m = /^0?(\d{7})([A-Z])$/.exec(s);
    return m ? m[1] + m[2] : s;
}

/**
 * Собрать объект params для POST /api/impedance/tasks:
 * coordinate_overrides для активной станции из полей формы (только
 * числовые значения; пустые поля не отправляются).
 * @param {{stationId?: string, latitude?: *, longitude?: *, elevation?: *, declination?: *}} coords
 * @returns {object}
 */
export function buildImpedanceParams(coords = {}) {
    const params = {};
    const code = normalizeStationCode(coords.stationId);
    if (!code || code === '—') return params;
    const override = {};
    for (const [key, raw] of [
        ['latitude', coords.latitude],
        ['longitude', coords.longitude],
        ['elevation', coords.elevation],
        ['declination', coords.declination],
    ]) {
        const v = typeof raw === 'number' ? raw : parseFloat(raw);
        if (typeof v === 'number' && Number.isFinite(v)) override[key] = v;
    }
    if (Object.keys(override).length > 0) {
        params.coordinate_overrides = { [code]: override };
    }
    return params;
}

/** Разбор ошибки HTTP-ответа прокси/API. */
async function extractError(res, fallback) {
    let msg = fallback;
    try {
        const err = await res.json();
        msg = err.error || err.message || fallback;
    } catch {}
    return new Error(msg);
}

/**
 * Опрос задачи импеданса до завершения (done/failed).
 * Задержка растёт экспоненциально: initialDelayMs → maxDelayMs.
 * @param {string} taskId
 * @param {{token: string, initialDelayMs?: number, maxDelayMs?: number,
 *          deadlineMs?: number, onStatus?: (task: object) => void,
 *          isCancelled?: () => boolean, fetchImpl?: typeof fetch,
 *          sleep?: (ms: number) => Promise<void>, now?: () => number}} opts
 * @returns {Promise<object>} финальная задача со status==='done'
 */
export async function pollImpedanceTask(taskId, opts) {
    const {
        token,
        initialDelayMs = 1500,
        maxDelayMs = 8000,
        deadlineMs = 60 * 60 * 1000,
        onStatus = null,
        isCancelled = null,
        fetchImpl = (...a) => fetch(...a),
        sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
        now = () => Date.now(),
    } = opts || {};
    let delay = initialDelayMs;
    const deadline = now() + deadlineMs;
    for (;;) {
        if (isCancelled && isCancelled()) throw new Error('Отменено');
        const res = await fetchImpl(`${IMPEDANCE_TASKS_URL}/${encodeURIComponent(taskId)}`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw await extractError(res, `Ошибка сервера (${res.status})`);
        const task = await res.json();
        if (onStatus) onStatus(task);
        if (task.status === 'done') return task;
        if (task.status === 'failed') throw new Error(task.error || 'Ошибка обработки');
        if (now() > deadline) throw new Error('Превышено время ожидания обработки');
        await sleep(delay);
        delay = Math.min(Math.round(delay * 1.6), maxDelayMs);
    }
}

/**
 * Получить результат готовой задачи (JSON с полем profiles_dat).
 * @param {string} taskId
 * @param {{token: string, fetchImpl?: typeof fetch}} opts
 * @returns {Promise<object>}
 */
export async function fetchImpedanceResult(taskId, opts) {
    const { token, fetchImpl = (...a) => fetch(...a) } = opts || {};
    const res = await fetchImpl(`${IMPEDANCE_TASKS_URL}/${encodeURIComponent(taskId)}/result`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw await extractError(res, `Ошибка сервера (${res.status})`);
    const result = await res.json();
    if (!result || typeof result.profiles_dat !== 'string' || !result.profiles_dat.length) {
        throw new Error('Сервер не вернул Profiles.dat');
    }
    return result;
}

/**
 * Тесты для phoenixTaskClient.js — клиент API MTZ_Phoenix (прокси /api/impedance/*).
 * Запуск: node --test MTZ_S/tests/js/*.test.js
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const {
    IMPEDANCE_TASKS_URL,
    normalizeStationCode,
    buildImpedanceParams,
    pollImpedanceTask,
    fetchImpedanceResult,
} = await import('../../front/js/import/phoenix/phoenixTaskClient.js');

/** Мини-мок fetch: возвращает заготовленные ответы по очереди. */
function mockFetch(responses) {
    const calls = [];
    const fn = async (url, init) => {
        calls.push({ url, init });
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return {
            ok: next.ok !== false,
            status: next.status || (next.ok === false ? 500 : 200),
            json: async () => next.body,
        };
    };
    fn.calls = calls;
    return fn;
}

describe('normalizeStationCode', () => {
    test('убирает ведущий ноль и приводит к верхнему регистру', () => {
        assert.equal(normalizeStationCode('01332813A'), '1332813A');
        assert.equal(normalizeStationCode('1332813a'), '1332813A');
        assert.equal(normalizeStationCode(' 1332813A '), '1332813A');
    });

    test('нестандартный код возвращает как есть (trim + upper)', () => {
        assert.equal(normalizeStationCode('abc'), 'ABC');
        assert.equal(normalizeStationCode(''), '');
        assert.equal(normalizeStationCode(null), '');
        assert.equal(normalizeStationCode(undefined), '');
    });
});

describe('buildImpedanceParams', () => {
    test('собирает coordinate_overrides только из числовых полей', () => {
        const p = buildImpedanceParams({
            stationId: '01332813A',
            latitude: '55.5',
            longitude: 37.25,
            elevation: '',
            declination: 'abc',
        });
        assert.deepEqual(p, {
            coordinate_overrides: { '1332813A': { latitude: 55.5, longitude: 37.25 } },
        });
    });

    test('пустые координаты → пустой объект params', () => {
        assert.deepEqual(buildImpedanceParams({ stationId: '1332813A' }), {});
        assert.deepEqual(buildImpedanceParams({}), {});
        assert.deepEqual(buildImpedanceParams({ stationId: '—', latitude: '1' }), {});
    });

    test('сохраняет нулевые значения (0 — валидная координата)', () => {
        const p = buildImpedanceParams({ stationId: '1332813A', elevation: '0', declination: 0 });
        assert.deepEqual(p.coordinate_overrides['1332813A'], { elevation: 0, declination: 0 });
    });
});

describe('pollImpedanceTask', () => {
    test('опрашивает до done и сообщает о статусах', async () => {
        const fetchImpl = mockFetch([
            { body: { status: 'pending' } },
            { body: { status: 'processing' } },
            { body: { status: 'done', task_id: 't1' } },
        ]);
        const statuses = [];
        const sleeps = [];
        const task = await pollImpedanceTask('t1', {
            token: 'tok',
            fetchImpl,
            sleep: async (ms) => { sleeps.push(ms); },
            onStatus: (t) => statuses.push(t.status),
        });
        assert.equal(task.status, 'done');
        assert.deepEqual(statuses, ['pending', 'processing', 'done']);
        assert.equal(sleeps.length, 2);
        assert.ok(sleeps[1] > sleeps[0], 'задержка растёт');
        assert.equal(fetchImpl.calls[0].url, `${IMPEDANCE_TASKS_URL}/t1`);
        assert.equal(fetchImpl.calls[0].init.headers.Authorization, 'Bearer tok');
    });

    test('failed → ошибка с текстом сервера', async () => {
        const fetchImpl = mockFetch([{ body: { status: 'failed', error: 'плохой архив' } }]);
        await assert.rejects(
            () => pollImpedanceTask('t2', { token: 'tok', fetchImpl, sleep: async () => {} }),
            /плохой архив/,
        );
    });

    test('HTTP-ошибка → сообщение из тела ответа', async () => {
        const fetchImpl = mockFetch([{ ok: false, status: 401, body: { error: 'Недействительный токен' } }]);
        await assert.rejects(
            () => pollImpedanceTask('t3', { token: 'bad', fetchImpl, sleep: async () => {} }),
            /Недействительный токен/,
        );
    });

    test('отмена (isCancelled) → «Отменено» без лишних запросов', async () => {
        const fetchImpl = mockFetch([{ body: { status: 'pending' } }]);
        let n = 0;
        await assert.rejects(
            () => pollImpedanceTask('t4', {
                token: 'tok', fetchImpl, sleep: async () => {},
                isCancelled: () => ++n > 1,
            }),
            /Отменено/,
        );
        assert.equal(fetchImpl.calls.length, 1);
    });

    test('превышение дедлайна → «Превышено время ожидания обработки»', async () => {
        const fetchImpl = mockFetch([{ body: { status: 'pending' } }]);
        let clock = 0;
        await assert.rejects(
            () => pollImpedanceTask('t5', {
                token: 'tok', fetchImpl, sleep: async () => {},
                now: () => { clock += 10; return clock; }, deadlineMs: 1,
            }),
            /Превышено время ожидания обработки/,
        );
    });
});

describe('fetchImpedanceResult', () => {
    test('возвращает результат с profiles_dat', async () => {
        const fetchImpl = mockFetch([{ body: { profiles_dat: 'Profiles.dat text', used_stations: ['A'] } }]);
        const res = await fetchImpedanceResult('t9', { token: 'tok', fetchImpl });
        assert.equal(res.profiles_dat, 'Profiles.dat text');
        assert.equal(fetchImpl.calls[0].url, `${IMPEDANCE_TASKS_URL}/t9/result`);
        assert.equal(fetchImpl.calls[0].init.headers.Authorization, 'Bearer tok');
    });

    test('ответ без profiles_dat → ошибка', async () => {
        const fetchImpl = mockFetch([{ body: { status: 'done', profiles_dat: '' } }]);
        await assert.rejects(
            () => fetchImpedanceResult('t10', { token: 'tok', fetchImpl }),
            /Сервер не вернул Profiles\.dat/,
        );
    });
});

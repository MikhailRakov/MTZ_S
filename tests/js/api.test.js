import test from 'node:test';
import assert from 'node:assert/strict';

import { apiCallWithTimeout } from '../../front/js/utils/api.js';

test('apiCallWithTimeout: таймаут возвращает TimeoutError, а не AbortError без причины', async () => {
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    console.log = () => {};
    globalThis.fetch = (url, config) => new Promise((resolve, reject) => {
        config.signal.addEventListener('abort', () => {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            reject(err);
        });
    });

    try {
        await assert.rejects(
            apiCallWithTimeout('/slow', 'GET', null, {}, null, 20),
            (err) => err.name === 'TimeoutError'
                && err.message === 'Request timed out after 20 ms'
                && err.cause?.name === 'AbortError'
        );
    } finally {
        globalThis.fetch = originalFetch;
        console.log = originalLog;
    }
});

test('apiCallWithTimeout: обычная ошибка сети пробрасывается без подмены на таймаут', async () => {
    const originalFetch = globalThis.fetch;
    const originalLog = console.log;
    console.log = () => {};
    globalThis.fetch = async () => {
        throw new TypeError('network down');
    };

    try {
        await assert.rejects(
            apiCallWithTimeout('/fail', 'GET', null, {}, null, 1000),
            (err) => err.name === 'TypeError' && err.message === 'network down'
        );
    } finally {
        globalThis.fetch = originalFetch;
        console.log = originalLog;
    }
});

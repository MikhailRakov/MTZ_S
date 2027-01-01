import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dictionary, { VERSION } from '../../front/js/i18n/dictionary.js';
import {
    LANGS,
    LANG_LABELS,
    normalizeLang,
    detectBrowserLang,
    compileDictionary,
    translateString,
    applyParams,
    makeT,
} from '../../front/js/i18n/i18nCore.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dictKeys = Object.keys(dictionary);
const CYRILLIC = /[\u0400-\u04FF]/;

function walkJsFiles(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkJsFiles(full));
        else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
}

function decodeJsLiteral(quote, body) {
    // Исходники локальные и доверенные; Function корректно разворачивает
    // \n, \', \", \uXXXX и остальные JS-escape так же, как парсер браузера.
    return Function(`"use strict"; return ${quote}${body}${quote}`)();
}

/* ------------------------------ словарь ------------------------------ */

test('i18n: словарь непустой и версия задана', () => {
    assert.ok(dictKeys.length > 200, `строк в словаре слишком мало: ${dictKeys.length}`);
    assert.equal(typeof VERSION, 'number');
});

test('i18n: у каждого ключа есть en/zh/ja, все значения непустые', () => {
    const bad = [];
    for (const [ru, val] of Object.entries(dictionary)) {
        if (!ru || !ru.trim()) bad.push('<пустой ключ>');
        for (const lang of ['en', 'zh', 'ja']) {
            const v = val && val[lang];
            if (typeof v !== 'string' || !v.trim()) bad.push(`${lang}: ${JSON.stringify(ru).slice(0, 60)}`);
        }
    }
    assert.deepEqual(bad, [], 'незаполненные переводы');
});

test('i18n: ключ — кириллица (ключуем русский исходный текст)', () => {
    const nonCyr = dictKeys.filter((k) => !/[\u0400-\u04FF]/.test(k));
    assert.deepEqual(nonCyr, [], 'ключи без русских букв');
});

test('i18n: плейсхолдеры {N} сохранены во всех языках', () => {
    const multiset = (s) => (s.match(/\{\d+\}/g) || []).sort().join(',');
    const bad = [];
    for (const [ru, val] of Object.entries(dictionary)) {
        const want = multiset(ru);
        for (const lang of ['en', 'zh', 'ja']) {
            if (multiset(val[lang]) !== want) bad.push(`${lang}: ${JSON.stringify(ru).slice(0, 50)} → ${JSON.stringify(val[lang]).slice(0, 50)}`);
        }
    }
    assert.deepEqual(bad, [], 'расхождение {N}-плейсхолдеров');
});

test('i18n: словарь не содержит декоративных эмодзи', () => {
    const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2B00}-\u{2BFF}]/gu;
    const bad = [];
    for (const [ru, val] of Object.entries(dictionary)) {
        if (EMOJI.test(ru)) {
            EMOJI.lastIndex = 0;
            bad.push(`ru: ${JSON.stringify(ru).slice(0, 40)}`);
        }
        EMOJI.lastIndex = 0;
        for (const lang of ['en', 'zh', 'ja']) {
            if (EMOJI.test(val[lang])) {
                EMOJI.lastIndex = 0;
                bad.push(`${lang}: ${JSON.stringify(ru).slice(0, 40)}`);
            }
            EMOJI.lastIndex = 0;
        }
    }
    assert.deepEqual(bad, [], 'декоративные эмодзи должны быть удалены');
});

test('i18n: переводы не совпадают с русским текстом (кроме технических строк)', () => {
    // Разрешаем совпадение только если строка не содержит кириллицы после
    // отбрасывания латинских токенов — иначе это незаполненный перевод.
    const suspicious = [];
    for (const [ru, val] of Object.entries(dictionary)) {
        for (const lang of ['en', 'zh', 'ja']) {
            if (val[lang] === ru && /[а-яё]{4,}/i.test(ru)) suspicious.push(`${lang}: ${ru.slice(0, 50)}`);
        }
    }
    assert.deepEqual(suspicious, [], 'похоже на машинный пропуск перевода');
});

test('i18n: в переводах en/zh/ja нет кириллицы', () => {
    const leaked = [];
    for (const [ru, val] of Object.entries(dictionary)) {
        for (const lang of ['en', 'zh', 'ja']) {
            if (CYRILLIC.test(val[lang])) leaked.push(`${lang}: ${ru.slice(0, 60)} → ${val[lang].slice(0, 60)}`);
        }
    }
    assert.deepEqual(leaked, [], 'в переводе остался русский текст');
});

test('i18n: терминология глоссария выдержана в обязательных парах', () => {
    const mustContain = [
        [/сопротивлени/i, 'en', 'resist'],
        [/импеданс/i, 'en', 'impedance'],
        [/станци/i, 'zh', '站点'],
        [/станци/i, 'ja', '観測点'],
        [/решени|задач/i, 'en', 'solution|task|run'],
    ];
    for (const [re, lang, needle] of mustContain) {
        const hits = dictKeys.filter((k) => re.test(k));
        assert.ok(hits.length > 0, `в словаре нет ключа, подходящего под ${re}`);
        const alt = needle.split('|');
        const found = hits.some((k) => alt.some((a) => dictionary[k][lang].toLowerCase().includes(a.toLowerCase())));
        assert.ok(found, `ни один перевод «${re}» не содержит «${needle}» (${lang})`);
    }
});

/* --------------------------- ядро перевода --------------------------- */

test('i18n: normalizeLang приводит коды браузера к_supported', () => {
    assert.equal(normalizeLang('en-US'), 'en');
    assert.equal(normalizeLang('zh-Hans-CN'), 'zh');
    assert.equal(normalizeLang('ja'), 'ja');
    assert.equal(normalizeLang('RU'), 'ru');
    assert.equal(normalizeLang('de'), 'ru', 'неподдерживаемый язык → русский по умолчанию');
    assert.equal(normalizeLang(''), 'ru');
    assert.equal(normalizeLang(undefined), 'ru');
});

test('i18n: detectBrowserLang берёт первый поддерживаемый язык', () => {
    assert.equal(detectBrowserLang({ languages: ['de-DE', 'ja-JP', 'en'] }), 'ja');
    assert.equal(detectBrowserLang({ languages: [] , language: 'en-GB'}), 'en');
    assert.equal(detectBrowserLang({ languages: ['ru-RU', 'en'] }), 'ru');
    assert.equal(detectBrowserLang({}), 'ru');
});

test('i18n: точное совпадение ключа переводится', () => {
    const c = compileDictionary(dictionary);
    const key = dictKeys.find((k) => !/\{\d\}/.test(k));
    assert.equal(translateString(key, 'en', c), dictionary[key].en);
    assert.equal(translateString(key, 'ru', c), key, 'русский всегда без изменений');
});

test('i18n: шаблон с {0} переводится, значение подставляется', () => {
    const fake = { 'Станция {0} — ошибка': { en: 'Station {0} — error', zh: '站点{0}出错', ja: '観測点{0}エラー' } };
    const c = compileDictionary(fake);
    assert.equal(translateString('Станция 1369712A — ошибка', 'en', c), 'Station 1369712A — error');
    assert.equal(translateString('Станция 1369712A — ошибка', 'ja', c), '観測点1369712Aエラー');
    assert.equal(translateString('Станция X — ошибка', 'ru', c), 'Станция X — ошибка');
});

test('i18n: несколько плейсхолдеров сохраняют порядок значений', () => {
    const fake = { 'Загружено {0} из {1}': { en: 'Loaded {1} of {0}', zh: '已加载 {1} / {0}', ja: '{0} 件中 {1} 件読み込み' } };
    const c = compileDictionary(fake);
    // Первый {0}=10, второй {1}=3 → в английском порядке меняются местами.
    assert.equal(translateString('Загружено 10 из 3', 'en', c), 'Loaded 3 of 10');
    assert.equal(translateString('Загружено 10 из 3', 'zh', c), '已加载 3 / 10');
});

test('i18n: более длинный ключ выигрывает у короткого', () => {
    const fake = {
        'Ошибка': { en: 'Error', zh: '错误', ja: 'エラー' },
        'Ошибка сети': { en: 'Network error', zh: '网络错误', ja: 'ネットワークエラー' },
    };
    const c = compileDictionary(fake);
    assert.equal(translateString('Ошибка сети', 'en', c), 'Network error');
    assert.equal(translateString('Ошибка', 'en', c), 'Error');
});

test('i18n: неизвестный текст остаётся как есть', () => {
    const c = compileDictionary(dictionary);
    assert.equal(translateString('Совсем не похожая строка 12345', 'en', c), 'Совсем не похожая строка 12345');
    assert.equal(translateString('', 'en', c), '');
});

test('i18n: русские значения внутри {N}-шаблонов переводятся рекурсивно', () => {
    const c = compileDictionary(dictionary);
    assert.equal(
        translateString('Ошибка: Не удалось скачать файл', 'en', c),
        'Error: Failed to download the file'
    );
    assert.equal(
        translateString('X (north): боковая область ограничена до 2.0 км (по скин-слою было бы 5.0 км)', 'en', c),
        'X (north): side margin limited to 2.0 km (skin depth would give 5.0 km)'
    );
    assert.equal(
        translateString('Ошибка: Сервер вернул 502: Bad Gateway', 'en', c),
        'Error: Server returned 502: Bad Gateway'
    );
    assert.equal(
        translateString('Расчёт от 01.01.2026 · последняя', 'en', c),
        'Computation dated 01.01.2026 · latest'
    );

    // t() получает параметры-значения отдельно от шаблона — они тоже должны
    // переводиться, иначе внутри английской фразы остаётся русский error.message.
    const tEn = makeT(() => 'en', c);
    assert.equal(tEn('Ошибка: {0}', 'Не удалось скачать файл'), 'Error: Failed to download the file');
    assert.equal(
        tEn('Станция {0}: некорректные координаты в rx_locs (NaN/Infinity)', 'X1'),
        'Station X1: invalid coordinates in rx_locs (NaN/Infinity)'
    );
    assert.equal(tEn('Ошибка: {0}', 'Server returned 502'), 'Error: Server returned 502');
});

test('i18n: динамические шаблоны не оставляют кириллицу в en/zh/ja', () => {
    const c = compileDictionary(dictionary);
    const samples = [
        'Ошибка: Не удалось скачать файл',
        'Ошибка: Сервер вернул 502: Bad Gateway',
        'X (north): боковая область ограничена до 2.0 км (по скин-слою было бы 5.0 км)',
        'Расчёт от 01.01.2026 · последняя',
        'Видно 4 396 / 4 704 ячеек',
        'Ячейка [X:1, Y:2, Z:0] · глубина 0–100 м · ρ = 100 Ом·м',
        'расчёт 3 · Phoenix 1',
        'Coarse.dat (сгенерирован, изменено 1 234 ячеек)',
        'Старый архив (без версии) — 01.01.2026',
        'Прочитано: 10 периодов, 4 станций',
    ];
    const leaked = [];
    for (const lang of ['en', 'zh', 'ja']) {
        for (const sample of samples) {
            const out = translateString(sample, lang, c);
            if (CYRILLIC.test(out)) leaked.push(`${lang}: ${sample} → ${out}`);
        }
    }
    assert.deepEqual(leaked, [], 'в переводах шаблонов осталась кириллица');
});

test('i18n: живые переключения переводят уже отрисованный текст через обратную таблицу', () => {
    const c = compileDictionary(dictionary);
    const samples = [
        'Видно 4 396 / 4 704 ячеек',
        'Ошибка: Не удалось скачать файл',
        'Расчёт от 01.01.2026 · последняя',
        'Coarse.dat (сгенерирован, изменено 1 234 ячеек)',
    ];
    const sequence = ['en', 'zh', 'ja', 'ru', 'en'];
    const bad = [];
    for (const sample of samples) {
        let current = sample;
        for (const lang of sequence) {
            current = translateString(current, lang, c);
            if (lang === 'ru') {
                if (current !== sample) bad.push(`ru: ${sample} → ${current}`);
            } else if (CYRILLIC.test(current) || current === sample) {
                bad.push(`${lang}: ${sample} → ${current}`);
            }
        }
    }
    assert.deepEqual(bad, [], 'переключение языка без перезагрузки оставило старый перевод');
});

test('i18n: обратный перевод шаблонов сохраняет параметры и переводит вложенный текст', () => {
    const c = compileDictionary(dictionary);
    assert.equal(
        translateString('Error: Failed to download the file', 'ru', c),
        'Ошибка: Не удалось скачать файл'
    );
    assert.equal(
        translateString('Error: Failed to download the file', 'zh', c),
        '错误：文件下载失败'
    );
    assert.equal(
        translateString('Showing 4 396 / 4 704 cells', 'ja', c),
        '4 396 / 4 704 セルを表示'
    );
    assert.equal(
        translateString('Computation dated 01.01.2026 · latest', 'ru', c),
        'Расчёт от 01.01.2026 · последняя'
    );
});

test('i18n: applyParams подставляет параметры и бережёт лишние {N}', () => {
    assert.equal(applyParams('a {0} b {1}', ['X', 'Y']), 'a X b Y');
    assert.equal(applyParams('a {0} b', []), 'a {0} b');
    assert.equal(applyParams('a {0} b', [0]), 'a 0 b');
    assert.equal(applyParams('a {5} b', ['x']), 'a {5} b');
});

test('i18n: отступы внутри текстового узла сохраняются при переводе', () => {
    const fake = { 'Сохранить': { en: 'Save', zh: '保存', ja: '保存' } };
    const c = compileDictionary(fake);
    assert.equal(translateString('  Сохранить\n', 'en', c), '  Save\n');
});

/* ------------------- полнота: статичная разметка ------------------- */

test('i18n: текстовые узлы static HTML покрыты словарём', () => {
    const pages = ['dashboard.html', 'index.html', 'coarse-generator.html', 'mesh.html'];
    const missing = [];
    for (const page of pages) {
        const file = path.join(HERE, '..', '..', 'front', page);
        if (!fs.existsSync(file)) continue;
        let html = fs.readFileSync(file, 'utf8');
        html = html.replace(/<script[\s\S]*?<\/script>/gi, ' ')
                   .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                   .replace(/<!--[\s\S]*?-->/g, ' ');
        const texts = html.split(/<[^>]+>/).map((s) => s.replace(/\s+/g, ' ').trim());
        for (const t of texts) {
            if (!/[\u0400-\u04FF]/.test(t)) continue;
            if (t.length > 240) continue;
            if (dictionary[t]) continue;
            missing.push(`${page}: ${JSON.stringify(t.slice(0, 70))}`);
        }
    }
    assert.deepEqual(missing, [], 'эти строки не найдены в словаре');
});

test('i18n: переводимые атрибуты static HTML покрыты словарём', () => {
    const c = compileDictionary(dictionary);
    const pages = fs.readdirSync(path.join(HERE, '..', '..', 'front'))
        .filter((name) => name.endsWith('.html'));
    const missing = [];
    for (const page of pages) {
        let html = fs.readFileSync(path.join(HERE, '..', '..', 'front', page), 'utf8');
        html = html.replace(/<script[\s\S]*?<\/script>/gi, ' ')
                   .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                   .replace(/<!--[\s\S]*?-->/g, ' ');
        const attrRe = /\b(?:placeholder|title|aria-label|alt)\s*=\s*(["'])([\s\S]*?)\1/gi;
        let m;
        while ((m = attrRe.exec(html)) !== null) {
            const value = m[2].replace(/\s+/g, ' ').trim();
            if (!value || !CYRILLIC.test(value)) continue;
            if (!c.normalized.has(value)) missing.push(`${page}: ${JSON.stringify(value.slice(0, 70))}`);
        }
    }
    assert.deepEqual(missing, [], 'переводимые атрибуты не найдены в словаре');
});

test('i18n: все литеральные ключи вызовов t() из front/js есть в словаре', () => {
    const jsDir = path.join(HERE, '..', '..', 'front', 'js');
    const callRe = /\bt\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*(?:,|\))/g;
    const missing = [];
    for (const file of walkJsFiles(jsDir)) {
        if (file.includes(`${path.sep}i18n${path.sep}`)) continue;
        const src = fs.readFileSync(file, 'utf8');
        let m;
        while ((m = callRe.exec(src)) !== null) {
            const quote = m[1];
            const body = m[2];
            if (quote === '`' && body.includes('${')) continue;
            const key = decodeJsLiteral(quote, body);
            if (!CYRILLIC.test(key)) continue;
            if (!dictionary[key]) {
                const rel = path.relative(path.join(HERE, '..', '..'), file);
                missing.push(`${rel}: ${JSON.stringify(key.slice(0, 80))}`);
            }
        }
    }
    assert.deepEqual(missing, [], 'в словаре нет ключей для вызовов t()');
});

test('i18n: в ключах словаря нет литеральных последовательностей \\n и \\t', () => {
    const bad = dictKeys.filter((k) => k.includes('\\n') || k.includes('\\t'));
    assert.deepEqual(bad, [], 'перенос строки в ключе должен быть реальным символом, а не двумя символами \\n');
});

test('i18n: LANGS и LANG_LABELS согласованы', () => {
    assert.deepEqual(LANGS, ['ru', 'en', 'zh', 'ja']);
    for (const l of LANGS) assert.ok(LANG_LABELS[l], `нет подписи для ${l}`);
});

test('i18n: setLanguage переводит уже отрисованный через t() DOM без перезагрузки', async () => {
    const { setLanguage } = await import('../../front/js/i18n/i18n.js');

    const makeEl = (tag = 'div', attrs = {}) => ({
        nodeType: 1,
        tagName: tag.toUpperCase(),
        children: [],
        _attrs: { ...attrs },
        closest() { return null; },
        getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
        },
        setAttribute(name, value) { this._attrs[name] = String(value); },
        appendText(value) {
            const text = { nodeType: 3, nodeValue: value, parentElement: this };
            this.children.push(text);
            return text;
        },
    });
    const body = makeEl('body');
    const textHost = makeEl('span');
    const textNode = textHost.appendText('Showing 4 396 / 4 704 cells');
    const attrHost = makeEl('div', { title: 'Computation dated 01.01.2026 · latest' });
    body.children.push(textHost, attrHost);

    const prevDoc = globalThis.document;
    const prevFilter = globalThis.NodeFilter;
    globalThis.NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };
    globalThis.document = {
        title: 'MTZ',
        documentElement: { lang: '' },
        body,
        querySelectorAll: () => [],
        createTreeWalker(root, _what, filter) {
            const nodes = [];
            const walk = (node) => {
                if (node !== root) {
                    const verdict = filter.acceptNode(node);
                    if (verdict === globalThis.NodeFilter.FILTER_REJECT) return;
                    if (verdict === globalThis.NodeFilter.FILTER_ACCEPT) nodes.push(node);
                }
                for (const child of node.children || []) walk(child);
            };
            walk(root);
            let i = 0;
            return { nextNode: () => nodes[i++] || null };
        },
    };

    try {
        setLanguage('en', { persist: false });
        setLanguage('zh', { persist: false });
        assert.equal(textNode.nodeValue, '可见 4 396 / 4 704 个单元');
        assert.equal(attrHost.getAttribute('title'), '计算时间 01.01.2026 · 最新');

        setLanguage('ru', { persist: false });
        assert.equal(textNode.nodeValue, 'Видно 4 396 / 4 704 ячеек');
        assert.equal(attrHost.getAttribute('title'), 'Расчёт от 01.01.2026 · последняя');

        setLanguage('en', { persist: false });
        assert.equal(textNode.nodeValue, 'Showing 4 396 / 4 704 cells');
        assert.equal(attrHost.getAttribute('title'), 'Computation dated 01.01.2026 · latest');
    } finally {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
        if (prevFilter === undefined) delete globalThis.NodeFilter;
        else globalThis.NodeFilter = prevFilter;
    }
});

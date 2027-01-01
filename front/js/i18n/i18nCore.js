/**
 * i18nCore.js — чистая логика перевода (без DOM), чтобы её можно было тестировать в node.
 *
 * Словарь: ключ = русский исходный текст, значение = { en, zh, ja }.
 * Два механизма подстановки:
 *   1. точное совпадение всего текста узла/строки с ключом;
 *   2. шаблоны с плейсхолдерами {0}, {1} — когда в русскую строку уже вставлены
 *      динамические значения («Станция 1369712A», «Решений: 5»). Такие ключи
 *      компилируются в регулярки, значения перехватываются и переносятся в перевод.
 *   3. обратные таблицы переводов — позволяют перевести уже отрисованную строку
 *      при смене языка без перезагрузки страницы (t() мог записать в DOM не ключ,
 *      а готовый перевод на текущем языке).
 */

export const LANGS = ['ru', 'en', 'zh', 'ja'];

/**нативные названия языков для селектора */
export const LANG_LABELS = {
    ru: 'Русский',
    en: 'English',
    zh: '中文',
    ja: '日本語',
};

const PLACEHOLDER_RE = /\{(\d+)\}/g;

/** Нормализовать код языка из navigator.language / localStorage в один из LANGS. */
export function normalizeLang(input) {
    const v = String(input || '').trim().toLowerCase();
    if (!v) return 'ru';
    const base = v.split(/[-_]/)[0];
    if (LANGS.includes(base)) return base;
    if (base === 'zho' || base === 'chi') return 'zh';
    if (base === 'jpn') return 'ja';
    if (base === 'rus') return 'ru';
    return 'ru';
}

/**
 * Определить язык браузера.
 * @param {{languages?: string[], language?: string}} [nav]
 */
export function detectBrowserLang(nav) {
    const n = nav || (typeof navigator !== 'undefined' ? navigator : null);
    if (!n) return 'ru';
    const list = (Array.isArray(n.languages) && n.languages.length)
        ? n.languages
        : (n.language ? [n.language] : []);
    for (const item of list) {
        const v = String(item || '').trim().toLowerCase();
        if (!v) continue;
        const base = v.split(/[-_]/)[0];
        // Не идём через normalizeLang: он недоступный язык сводит к русскому
        // как к умолчанию, а здесь нужно различать «браузер русский» и
        // «браузер немецкий» (второй тоже остаётся на русском, но позже).
        if (base === 'ru' || base === 'rus') return 'ru';
        if (base === 'en') return 'en';
        if (base === 'zh' || base === 'zho' || base === 'chi') return 'zh';
        if (base === 'ja' || base === 'jpn') return 'ja';
    }
    return 'ru';
}

function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Схлопнуть всеruns of whitespace в один пробел (DOM-узлы почти всегда с переносами). */
function collapseWs(s) {
    return String(s).replace(/\s+/g, ' ').trim();
}

function compileTemplatePattern(template) {
    // Шаблон с плейсхолдерами → регулярка: {0} → ([\s\S]+?).
    // Пробелы заменяем на \s+: в разметке между словами перенос строки
    // и отступ, а в словаре — одиночный пробел.
    let source = '';
    let last = 0;
    let m;
    const groups = [];
    const addLiteral = (literal) => {
        source += escapeRegExp(literal).replace(/ /g, '\\s+');
    };
    PLACEHOLDER_RE.lastIndex = 0;
    while ((m = PLACEHOLDER_RE.exec(template)) !== null) {
        addLiteral(template.slice(last, m.index));
        source += '([\\s\\S]+?)';
        groups.push(m[1]);
        last = m.index + m[0].length;
    }
    addLiteral(template.slice(last));
    return {
        re: new RegExp('^\\s*' + source + '\\s*$', ''),
        groups,
    };
}

/**
 * Скомпилировать словарь в структуру для поиска.
 * @param {Record<string, {en:string, zh:string, ja:string}>} dict
 * @returns {{exact: Map<string, object>, normalized: Map<string, object>, patterns: Array<{re: RegExp, key: string, groups: string[]}>, reverse: object}}
 */
export function compileDictionary(dict) {
    const exact = new Map();
    const normalized = new Map();
    const templates = [];
    const reverseExact = { en: new Map(), zh: new Map(), ja: new Map() };
    const reverseNormalized = { en: new Map(), zh: new Map(), ja: new Map() };
    const reverseTemplates = { en: [], zh: [], ja: [] };

    for (const [key, val] of Object.entries(dict || {})) {
        if (!key || !val) continue;
        exact.set(key, val);
        const norm = collapseWs(key);
        // При коллизии (два ключа совпадают после схлопывания) остаётся первый
        // по порядку в словаре — держите более конкретный ключ выше общего.
        if (!normalized.has(norm)) normalized.set(norm, val);
        if (PLACEHOLDER_RE.test(key)) {
            PLACEHOLDER_RE.lastIndex = 0;
            templates.push({ key, val });
        }

        // Обратные таблицы нужны для живого переключения языка: DOM-узлы,
        // отрисованные через t(), уже содержат перевод, а не русский ключ.
        // По ним можно восстановить исходную строку и перевести её заново
        // без перезагрузки страницы.
        for (const lang of ['en', 'zh', 'ja']) {
            const tr = val[lang];
            if (!tr) continue;
            PLACEHOLDER_RE.lastIndex = 0;
            const hasPlaceholders = PLACEHOLDER_RE.test(tr);
            PLACEHOLDER_RE.lastIndex = 0;
            if (hasPlaceholders) {
                reverseTemplates[lang].push({ key, val, template: tr });
            } else {
                if (!reverseExact[lang].has(tr)) reverseExact[lang].set(tr, { key, val });
                const trNorm = collapseWs(tr);
                if (!reverseNormalized[lang].has(trNorm)) reverseNormalized[lang].set(trNorm, { key, val });
            }
        }
    }

    // Более длинные (специфичные) шаблоны должны проверяться первыми,
    // иначе короткий ключ съест часть длинной строки.
    templates.sort((a, b) => b.key.length - a.key.length);

    const patterns = templates.map(({ key, val }) => {
        return { ...compileTemplatePattern(key), key, val };
    });

    const reversePatterns = { en: [], zh: [], ja: [] };
    for (const lang of ['en', 'zh', 'ja']) {
        reverseTemplates[lang].sort((a, b) => b.template.length - a.template.length);
        reversePatterns[lang] = reverseTemplates[lang].map(({ key, val, template }) => ({
            ...compileTemplatePattern(template),
            key,
            val,
            template,
        }));
    }

    return {
        exact,
        normalized,
        patterns,
        reverse: {
            exact: reverseExact,
            normalized: reverseNormalized,
            patterns: reversePatterns,
        },
    };
}

/** Перевести одну строку, подставив параметры. */
export function applyParams(text, params) {
    if (!params || !params.length) return text;
    return text.replace(PLACEHOLDER_RE, (whole, idx) => {
        const v = params[Number(idx)];
        return v === undefined || v === null ? whole : String(v);
    });
}

const CYRILLIC_RE = /[\u0400-\u04FF]/;
const MAX_GROUP_DEPTH = 3;

/**
 * Найти русский исходник или перевод по уже переведённой строке.
 * Нужно, когда DOM-узел был отрисован через t() и не хранит русский ключ.
 * Возвращает null, если строка не совпала ни с одним известным переводом.
 */
function reverseTranslate(text, lang, compiled, depth) {
    const reverse = compiled && compiled.reverse;
    if (!reverse || !text) return null;
    const trimmed = text.trim();
    if (!trimmed) return null;
    const norm = collapseWs(trimmed);

    for (const srcLang of ['en', 'zh', 'ja']) {
        const exactMap = reverse.exact[srcLang];
        let hit = exactMap && exactMap.get(text);
        if (!hit && reverse.normalized[srcLang]) {
            hit = reverse.normalized[srcLang].get(norm);
        }
        if (hit) {
            const target = lang === 'ru' ? hit.key : (hit.val[lang] || hit.key);
            if (text === trimmed) return target;
            const at = text.indexOf(trimmed);
            if (at >= 0) return text.slice(0, at) + target + text.slice(at + trimmed.length);
            return target;
        }

        const patterns = reverse.patterns[srcLang] || [];
        for (const { re, key, val, groups } of patterns) {
            const m = re.exec(text);
            if (!m) continue;
            const params = [];
            for (let i = 0; i < groups.length; i++) {
                const idx = Number(groups[i]);
                let param = m[i + 1];
                if (depth < MAX_GROUP_DEPTH && typeof param === 'string' && param.trim()) {
                    const inner = reverseTranslate(param, lang, compiled, depth + 1);
                    if (inner !== null) param = inner;
                }
                params[idx] = param;
            }
            const targetTemplate = lang === 'ru' ? key : (val[lang] || key);
            return applyParams(targetTemplate, params);
        }
    }
    return null;
}

/**
 * Перевести произвольный текст (в т.ч. с уже подставленными значениями).
 * Значения, попавшие в плейсхолдеры {N}, тоже могут быть русскими строками
 * (текст ошибки, подпись «Расчёт от …», статус) — их переводим рекурсивно,
 * иначе внутри английского шаблона оставался бы русский обрывок.
 * @param {string} text
 * @param {string} lang - 'ru' | 'en' | 'zh' | 'ja'
 * @param {object} compiled - результат compileDictionary
 * @param {number} [depth=0] - текущая глубина вложенности подстановок
 * @returns {string}
 */
export function translateString(text, lang, compiled, depth = 0) {
    if (!text) return text;
    if (!compiled) return text;

    if (lang === 'ru') {
        // Русские исходники не меняем; уже переведённые строки возвращаем
        // к русскому ключу (нужно при переключении языка без перезагрузки).
        const reverseHit = reverseTranslate(text, lang, compiled, depth);
        return reverseHit === null ? text : reverseHit;
    }

    const exactHit = compiled.exact.get(text);
    if (exactHit && exactHit[lang]) return exactHit[lang];

    // Шаблоны с плейсхолдерами: регулярки привязаны к началу/концу строки,
    // поэтому перевод заменяет узел целиком (значения подставляются из групп).
    if (compiled.patterns) {
        for (const { re, val, groups } of compiled.patterns) {
            const hit = val && val[lang];
            if (!hit) continue;
            const m = re.exec(text);
            if (!m) continue;
            const params = m.slice(1, groups.length + 1);
            if (depth < MAX_GROUP_DEPTH) {
                for (let i = 0; i < params.length; i++) {
                    const p = params[i];
                    if (typeof p === 'string' && p.trim() && CYRILLIC_RE.test(p)) {
                        const inner = translateString(p, lang, compiled, depth + 1);
                        if (inner !== p) params[i] = inner;
                    }
                }
            }
            return applyParams(hit, params);
        }
    }

    // Точное совпадение могло «спрятаться» за переносами строк и отступами:
    // узлы DOM почти всегда содержат их, поэтому сравниваем схлопнутую версию
    // и возвращаем перевод на том же месте (отступы исходного узла сохраняем).
    const trimmed = text.trim();
    if (trimmed) {
        const normHit = compiled.normalized && compiled.normalized.get(collapseWs(trimmed));
        if (normHit && normHit[lang]) {
            if (text === trimmed) return normHit[lang];
            const at = text.indexOf(trimmed);
            if (at >= 0) return text.slice(0, at) + normHit[lang] + text.slice(at + trimmed.length);
        }
    }

    // Узел мог быть отрисован через t() на текущем языке: прямой поиск по
    // русскому ключу не сработал — пробуем обратную таблицу переводов.
    const reverseHit = reverseTranslate(text, lang, compiled, depth);
    if (reverseHit !== null) return reverseHit;

    return text;
}

/**
 * Функция перевода для вызова из кода: t('Станция {0}', id).
 * Ключ — всегда русская строка; если её нет в словаре, возвращаем как есть.
 */
export function makeT(getLang, compiled) {
    return function t(ruText, ...params) {
        if (!ruText) return '';
        const lang = typeof getLang === 'function' ? getLang() : 'ru';
        if (lang === 'ru' || !compiled) return applyParams(ruText, params);
        const hit = translateString(ruText, lang, compiled);
        // Параметр-значение может быть русской строкой (error.message, статус):
        // переводим его отдельно, чтобы не получить «Error: Не удалось …».
        const prepared = params.map((p) => (
            typeof p === 'string' && p.trim() && CYRILLIC_RE.test(p)
                ? translateString(p, lang, compiled, 1)
                : p
        ));
        return applyParams(hit, prepared);
    };
}

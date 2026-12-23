// Общие хелперы безопасной вставки пользовательских строк в HTML-шаблоны.
// Любые данные, пришедшие с сервера/S3 (имена решений, файлов, статусы,
// сообщения об ошибках), должны проходить через escapeHtml перед подстановкой
// в innerHTML — иначе это DOM-XSS.

/**
 * Экранирует строку для безопасной вставки в HTML-контент или атрибут
 * (двойные и одинарные кавычки тоже экранируются).
 * @param {*} value
 * @returns {string}
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Разрешает только https-URL для изображений (например, photoURL из Firebase
 * Auth). Возвращает исходную строку или null, если URL небезопасен.
 * @param {*} value
 * @returns {string|null}
 */
export function safeHttpsUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    const base = (typeof window !== 'undefined' && window.location && window.location.origin)
      ? window.location.origin
      : 'https://localhost';
    const parsed = new URL(value.trim(), base);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

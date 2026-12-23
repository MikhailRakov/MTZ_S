/**
 * Общие утилиты для работы с модельными сетками.
 */

/**
 * Накопительные позиции границ ячеек: [0, c0, c0+c1, ...].
 * @param {number[]} cells — размеры ячеек вдоль оси
 * @returns {number[]} массив длины cells.length + 1
 */
export function calculatePositions(cells) {
    const positions = [0];
    let cumulative = 0;
    for (const cell of cells) {
        cumulative += cell;
        positions.push(cumulative);
    }
    return positions;
}

/** Суммарный размер (extent) оси по массиву ячеек. */
export function axisExtent(cells) {
    let total = 0;
    for (const cell of cells) total += cell;
    return total;
}

/**
 * Коэффициент визуального растяжения оси глубины (Z) для 3D-вьюверов.
 *
 * Геометрия модели и Coarse.dat не изменяются: коэффициент применяется только
 * при построении сцены, чтобы плоские в реальном масштабе геофизические модели
 * выглядели объёмно (по пропорциям близко к кубу). По горизонтали берётся
 * среднее X/Y, а Z только растягивается (никогда не сжимается).
 *
 * @param {number} xExtent — протяжённость модели по X (север), м
 * @param {number} yExtent — протяжённость модели по Y (восток), м
 * @param {number} zExtent — реальная глубина модели, м
 * @param {object} [options]
 * @param {number} [options.maxScale=40] — верхний предел растяжения
 * @returns {number} множитель для Z-координат сцены
 */
export function computeVisualZScale(xExtent, yExtent, zExtent, { maxScale = 40 } = {}) {
    const x = Math.abs(Number(xExtent));
    const y = Math.abs(Number(yExtent));
    const z = Math.abs(Number(zExtent));
    if (!(x > 0) || !(y > 0) || !(z > 0)) return 1;

    const horizontal = (x + y) / 2;
    const scale = horizontal / z;
    if (!Number.isFinite(scale)) return 1;

    const limit = Number.isFinite(maxScale) && maxScale >= 1 ? maxScale : 40;
    return Math.min(limit, Math.max(1, scale));
}

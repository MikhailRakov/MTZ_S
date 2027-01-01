/**
 * ParaView-подобный фильтр сопротивления:
 *  - по X — значения ρ (лог-шкала), а не непрерывный ползунок;
 *  - столбики — количество ячеек с данным ρ;
 *  - ломаная — alpha(ρ), где 0 скрывает ячейки, 1 показывает полностью.
 *
 * Чистые функции вынесены наружу, чтобы их можно было проверять в Node без DOM.
 */

import { formatRho } from './colorScaleLegend.js';
import { colormaps } from './colormaps.js';
import { t, getLocale } from '../i18n/i18n.js';
const DEFAULT_MAX_BINS = 64;
const DEGRADED_BIN_COUNT = 48;

export function clampAlpha(alpha) {
    return Math.max(0, Math.min(1, alpha));
}

/**
 * Собирает распределение валидных сопротивлений.
 * Если уникальных значений немного (типичная дискретная модель), каждый
 * столбик соответствует конкретному ρ. Для больших непрерывных моделей
 * значения объединяются в лог-бины.
 *
 * @param {ArrayLike<number>} rhoValues
 * @param {number} [maxBins]
 * @returns {{rho:number,count:number}[]}
 */
export function buildRhoHistogram(rhoValues, maxBins = DEFAULT_MAX_BINS) {
    const grouped = new Map();
    let minLog = Infinity;
    let maxLog = -Infinity;
    let total = 0;

    for (let i = 0; i < rhoValues.length; i++) {
        const rho = rhoValues[i];
        if (!isFinite(rho) || !(rho > 0)) continue;
        const logR = Math.log10(rho);
        // 7 значащих цифр достаточно, чтобы не плодить дубликаты из-за
        // Float32-шума и при этом не склеивать реально разные ρ.
        const key = Math.round(logR * 1e7);
        const prev = grouped.get(key);
        if (prev) {
            prev.count++;
            prev.sumLog += logR;
        } else {
            grouped.set(key, { count: 1, sumLog: logR });
        }
        if (logR < minLog) minLog = logR;
        if (logR > maxLog) maxLog = logR;
        total++;
    }

    if (total === 0) return [];

    const unique = [...grouped.values()]
        .map((item) => ({
            rho: Math.pow(10, item.sumLog / item.count),
            count: item.count,
        }))
        .sort((a, b) => a.rho - b.rho);

    if (unique.length <= maxBins) return unique;

    const binCount = Math.min(DEGRADED_BIN_COUNT, maxBins);
    const span = maxLog - minLog;
    const bins = Array.from({ length: binCount }, (_, i) => {
        const logLo = minLog + (span * i) / binCount;
        const logHi = minLog + (span * (i + 1)) / binCount;
        return {
            rho: Math.pow(10, (logLo + logHi) / 2),
            count: 0,
        };
    });

    for (const item of unique) {
        const logR = Math.log10(item.rho);
        let idx = span > 0 ? Math.floor(((logR - minLog) / span) * binCount) : 0;
        if (idx < 0) idx = 0;
        if (idx >= binCount) idx = binCount - 1;
        bins[idx].count += item.count;
    }

    return bins.filter((bin) => bin.count > 0);
}

/** Убирает дубликаты по ρ и сортирует опорные точки ломаной. */
export function normalizeTransferFunction(points) {
    if (!Array.isArray(points)) return [];
    const sorted = points
        .filter((p) => p && isFinite(p.rho) && p.rho > 0 && isFinite(p.alpha))
        .map((p) => ({ rho: Number(p.rho), alpha: clampAlpha(Number(p.alpha)) }))
        .sort((a, b) => Math.log10(a.rho) - Math.log10(b.rho));

    const result = [];
    for (const point of sorted) {
        const prev = result[result.length - 1];
        if (prev && Math.abs(Math.log10(prev.rho) - Math.log10(point.rho)) < 1e-7) {
            prev.alpha = point.alpha;
        } else {
            result.push(point);
        }
    }
    return result;
}

/**
 * alpha(ρ) с линейной интерполяцией по log10(ρ).
 * За пределами крайних точек alpha равна крайнему значению.
 */
export function evaluateTransferAlpha(logRho, points) {
    if (!Array.isArray(points) || points.length === 0) return 1;
    if (!isFinite(logRho)) return 0;

    const firstLog = Math.log10(points[0].rho);
    if (logRho <= firstLog) return points[0].alpha;
    const last = points[points.length - 1];
    const lastLog = Math.log10(last.rho);
    if (logRho >= lastLog) return last.alpha;

    for (let i = 1; i < points.length; i++) {
        const rightLog = Math.log10(points[i].rho);
        if (logRho <= rightLog) {
            const leftLog = Math.log10(points[i - 1].rho);
            const span = rightLog - leftLog;
            if (span <= 0) return points[i].alpha;
            const t = (logRho - leftLog) / span;
            return points[i - 1].alpha + (points[i].alpha - points[i - 1].alpha) * t;
        }
    }
    return last.alpha;
}

function getRhoDomain(bins, fallback) {
    if (bins.length === 0) {
        const rho = fallback > 0 ? fallback : 100;
        return { minRho: rho, maxRho: rho };
    }
    return {
        minRho: bins[0].rho,
        maxRho: bins[bins.length - 1].rho,
    };
}

function makeDefaultPoints(domain) {
    const { minRho, maxRho } = domain;
    if (!(maxRho > minRho)) return [{ rho: minRho, alpha: 1 }];
    return [
        { rho: minRho, alpha: 1 },
        { rho: maxRho, alpha: 1 },
    ];
}

/**
 * Создаёт интерактивную диаграмму в контейнере.
 *
 * @param {HTMLElement} container
 * @param {{rhoValues: ArrayLike<number>}} modelData
 * @param {import('./resultViewer.js').ResultViewer} viewer
 * @param {{hintEl?: HTMLElement, onChange?: Function}} [options]
 */
export function createRhoTransferFunction(container, modelData, viewer, options = {}) {
    if (!container || !viewer) return null;

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const HEIGHT = 190;
    const MARGIN = { left: 46, right: 14, top: 10, bottom: 26 };

    let bins = [];
    let domain = { minRho: 100, maxRho: 100 };
    let points = [];
    let dragging = null;
    let rafId = 0;
    let resizeRaf = 0;
    let destroyed = false;

    const updateHint = () => {
        if (!options.hintEl) return;
        const visible = viewer._visibleCellCount;
        const total = modelData.rhoValues?.length || 0;
        if (Number.isFinite(visible)) {
            options.hintEl.textContent = t(
                'Видно {0} / {1} ячеек',
                visible.toLocaleString(getLocale()), total.toLocaleString(getLocale())
            );
        } else {
            options.hintEl.textContent = 'Линия — alpha(ρ)';
        }
    };

    const applyToViewer = () => {
        points = normalizeTransferFunction(points);
        if (points.length === 0) points = makeDefaultPoints(domain);
        viewer.setTransferFunction(points);
        updateHint();
        if (typeof options.onChange === 'function') {
            options.onChange(points.map((p) => ({ ...p })));
        }
    };

    const refreshData = () => {
        bins = buildRhoHistogram(modelData.rhoValues);
        let actualMin = Infinity;
        let actualMax = -Infinity;
        for (let i = 0; i < modelData.rhoValues.length; i++) {
            const rho = modelData.rhoValues[i];
            if (!isFinite(rho) || !(rho > 0)) continue;
            if (rho < actualMin) actualMin = rho;
            if (rho > actualMax) actualMax = rho;
        }
        domain = isFinite(actualMin) && actualMax >= actualMin
            ? { minRho: actualMin, maxRho: actualMax }
            : getRhoDomain(bins, viewer.colorScale?.dataMin);

        if (points.length === 0) {
            points = makeDefaultPoints(domain);
        } else {
            // Если после редактирования появилось ρ за пределами старой шкалы,
            // продлеваем крайний участок с той же alpha.
            const firstLog = Math.log10(points[0].rho);
            const lastLog = Math.log10(points[points.length - 1].rho);
            if (Math.log10(domain.minRho) < firstLog - 1e-7) {
                points.unshift({ rho: domain.minRho, alpha: points[0].alpha });
            }
            if (Math.log10(domain.maxRho) > lastLog + 1e-7) {
                points.push({ rho: domain.maxRho, alpha: points[points.length - 1].alpha });
            }
        }
        points = normalizeTransferFunction(points);
    };

    const getLayout = () => {
        const width = Math.max(280, Math.round(container.clientWidth || 620));
        const plotLeft = MARGIN.left;
        const plotRight = width - MARGIN.right;
        const plotTop = MARGIN.top;
        const plotBottom = HEIGHT - MARGIN.bottom;
        const logMin = Math.log10(domain.minRho);
        const logMax = Math.log10(domain.maxRho);
        const logSpan = logMax - logMin;
        return {
            width,
            plotLeft,
            plotRight,
            plotTop,
            plotBottom,
            plotWidth: plotRight - plotLeft,
            plotHeight: plotBottom - plotTop,
            logMin,
            logMax,
            logSpan,
            xOfLog: (logR) => {
                if (logSpan <= 0) return (plotLeft + plotRight) / 2;
                const t = (logR - logMin) / logSpan;
                return plotLeft + Math.max(0, Math.min(1, t)) * (plotRight - plotLeft);
            },
            yOfAlpha: (alpha) => plotBottom - clampAlpha(alpha) * (plotBottom - plotTop),
            alphaOfY: (y) => {
                const t = (plotBottom - y) / Math.max(1, plotBottom - plotTop);
                return clampAlpha(t);
            },
        };
    };

    const render = () => {
        if (destroyed) return;
        const layout = getLayout();
        const {
            width, plotLeft, plotRight, plotTop, plotBottom,
            plotWidth, plotHeight, logMin, logMax, logSpan, xOfLog, yOfAlpha,
        } = layout;

        const maxCount = bins.reduce((m, b) => Math.max(m, b.count), 1);
        const barHalf = (bin, idx) => {
            if (bins.length <= 1) return 12;
            const logR = Math.log10(bin.rho);
            const prev = idx > 0 ? Math.log10(bins[idx - 1].rho) : null;
            const next = idx < bins.length - 1 ? Math.log10(bins[idx + 1].rho) : null;
            const leftDist = prev == null ? (next - logR) : (logR - prev);
            const rightDist = next == null ? (logR - prev) : (next - logR);
            const distance = Math.min(leftDist, rightDist);
            const px = logSpan > 0 ? (distance / logSpan) * plotWidth : 24;
            return Math.max(2.5, Math.min(14, px * 0.36));
        };

        const gridLines = [0, 0.25, 0.5, 0.75, 1].map((a) => {
            const y = yOfAlpha(a);
            const label = a === 0 || a === 0.5 || a === 1 ? a.toFixed(1).replace(/\.0$/, '') : '';
            return `
                <line class="rho-transfer-grid" x1="${plotLeft}" y1="${y}" x2="${plotRight}" y2="${y}"></line>
                ${label ? `<text class="rho-transfer-axis-label" x="${plotLeft - 7}" y="${y + 3}" text-anchor="end">${label}</text>` : ''}
            `;
        }).join('');

        const sortedPoints = normalizeTransferFunction(points);
        const palette = colormaps[viewer.settings?.colormap] || colormaps.jet;

        const bars = bins.map((bin, idx) => {
            const x = xOfLog(Math.log10(bin.rho));
            const half = barHalf(bin, idx);
            const h = Math.max(2, (bin.count / maxCount) * plotHeight * 0.92);
            const y = plotBottom - h;
            const logR = Math.log10(bin.rho);
            const colorT = logSpan > 0 ? Math.max(0, Math.min(1, (logR - logMin) / logSpan)) : 0.5;
            const [r, g, b] = palette(colorT);
            const fill = `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
            const binAlpha = evaluateTransferAlpha(logR, sortedPoints);
            const hiddenClass = binAlpha <= 1e-6 ? ' is-hidden' : '';
            return `
                <rect class="rho-hist-bar${hiddenClass}" data-bin-index="${idx}"
                      x="${(x - half).toFixed(2)}" y="${y.toFixed(2)}"
                      width="${(half * 2).toFixed(2)}" height="${h.toFixed(2)}" rx="1.5"
                      fill="${fill}">
                    <title>${t('{0} Ω·м — {1} яч. · alpha {2}', formatRho(bin.rho), bin.count.toLocaleString(getLocale()), binAlpha.toFixed(2))}</title>
                </rect>
            `;
        }).join('');

        const leftAlpha = evaluateTransferAlpha(logMin, sortedPoints);
        const rightAlpha = evaluateTransferAlpha(logMax, sortedPoints);
        const polyline = [`${plotLeft},${yOfAlpha(leftAlpha).toFixed(2)}`];
        for (const p of sortedPoints) {
            polyline.push(`${xOfLog(Math.log10(p.rho)).toFixed(2)},${yOfAlpha(p.alpha).toFixed(2)}`);
        }
        polyline.push(`${plotRight},${yOfAlpha(rightAlpha).toFixed(2)}`);

        const areaPath = `M ${plotLeft} ${plotBottom} ` +
            polyline.map((pair, idx) => `${idx === 0 ? 'L' : 'L'} ${pair.replace(',', ' ')}`).join(' ') +
            ` L ${plotRight} ${plotBottom} Z`;

        const markers = sortedPoints.map((p, idx) => {
            const x = xOfLog(Math.log10(p.rho));
            const y = yOfAlpha(p.alpha);
            return `
                <circle class="rho-transfer-point" data-point-index="${idx}"
                        cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="6"
                        tabindex="0" role="slider" aria-orientation="vertical"
                        aria-valuemin="0" aria-valuemax="1"
                        aria-valuenow="${p.alpha.toFixed(2)}"
                        aria-label="${t('{0} Ω·м', formatRho(p.rho))}">
                    <title>${t('{0} Ω·м · alpha {1} (двойной клик — удалить)', formatRho(p.rho), p.alpha.toFixed(2))}</title>
                </circle>
            `;
        }).join('');

        const midRho = Math.sqrt(domain.minRho * domain.maxRho);
        const xAxisLabels = [
            { x: plotLeft, text: formatRho(domain.minRho), anchor: 'start' },
            { x: (plotLeft + plotRight) / 2, text: formatRho(midRho), anchor: 'middle' },
            { x: plotRight, text: formatRho(domain.maxRho), anchor: 'end' },
        ].map((l) => `
            <text class="rho-transfer-axis-label" x="${l.x}" y="${HEIGHT - 7}" text-anchor="${l.anchor}">${l.text}</text>
        `).join('');

        container.innerHTML = `
            <svg class="rho-transfer-svg" xmlns="${SVG_NS}" viewBox="0 0 ${width} ${HEIGHT}" preserveAspectRatio="none"
                 role="img" aria-label="${t('Гистограмма сопротивлений и кривая alpha')}">
                <rect class="rho-transfer-plot-bg" x="${plotLeft}" y="${plotTop}"
                      width="${plotWidth}" height="${plotHeight}"></rect>
                ${gridLines}
                <g class="rho-transfer-bars">${bars}</g>
                <path class="rho-transfer-area" d="${areaPath}"></path>
                <polyline class="rho-transfer-line" points="${polyline.join(' ')}"></polyline>
                <g class="rho-transfer-points">${markers}</g>
                <line class="rho-transfer-axis" x1="${plotLeft}" y1="${plotBottom}" x2="${plotRight}" y2="${plotBottom}"></line>
                ${xAxisLabels}
                <text class="rho-transfer-axis-label rho-transfer-axis-title" x="${plotLeft}" y="${plotTop - 1}">alpha</text>
                <text class="rho-transfer-axis-label rho-transfer-axis-title" x="${plotRight}" y="${plotTop - 1}" text-anchor="end">ρ, Ω·м</text>
            </svg>
        `;
    };

    const scheduleApply = () => {
        if (rafId) return;
        rafId = requestAnimationFrame(() => {
            rafId = 0;
            applyToViewer();
            render();
        });
    };

    const eventToChart = (event) => {
        const svg = container.querySelector('svg');
        if (!svg) return null;
        const rect = svg.getBoundingClientRect();
        const layout = getLayout();
        const width = rect.width || layout.width;
        const height = rect.height || HEIGHT;
        const x = ((event.clientX - rect.left) / width) * layout.width;
        const y = ((event.clientY - rect.top) / height) * HEIGHT;
        return { x, y, layout };
    };

    const findPointIndexByRho = (rho) => {
        const logR = Math.log10(rho);
        return points.findIndex((p) => Math.abs(Math.log10(p.rho) - logR) < 1e-7);
    };

    const nearestBinRho = (x, layout) => {
        if (bins.length === 0) return layout.logSpan > 0
            ? Math.pow(10, layout.logMin)
            : domain.minRho;
        const logR = layout.logSpan > 0
            ? layout.logMin + ((x - layout.plotLeft) / layout.plotWidth) * layout.logSpan
            : layout.logMin;
        let best = bins[0];
        let bestDist = Infinity;
        for (const bin of bins) {
            const dist = Math.abs(Math.log10(bin.rho) - logR);
            if (dist < bestDist) {
                best = bin;
                bestDist = dist;
            }
        }
        return best.rho;
    };

    const startDrag = (event, targetInfo) => {
        const chart = eventToChart(event);
        if (!chart) return;
        const { layout } = chart;

        let rho = targetInfo.rho;
        let alpha = targetInfo.alpha;
        let pointIndex = targetInfo.pointIndex;

        if (pointIndex == null) {
            if (targetInfo.fromBar) {
                alpha = evaluateTransferAlpha(Math.log10(rho), points);
            } else {
                alpha = layout.alphaOfY(chart.y);
            }
            pointIndex = findPointIndexByRho(rho);
            if (pointIndex < 0) {
                points.push({ rho, alpha });
                points = normalizeTransferFunction(points);
                pointIndex = findPointIndexByRho(rho);
            } else {
                points[pointIndex].alpha = alpha;
            }
        }

        dragging = { idx: pointIndex, pointerId: event.pointerId, kind: targetInfo.pointIndex == null ? 'create' : 'point' };
        event.preventDefault();
        try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch (_) { /* ignore */ }
        applyToViewer();
        render();
    };

    container.addEventListener('pointerdown', (event) => {
        if (event.button != null && event.button !== 0) return;
        const target = event.target;
        const circle = target?.closest?.('.rho-transfer-point');
        const bar = target?.closest?.('.rho-hist-bar');
        const chart = eventToChart(event);
        if (!chart) return;
        const { layout } = chart;
        const insidePlot = chart.x >= layout.plotLeft && chart.x <= layout.plotRight &&
            chart.y >= layout.plotTop && chart.y <= layout.plotBottom;

        if (circle) {
            const idx = parseInt(circle.dataset.pointIndex, 10);
            if (!Number.isInteger(idx) || !points[idx]) return;
            startDrag(event, {
                pointIndex: idx,
                rho: points[idx].rho,
                alpha: points[idx].alpha,
            });
        } else if (bar) {
            const binIdx = parseInt(bar.dataset.binIndex, 10);
            if (!Number.isInteger(binIdx) || !bins[binIdx]) return;
            startDrag(event, {
                rho: bins[binIdx].rho,
                alpha: 1,
                pointIndex: null,
                fromBar: true,
            });
        } else if (insidePlot) {
            startDrag(event, {
                rho: nearestBinRho(chart.x, layout),
                alpha: layout.alphaOfY(chart.y),
                pointIndex: null,
                fromBar: false,
            });
        }
    });

    container.addEventListener('pointermove', (event) => {
        if (!dragging || event.pointerId !== dragging.pointerId) return;
        const chart = eventToChart(event);
        if (!chart || !points[dragging.idx]) return;
        points[dragging.idx].alpha = chart.layout.alphaOfY(chart.y);
        scheduleApply();
    });

    const finishDrag = (event) => {
        if (!dragging || (event && event.pointerId !== dragging.pointerId)) return;
        try { container.releasePointerCapture?.(dragging.pointerId); } catch (_) { /* ignore */ }
        dragging = null;
        render();
    };
    container.addEventListener('pointerup', finishDrag);
    container.addEventListener('pointercancel', finishDrag);

    container.addEventListener('dblclick', (event) => {
        const circle = event.target?.closest?.('.rho-transfer-point');
        if (!circle) return;
        const idx = parseInt(circle.dataset.pointIndex, 10);
        if (!Number.isInteger(idx) || idx < 0 || idx >= points.length) return;
        if (points.length <= 1) return;
        points.splice(idx, 1);
        applyToViewer();
        render();
    });

    container.addEventListener('keydown', (event) => {
        const circle = event.target?.closest?.('.rho-transfer-point');
        if (!circle) return;
        const idx = parseInt(circle.dataset.pointIndex, 10);
        if (!Number.isInteger(idx) || !points[idx]) return;
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        const delta = event.key === 'ArrowUp' ? 0.05 : -0.05;
        points[idx].alpha = clampAlpha(points[idx].alpha + delta);
        applyToViewer();
        render();
    });

    const onResize = () => {
        if (resizeRaf) return;
        resizeRaf = requestAnimationFrame(() => {
            resizeRaf = 0;
            render();
        });
    };
    window.addEventListener('resize', onResize);
    let resizeObserver = null;
    if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(onResize);
        resizeObserver.observe(container);
    }

    refreshData();
    applyToViewer();
    render();

    return {
        reset() {
            points = makeDefaultPoints(domain);
            applyToViewer();
            render();
        },
        refresh() {
            refreshData();
            applyToViewer();
            render();
        },
        getPoints() {
            return points.map((p) => ({ ...p }));
        },
        setPoints(nextPoints) {
            points = normalizeTransferFunction(nextPoints);
            if (points.length === 0) points = makeDefaultPoints(domain);
            applyToViewer();
            render();
        },
        redraw() {
            render();
        },
        destroy() {
            destroyed = true;
            if (rafId) cancelAnimationFrame(rafId);
            if (resizeRaf) cancelAnimationFrame(resizeRaf);
            window.removeEventListener('resize', onResize);
            resizeObserver?.disconnect();
            container.innerHTML = '';
        },
    };
}


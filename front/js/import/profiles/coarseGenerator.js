// Coarse Grid Generator with 3D Visualization
// Three.js загружается лениво (dynamic import) — только при первом вызове
// init3DVisualization(). Это экономит ~600 KB в начальной загрузке страницы.

import { loadThree } from '../../utils/threeLoader.js';
import { createCoordinateAxes } from '../../utils/coordinateAxes.js';
import { t } from '../../i18n/i18n.js';
import {
    calculatePositions as sharedCalculatePositions,
    computeVisualZScale
} from '../../utils/gridUtils.js';

// Defaults for the automatic grid size suggestion.
// Horizontal cell size is derived from the station spacing. The skin depth
// d = 503 * sqrt(rho * T) is used only as an upper limit for side padding and
// depth; the final model stays tied to the size of the survey network.
export const GRID_DEFAULTS = {
    cellsPerSpacing: 1.5,      // core cell size = station spacing / this
    boundarySkin: 2.0,         // distance from the outermost station to the side boundary, in skin depths
    depthSkin: 2.5,            // model bottom, in skin depths at the longest period
    padding: 1.2,              // core zone = station extent * this (kept internal, not in the UI)
    growthFactor: 1.15,        // geometric growth of horizontal padding cells
    rhoBackground: 100,        // both the starting model value and the rho used for skin depth
    zLayerGrowth: 1.08,        // gentle growth used to size the Z column for targetDepth
    zFirstSkinFraction: 0.1,   // first Z layer ~ 0.1 * skin depth at the shortest period
    zMinAverageFraction: 0.1,  // thinnest Z layer >= 10% of the average layer thickness
    maxPaddingRatio: 0.5,      // side padding <= 0.5 * core zone on each side
    maxDepthRatio: 0.75,       // model depth <= 0.75 * max station range
    maxModelDepth: 50000,      // Moho boundary (~50 km): deeper than this is mantle, MTZ cannot resolve it
    maxSideMarginDepthFactor: 1.0, // side padding <= 1 * model depth (realistic box, not hundreds of km)
    minCells: 6,
    minZCells: 10,
    maxZCells: 100,
    maxCells: 200,
    minCellSize: 200,          // sanity clamps for the target horizontal cell size, m
    maxCellSize: 200000,
    fallbackCellSize: 30000    // used when no target cell size is supplied at all
};

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

export class CoarseGenerator {
    constructor() {
        this.profilesData = null;
        this.generatedCoarse = null;
        this.scene = null;
        this.camera = null;
        this.renderer = null;
        this.controls = null;
        this.gridMesh = null;
        this._THREE = null;
        this._OrbitControls = null;
        this._zVisualScale = 1;    // только отображение: глубина сцены = реальная глубина * множитель
    }

    /** Ленивая загрузка Three.js (общий загрузчик ./threeLoader.js). */
    async _ensureThree() {
        if (this._THREE) return { THREE: this._THREE, OrbitControls: this._OrbitControls };
        const { THREE, OrbitControls } = await loadThree();
        this._THREE = THREE;
        this._OrbitControls = OrbitControls;
        return { THREE: this._THREE, OrbitControls: this._OrbitControls };
    }

    // Parse Profiles.dat file
    parseProfilesData(fileContent) {
        const lines = fileContent.split('\n');
        const periods = new Set();
        const stationsMap = new Map(); // Map: station code -> {x, y, z}

        for (const line of lines) {
            if (line.trim().startsWith('#') || line.trim().startsWith('>') || !line.trim()) continue;

            const parts = line.trim().split(/\s+/);
            if (parts.length >= 7) {
                const period = parseFloat(parts[0]);
                const code = parts[1];
                const x = parseFloat(parts[4]); // X coordinate (column 5)
                const y = parseFloat(parts[5]); // Y coordinate (column 6)
                const z = parseFloat(parts[6]); // Z coordinate (column 7)

                if (!isNaN(period) && !isNaN(x) && !isNaN(y)) {
                    periods.add(period);
                    // Store unique station coordinates (avoid duplicates from multiple periods/components)
                    if (!stationsMap.has(code)) {
                        stationsMap.set(code, { x, y, z });
                    }
                }
            }
        }

        // Extract unique coordinates
        const xCoords = Array.from(stationsMap.values()).map(s => s.x);
        const yCoords = Array.from(stationsMap.values()).map(s => s.y);

        return {
            numStations: stationsMap.size,
            numPeriods: periods.size,
            xMin: Math.min(...xCoords),
            xMax: Math.max(...xCoords),
            yMin: Math.min(...yCoords),
            yMax: Math.max(...yCoords),
            xRange: Math.max(...xCoords) - Math.min(...xCoords),
            yRange: Math.max(...yCoords) - Math.min(...yCoords),
            stations: Array.from(stationsMap.keys()),
            // Per-axis coordinate lists, used to derive the station spacing
            xCoords,
            yCoords,
            periods: Array.from(periods).sort((a, b) => a - b)
        };
    }

    // Skin depth for a homogeneous half-space: d = 503 * sqrt(rho / f) = 503 * sqrt(rho * T)
    skinDepth(rho, periodSec) {
        if (!(rho > 0) || !(periodSec > 0)) return NaN;
        return 503 * Math.sqrt(rho * periodSec);
    }

    // Representative station spacing along one axis.
    // Uses the MEDIAN gap between distinct coordinates, not the minimum: stations
    // often form a cross, so stations of the perpendicular profile share a
    // coordinate and the smallest gap would just be an outlier.
    axisSpacing(coords) {
        if (!Array.isArray(coords) || coords.length < 2) return NaN;

        const unique = Array.from(new Set(coords.map(v => Math.round(v)))).sort((a, b) => a - b);
        if (unique.length < 2) return NaN;

        const gaps = [];
        for (let i = 1; i < unique.length; i++) {
            const gap = unique[i] - unique[i - 1];
            if (gap > 1) gaps.push(gap);
        }
        if (!gaps.length) return NaN;

        gaps.sort((a, b) => a - b);
        return gaps[Math.floor(gaps.length / 2)];
    }

    // Smallest n such that a geometric run of n cells spans at least `distance`.
    //   offset = 1: sum_{i=1..n} startSize * g^i   (X/Y padding - the first cell is already grown)
    //   offset = 0: sum_{i=0..n-1} startSize * g^i (Z layers - the run starts at startSize itself)
    geometricCount(startSize, growthFactor, distance, offset = 1) {
        if (!(startSize > 0) || !(distance > 0)) return 0;

        const g = growthFactor;
        const first = offset === 1 ? startSize * g : startSize;

        if (!(g > 1.000001)) return Math.max(1, Math.ceil(distance / first));

        const n = Math.log(1 + (distance * (g - 1)) / first) / Math.log(g);
        return Math.max(1, Math.ceil(n - 1e-9));
    }

    // Total length of such a geometric run of n cells
    geometricSum(startSize, growthFactor, n, offset = 1) {
        if (!(startSize > 0) || n <= 0) return 0;

        const g = growthFactor;
        const first = offset === 1 ? startSize * g : startSize;

        if (!(g > 1.000001)) return first * n;

        return (first * (Math.pow(g, n) - 1)) / (g - 1);
    }

    // Suggest the cell count for one horizontal axis
    suggestAxis(min, max, coords, o, ctx, axisLabel, notes) {
        const range = Math.max(max - min, 0);

        // Station spacing: median gap -> even spread over the range -> skin depth
        let spacing = this.axisSpacing(coords);
        let spacingSource = 'median';

        if (!(spacing > 0)) {
            const nUnique = new Set((coords || []).map(v => Math.round(v))).size;
            if (nUnique > 1 && range > 0) {
                spacing = range / (nUnique - 1);
                spacingSource = 'range';
            }
        }
        if (!(spacing > 0)) {
            spacing = (ctx.skinMin / 10) * o.cellsPerSpacing;
            spacingSource = 'skin';
            notes.push(t('{0}: шаг станций определить нельзя, размер ячейки взят от скин-слоя', t(axisLabel)));
        }

        const wanted = spacing / o.cellsPerSpacing;
        const target = clamp(wanted, o.minCellSize, o.maxCellSize);
        if (Math.abs(target - wanted) > 1) {
            notes.push(t('{0}: целевой размер ячейки ограничен до {1} км', t(axisLabel), (target / 1000).toFixed(1)));
        }

        const coreExtent = Math.max(range * o.padding, target);
        // The skin depth can be much larger than the survey itself (e.g. at
        // T = 1000 s). Keep side padding tied to the station network and use
        // the skin-based boundary only as an upper physical limit.
        const sideMarginLimit = Math.max(coreExtent * o.maxPaddingRatio, target);
        const skinMargin = ctx.boundaryDistance;
        const sideMargin = Math.min(skinMargin, sideMarginLimit);
        if (skinMargin > sideMargin + 1) {
            notes.push(t(
                '{0}: боковая область ограничена до {1} км (по скин-слою было бы {2} км)',
                t(axisLabel), (sideMargin / 1000).toFixed(1), (skinMargin / 1000).toFixed(1)
            ));
        }

        const coreHalf = Math.max(1, Math.ceil(coreExtent / 2 / target));
        const padHalf = Math.max(1, this.geometricCount(target, o.growthFactor, sideMargin, 1));

        // Always even -> mirror-symmetric without a centre cell, like the reference file
        let nCells = 2 * (coreHalf + padHalf);
        const maxEven = o.maxCells - (o.maxCells % 2);
        const minEven = o.minCells + (o.minCells % 2);

        if (nCells > maxEven) {
            notes.push(t(
                '{0}: нужно {1} ячеек, ограничено до {2} — ячейка ядра будет крупнее целевой',
                t(axisLabel), nCells, maxEven
            ));
            nCells = maxEven;
        }
        if (nCells < minEven) nCells = minEven;

        return {
            spacing, spacingSource, target, coreExtent, sideMargin,
            coreHalf, padHalf, nCells,
            skinMargin, sideMarginLimited: skinMargin > sideMargin + 1
        };
    }

    // Reduce a side padding to the cap (e.g. proportional to the model depth)
    // and recompute the padding cell count. The core (station) zone is untouched.
    capAxisSideMargin(axis, maxMargin, o, axisLabel, notes) {
        if (!(maxMargin >= 0) || !(axis.sideMargin > maxMargin + 1)) return axis;
        const sideMargin = maxMargin;
        const padHalf = Math.max(1,
            this.geometricCount(axis.target, o.growthFactor, sideMargin, 1));
        let nCells = 2 * (axis.coreHalf + padHalf);
        const maxEven = o.maxCells - (o.maxCells % 2);
        const minEven = o.minCells + (o.minCells % 2);
        if (nCells > maxEven) {
            notes.push(t('{0}: нужно {1} ячеек, ограничено до {2}', t(axisLabel), nCells, maxEven));
            nCells = maxEven;
        }
        if (nCells < minEven) nCells = minEven;
        notes.push(t(
            '{0}: боковая область ограничена до {1} км (не более глубины модели; без этого ограничения было бы {2} км)',
            t(axisLabel), (sideMargin / 1000).toFixed(1), (axis.sideMargin / 1000).toFixed(1)
        ));
        return { ...axis, sideMargin, padHalf, nCells, sideMarginLimited: true };
    }

    // Derive the whole grid configuration from the data.
    // Pure function of (profilesStats, overrides) - safe to call on every form change.
    suggestGridConfig(profilesStats, overrides = {}) {
        const o = { ...GRID_DEFAULTS, ...overrides };
        const notes = [];

        // Period range -> skin depths
        const periods = (profilesStats.periods || []).filter(v => v > 0);
        let skinMin = this.skinDepth(o.rhoBackground, periods[0]);
        let skinMax = this.skinDepth(o.rhoBackground, periods[periods.length - 1]);

        if (!(skinMin > 0) || !(skinMax > 0)) {
            skinMin = this.skinDepth(o.rhoBackground, 10);
            skinMax = this.skinDepth(o.rhoBackground, 10000);
            notes.push(t('Периоды в Profiles.dat не найдены, скин-слой взят для T = 10…10000 с'));
        }

        const skinBoundaryDistance = o.boundarySkin * skinMax;
        const skinTargetDepth = o.depthSkin * skinMax;
        const ctx = { boundaryDistance: skinBoundaryDistance, skinMin, skinMax };

        // Horizontal axes - each one gets its own cell size, because the station
        // spacing differs per axis (the reference file has 30 km on X, 60 km on Y)
        let ax = this.suggestAxis(profilesStats.xMin, profilesStats.xMax,
            profilesStats.xCoords, o, ctx, 'X (север)', notes);
        let ay = this.suggestAxis(profilesStats.yMin, profilesStats.yMax,
            profilesStats.yCoords, o, ctx, 'Y (восток)', notes);

        // Depth is also bounded relative to the survey so that a small profile
        // with several long-period samples does not turn into a huge box, and
        // by the physical investigation limit of MTZ: the Moho boundary lies on
        // average at ~50 km, below it there is mantle which MTZ cannot resolve.
        const horizontalRange = Math.max(
            profilesStats.xRange || 0,
            profilesStats.yRange || 0,
            Math.max(profilesStats.xMax - profilesStats.xMin, 0),
            Math.max(profilesStats.yMax - profilesStats.yMin, 0)
        );
        const depthLimit = Math.max(
            horizontalRange * o.maxDepthRatio,
            skinMin * 2,
            Math.min(ax.target, ay.target)
        );
        const surveyDepthLimit = Math.min(skinTargetDepth, depthLimit);
        const targetDepth = Math.min(surveyDepthLimit, o.maxModelDepth);
        if (o.maxModelDepth < surveyDepthLimit - 1) {
            notes.push(t(
                'Z: глубина ограничена до {0} км — предельная глубина исследования МТЗ (граница Мохо ~50 км, глубже мантия)',
                (targetDepth / 1000).toFixed(1)
            ));
        } else if (skinTargetDepth > targetDepth + 1) {
            notes.push(t(
                'Z: глубина ограничена до {0} км (по скин-слою было бы {1} км)',
                (targetDepth / 1000).toFixed(1), (skinTargetDepth / 1000).toFixed(1)
            ));
        }

        // Horizontal padding is also capped in proportion to the realistic model
        // depth: a 50 km deep model should not be flanked by hundreds of km of
        // padding just because the station network is large. Otherwise the
        // model box stretches far beyond the survey (e.g. 2.4x the network).
        const maxSideMargin = o.maxSideMarginDepthFactor * targetDepth;
        ax = this.capAxisSideMargin(ax, maxSideMargin, o, 'X (север)', notes);
        ay = this.capAxisSideMargin(ay, maxSideMargin, o, 'Y (восток)', notes);

        // Vertical axis: smooth thickness ramp (see generateZCells). The first
        // layer resolves the shortest-period skin depth; the rest grows by an
        // equal absolute increment, so there is no sharp refinement near the
        // surface and no huge jump at depth. nZ is sized with a gentle growth
        // factor so the ramp covers targetDepth with a moderate aspect ratio.
        const zFirstRaw = clamp(
            Math.round((skinMin * o.zFirstSkinFraction) / 10) * 10, 20, 2000
        );
        const maxZ = Math.min(o.maxCells, o.maxZCells ?? o.maxCells);
        let zFirstLayer = zFirstRaw;
        let nZ = o.minZCells;
        let nZNeeded = 0;
        for (let iter = 0; iter < 8; iter++) {
            nZNeeded = this.geometricCount(zFirstLayer, o.zLayerGrowth, targetDepth, 0);
            nZ = clamp(nZNeeded, o.minZCells, maxZ);
            // Do not let the first layer be thinner than zMinAverageFraction of
            // the average layer: the whole column stays reasonably even.
            const balancedFirst = Math.ceil(
                (targetDepth / nZ) * o.zMinAverageFraction / 10
            ) * 10;
            if (!(balancedFirst > zFirstLayer)) break;
            zFirstLayer = balancedFirst;
        }
        if (nZNeeded > maxZ) {
            notes.push(t('Z: нужно {0} слоёв, ограничено до {1}', nZNeeded, maxZ));
        }
        if (zFirstLayer > zFirstRaw + 0.5) {
            notes.push(t(
                'Z: первый слой увеличен с {0} до {1} м для равномерной раскладки слоёв',
                zFirstRaw, zFirstLayer
            ));
        }

        const suggestion = {
            nX: ax.nCells,
            nY: ay.nCells,
            nZ,
            cellSizeX: ax.target,
            cellSizeY: ay.target,
            zFirstLayer,
            growthFactor: o.growthFactor,
            rhoBackground: o.rhoBackground,
            boundarySkin: o.boundarySkin,
            depthSkin: o.depthSkin,
            padding: o.padding,
            spacingX: ax.spacing,
            spacingY: ay.spacing,
            skinMin,
            skinMax,
            boundaryDistance: Math.max(ax.sideMargin, ay.sideMargin),
            sideMarginX: ax.sideMargin,
            sideMarginY: ay.sideMargin,
            targetDepth,
            nCoreHalfX: ax.coreHalf,
            nPadHalfX: ax.padHalf,
            nCoreHalfY: ay.coreHalf,
            nPadHalfY: ay.padHalf,
            coreExtentX: ax.coreExtent,
            coreExtentY: ay.coreExtent,
            notes
        };

        console.log('[GRID AUTO]', `${suggestion.nX} x ${suggestion.nY} x ${suggestion.nZ}`,
            `| ячейка X ${(ax.target / 1000).toFixed(1)} км (шаг ${(ax.spacing / 1000).toFixed(1)} км)`,
            `| ячейка Y ${(ay.target / 1000).toFixed(1)} км (шаг ${(ay.spacing / 1000).toFixed(1)} км)`,
            `| δ(T_min) ${(skinMin / 1000).toFixed(1)} км, δ(T_max) ${(skinMax / 1000).toFixed(1)} км`,
            `| боковой отступ X=${(ax.sideMargin / 1000).toFixed(1)} км, Y=${(ay.sideMargin / 1000).toFixed(1)} км`,
            `| дно ${(targetDepth / 1000).toFixed(1)} км, первый Z слой ${zFirstLayer} м`);

        return suggestion;
    }

    // Generate X/Y cells with proper geometric progression (ModEM/MT3D style)
    // The list is built as one half (centre -> boundary) and then mirrored, so it is
    // exactly symmetric: uniform "core" cells cover the station area, geometric
    // padding grows towards the model boundary. Symmetry is what keeps the core zone
    // centred on the station area once the origin is placed at centre - extent / 2.
    // `minCellSize` is the target core cell size. The model extent is fixed by
    // `coreExtent` and `sideMargin`; extra cells refine the grid inside that
    // extent instead of making the model larger.
    generateXYCells(
        min,
        max,
        nCells,
        padding = 1.3,
        growthFactor = 1.2,
        minCellSize = 30000,
        sideMargin = null
    ) {
        if (!(nCells > 0)) return [];

        const stationRange = Math.max(max - min, minCellSize);

        // Fine (core) zone: station area plus a margin on each side
        const coreExtent = stationRange * Math.max(padding, 1.0);
        const resolvedSideMargin = Number.isFinite(sideMargin) && sideMargin >= 0
            ? sideMargin
            : Math.max(minCellSize, coreExtent * GRID_DEFAULTS.maxPaddingRatio);

        if (nCells === 1) {
            return [coreExtent + 2 * resolvedSideMargin];
        }

        // Cells per side; for an odd nCells one extra core cell sits exactly in the middle
        const nHalf = Math.floor(nCells / 2);
        const nCentre = nCells % 2;

        const neededCoreHalf = Math.max(1, Math.ceil(coreExtent / 2 / minCellSize));
        const neededPadHalf = resolvedSideMargin > 0
            ? Math.max(1, this.geometricCount(minCellSize, growthFactor, resolvedSideMargin, 1))
            : 0;

        let nCoreHalf;
        let nPaddingHalf;
        if (nHalf <= 1) {
            nCoreHalf = nHalf;
            nPaddingHalf = 0;
        } else if (neededCoreHalf + neededPadHalf <= nHalf) {
            // Keep exactly the padding needed for the requested side margin;
            // any extra cells are spent on a finer core resolution.
            nPaddingHalf = neededPadHalf;
            nCoreHalf = nHalf - nPaddingHalf;
        } else {
            // Not enough cells: reserve one padding cell per side and cover
            // the core with the remaining cells (with larger core cells).
            nCoreHalf = nHalf - 1;
            nPaddingHalf = 1;
        }

        const coreSize = coreExtent / (2 * nCoreHalf + nCentre);

        // One half of the grid, from the centre towards the boundary.
        const half = new Array(nCoreHalf).fill(coreSize);
        if (nPaddingHalf > 0) {
            const g = growthFactor > 1 ? growthFactor : 1;
            const weights = [];
            let weight = 1;
            let weightSum = 0;
            for (let i = 0; i < nPaddingHalf; i++) {
                weight *= g;
                weights.push(weight);
                weightSum += weight;
            }

            // Normalize the padding so its total is exactly sideMargin. This
            // prevents extra padding layers from exponentially inflating the box.
            const rawPaddingLength = coreSize * weightSum;
            const paddingScale = rawPaddingLength > 0
                ? resolvedSideMargin / rawPaddingLength
                : 0;
            for (const w of weights) half.push(coreSize * w * paddingScale);
        }

        // Mirror: boundary -> centre | [centre cell] | centre -> boundary
        const cells = [...half].reverse();
        if (nCentre) cells.push(coreSize);
        cells.push(...half);

        const total = cells.reduce((a, b) => a + b, 0);
        const actualSideMargin = half.slice(nCoreHalf).reduce((a, b) => a + b, 0);
        console.log(`[GRID GEN] stations: ${(stationRange / 1000).toFixed(1)} km, ` +
            `cells: ${cells.length}/${nCells}, ` +
            `core: ${2 * nCoreHalf + nCentre} x ${coreSize.toFixed(0)} m = ${(coreExtent / 1000).toFixed(1)} km, ` +
            `padding: ${nPaddingHalf} per side = ${(actualSideMargin / 1000).toFixed(1)} km, ` +
            `total: ${(total / 1000).toFixed(1)} km`);

        return cells;
    }

    // Generate Z cells as a smooth, even thickness ramp from the first layer
    // down to the model bottom.
    //
    // Earlier versions used two geometric runs (slow growth near the surface,
    // fast growth at depth) normalized to targetDepth. That concentrated the
    // resolution at the surface and inflated the bottom layers to many times
    // the average thickness (e.g. 20 m at the top and ~3 km at the bottom for
    // a 22.5 km model). Now the thickness increases by the same absolute
    // increment from layer to layer:
    //   h_i = h0 + (hMax - h0) * i / (nZ - 1),  hMax = 2 * (targetDepth / nZ) - h0
    // so the deepest layer is at most ~2x the average layer thickness. The
    // first layer is never thinner than zMinAverageFraction of the average.
    // The sum of all layers is exactly targetDepth regardless of nZ.
    // (maxPeriod / nSkinLayers are kept in the signature for compatibility.)
    generateZCells(
        nZ,
        firstLayer = 500,
        growthFactor = 1.15,
        maxPeriod = 10000,
        nSkinLayers = null,
        targetDepth = null
    ) {
        const count = Math.round(nZ);
        if (!(count > 0)) return [];
        const requestedFirst = firstLayer > 0 ? firstLayer : 500;

        // Without an explicit depth fall back to the legacy geometric extent so
        // direct callers keep the same total depth.
        const g = growthFactor > 1 ? growthFactor : 1;
        const depth = Number.isFinite(targetDepth) && targetDepth > 0
            ? targetDepth
            : this.geometricSum(requestedFirst, g, count, 0);
        if (!(depth > 0)) return [];
        if (count === 1) return [depth];

        const average = depth / count;
        const first = Math.min(
            average,
            Math.max(requestedFirst, average * GRID_DEFAULTS.zMinAverageFraction)
        );
        const step = (2 * (average - first)) / (count - 1);

        const cells = new Array(count);
        for (let i = 0; i < count; i++) {
            cells[i] = i === count - 1 ? 2 * average - first : first + step * i;
        }
        return cells;
    }

    // Форматирует число в ModEM-вид: +X.XXXXXE+XX (ведущий +, 5 знаков, экспонента из 2 цифр)
    _formatRhoForDat(rho) {
        const expStr = Number(rho).toExponential(5);
        const match = expStr.match(/^([+-]?\d\.\d{5})e([+-])(\d+)$/i);
        if (match) {
            const mantissa = match[1];
            const sign = match[2];
            const exp = match[3].padStart(2, '0'); // Ensure two digits: 2 -> 02
            const formatted = `${mantissa}E${sign}${exp}`;
            // Ensure leading + for positive numbers
            return (formatted.startsWith('-') ? formatted : '+' + formatted).toUpperCase();
        }
        // Fallback
        return '+1.00000E+02';
    }

    // Build Coarse.dat content.
    // rhoValues (опционально) — плоский массив сопротивлений в порядке записи файла:
    // idx = z*nY*nX + y*nX + x. Если не передан — все ячейки получают config.defaultRho.
    buildCoarseContent(config, xCells, yCells, zCells, rhoValues = null) {
        const timestamp = new Date().toISOString().split('T')[0];
        let content = `Coarse model written by User ${timestamp}\n`;
        content += `${config.nX} ${config.nY} ${config.nZ} 0   LINEAR\n`;

        // X cells - ALL values in ONE line
        content += xCells.map(v => v.toFixed(2)).join(' ') + '\n';

        // Y cells - ALL values in ONE line
        content += yCells.map(v => v.toFixed(2)).join(' ') + '\n';

        // Z cells - ALL values in ONE line
        content += zCells.map(v => v.toFixed(2)).join(' ') + '\n';

        // Resistivity values with CORRECT format: +X.XXXXXE+XX (two digits in exponent)
        // For each Z layer: nY rows of nX values, then empty line
        const defaultRho = config.defaultRho ?? 100;
        for (let z = 0; z < config.nZ; z++) {
            for (let y = 0; y < config.nY; y++) {
                const row = [];
                for (let x = 0; x < config.nX; x++) {
                    const idx = z * config.nY * config.nX + y * config.nX + x;
                    let rho = rhoValues ? rhoValues[idx] : defaultRho;
                    if (!(rho > 0) || !isFinite(rho)) rho = defaultRho;
                    row.push(this._formatRhoForDat(rho));
                }
                content += row.join(' ') + '\n';
            }
            // Empty line after each Z layer (except the last one)
            if (z < config.nZ - 1) {
                content += '\n';
            }
        }

        // CRITICAL: Add origin coordinates at the end
        // Origin = bottom-left corner of the grid
        // Calculate from profilesStats if available, otherwise use (0, 0, 0)
        const originX = config.originX || 0;
        const originY = config.originY || 0;
        const originZ = config.originZ || 0;
        content += `${originX.toFixed(2)} ${originY.toFixed(2)} ${originZ.toFixed(2)}\n`;

        return content;
    }

    // Generate complete Coarse.dat
    generateCoarse(profilesStats, config) {
        // Fail-fast валидация: координаты станций должны быть конечными числами.
        // Иначе origin/extent уедут в NaN и Coarse.dat сломает бэкенд.
        const coordsOK = [
            profilesStats?.xMin, profilesStats?.xMax,
            profilesStats?.yMin, profilesStats?.yMax,
        ].every(v => Number.isFinite(v));
        if (!coordsOK) {
            throw new Error(t(
                'Не удалось определить координаты станций (xMin/xMax/yMin/yMax не число). ' +
                'Проверьте Profiles.dat: ожидаются строки с ≥7 колонками "T code ... X Y Z".'
            ));
        }

        // The UI only stores nX/nY/nZ and zFirstLayer. Recompute the
        // recommendation here so generation uses the same target cell sizes,
        // side margins, skin-layer count and depth target that were suggested.
        const suggestion = this.suggestGridConfig(profilesStats);
        const cellSizeX = config.cellSizeX ?? suggestion.cellSizeX;
        const cellSizeY = config.cellSizeY ?? suggestion.cellSizeY;
        const sideMarginX = config.sideMarginX ?? suggestion.sideMarginX;
        const sideMarginY = config.sideMarginY ?? suggestion.sideMarginY;
        const padding = config.padding ?? suggestion.padding;
        const growthFactor = config.growthFactor ?? suggestion.growthFactor;
        const zFirstLayer = config.zFirstLayer ?? suggestion.zFirstLayer;
        const zGrowthFactor = config.zGrowthFactor ?? suggestion.growthFactor;
        const targetDepth = config.targetDepth ?? suggestion.targetDepth;

        config.cellSizeX = cellSizeX;
        config.cellSizeY = cellSizeY;
        config.sideMarginX = sideMarginX;
        config.sideMarginY = sideMarginY;
        config.zFirstLayer = zFirstLayer;
        config.targetDepth = targetDepth;

        const xCells = this.generateXYCells(
            profilesStats.xMin,
            profilesStats.xMax,
            config.nX,
            padding,
            growthFactor,
            cellSizeX,
            sideMarginX
        );

        const yCells = this.generateXYCells(
            profilesStats.yMin,
            profilesStats.yMax,
            config.nY,
            padding,
            growthFactor,
            cellSizeY,
            sideMarginY
        );

        const zCells = this.generateZCells(
            config.nZ,
            zFirstLayer,
            zGrowthFactor,
            10000,
            null,
            targetDepth
        );

        // Calculate origin (bottom-left corner of grid)
        // Grid extends beyond station area due to padding
        const xExtent = xCells.reduce((a, b) => a + b, 0);
        const yExtent = yCells.reduce((a, b) => a + b, 0);
        const zExtent = zCells.reduce((a, b) => a + b, 0);

        // Center of station area
        const centerX = (profilesStats.xMin + profilesStats.xMax) / 2;
        const centerY = (profilesStats.yMin + profilesStats.yMax) / 2;

        // Origin is at bottom-left corner (grid is centered around station area).
        // Because xCells/yCells are mirror-symmetric, this puts the fine core zone
        // exactly around the station area.
        config.centerX = centerX;
        config.centerY = centerY;
        config.originX = centerX - (xExtent / 2);
        config.originY = centerY - (yExtent / 2);
        config.originZ = 0.0;

        // Вторая линия защиты: ничего из критичных чисел не должно быть NaN,
        // иначе в Coarse.dat попадёт "NaN" и расчётный бэкенд его не прочитает
        const finiteOK = [config.originX, config.originY, xExtent, yExtent]
            .every(v => Number.isFinite(v)) &&
            [...xCells, ...yCells, ...zCells].every(v => Number.isFinite(v) && v > 0);
        if (!finiteOK) {
            throw new Error(t(
                'Генерация сетки дала некорректные значения (NaN/Infinity). ' +
                'Проверьте параметры: nX/nY/nZ, минимальный размер ячейки, фактор роста.'
            ));
        }

        console.log(`[COARSE GENERATOR] Grid origin: X=${config.originX.toFixed(2)}, Y=${config.originY.toFixed(2)}, Z=${config.originZ.toFixed(2)}`);
        console.log(`[COARSE GENERATOR] Station center: X=${centerX.toFixed(2)}, Y=${centerY.toFixed(2)}`);
        console.log(`[COARSE GENERATOR] Grid extent: X=${xExtent.toFixed(2)}, Y=${yExtent.toFixed(2)}, Z=${zExtent.toFixed(2)}`);
        console.log(`[COARSE GENERATOR] Z layers: ${zCells.length}, first ${zCells[0].toFixed(1)} m, ` +
            `last ${zCells[zCells.length - 1].toFixed(1)} m (avg ${(zExtent / zCells.length).toFixed(1)} m)`);

        // Плоский массив удельных сопротивлений всех ячеек (порядок: z -> y -> x,
        // idx = z*nY*nX + y*nX + x). Инициализируется фоновым значением;
        // пользователь может точечно менять его в редакторе (априорная информация).
        const rhoValues = new Array(config.nX * config.nY * config.nZ).fill(config.defaultRho ?? 100);

        const content = this.buildCoarseContent(config, xCells, yCells, zCells, rhoValues);

        // Actual core/padding split, read back from the generated cell lists
        const nCore = cells => {
            const smallest = Math.min(...cells);
            return cells.filter(v => Math.abs(v - smallest) < 1e-6).length;
        };
        const layout = {
            nCoreX: nCore(xCells),
            nPaddingX: config.nX - nCore(xCells),
            nCoreY: nCore(yCells),
            nPaddingY: config.nY - nCore(yCells)
        };

        this.generatedCoarse = {
            content,
            contentDirty: false,
            rhoValues,
            xCells,
            yCells,
            zCells,
            layout,
            config,
            stats: profilesStats
        };

        return this.generatedCoarse;
    }

    // === Редактирование сопротивлений ячеек (априорная информация) ===

    // Устанавливает сопротивление rho (Ом·м) для списка плоских индексов ячеек.
    // Контент Coarse.dat помечается грязным и пересобирается лениво (ensureContent).
    setCellsRho(indices, rho) {
        const g = this.generatedCoarse;
        if (!g) throw new Error('No coarse data generated yet');
        if (!isFinite(rho) || rho <= 0) {
            throw new Error(`Некорректное значение сопротивления: ${rho}`);
        }
        const arr = g.rhoValues;
        for (const idx of indices) {
            if (idx >= 0 && idx < arr.length) arr[idx] = rho;
        }
        g.contentDirty = true;
    }

    // Возвращает все ячейки к фоновому сопротивлению (config.defaultRho)
    resetRhoValues() {
        const g = this.generatedCoarse;
        if (!g) return;
        g.rhoValues.fill(g.config.defaultRho ?? 100);
        g.contentDirty = true;
    }

    // Количество ячеек, отличающихся от фонового сопротивления
    getModifiedCount() {
        const g = this.generatedCoarse;
        if (!g) return 0;
        const def = g.config.defaultRho ?? 100;
        let n = 0;
        for (const v of g.rhoValues) {
            if (v !== def) n++;
        }
        return n;
    }

    // Пересобирает content, если были правки, и возвращает актуальный контент
    ensureContent() {
        const g = this.generatedCoarse;
        if (!g) throw new Error('No coarse data generated yet');
        if (g.contentDirty) {
            g.content = this.buildCoarseContent(g.config, g.xCells, g.yCells, g.zCells, g.rhoValues);
            g.contentDirty = false;
            console.log(`[COARSE GENERATOR] Content rebuilt after edits (${this.getModifiedCount()} modified cells)`);
        }
        return g.content;
    }

    // Initialize 3D visualization (async: lazy-loads Three.js)
    async init3DVisualization(containerElement, gridData, profilesStats = null) {
        const { THREE, OrbitControls } = await this._ensureThree();

        const width = containerElement.clientWidth;
        const height = containerElement.clientHeight;

        // Scene
        this.scene = new this._THREE.Scene();
        this.scene.background = new this._THREE.Color(0x0a0a0f);

        // Camera - adjusted for better view
        const { xCells, yCells, zCells } = gridData;
        const xExtent = xCells.reduce((a, b) => a + b, 0);
        const yExtent = yCells.reduce((a, b) => a + b, 0);
        const zExtent = zCells.reduce((a, b) => a + b, 0);
        // Визуальное растяжение Z: данные сетки (Coarse.dat, zCells) не меняются.
        this._zVisualScale = computeVisualZScale(xExtent, yExtent, zExtent);
        const visualZExtent = zExtent * this._zVisualScale;
        const maxExtent = Math.max(xExtent, yExtent, visualZExtent);
        console.log(`[COARSE GENERATOR] Visual Z stretch: x${this._zVisualScale.toFixed(2)} ` +
            `(real ${(zExtent / 1000).toFixed(2)} km -> scene ${(visualZExtent / 1000).toFixed(2)} km)`);

        this.camera = new this._THREE.PerspectiveCamera(50, width / height, maxExtent * 0.01, maxExtent * 10);

        // IMPORTANT: Set camera up vector to make Z axis point up (Cartesian coordinates)
        // before lookAt(), so the initial orientation is already computed with Z up
        this.camera.up.set(0, 0, 1);

        const cameraDistance = maxExtent * 1.5;
        // Position camera to see the grid from an angle
        this.camera.position.set(cameraDistance * 0.8, cameraDistance * 0.8, cameraDistance * 1.0);
        this.camera.lookAt(0, 0, -visualZExtent * 0.3);

        // Renderer with better settings
        this.renderer = new this._THREE.WebGLRenderer({
            antialias: true,
            alpha: true
        });
        this.renderer.setSize(width, height);
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
        containerElement.innerHTML = '';
        containerElement.appendChild(this.renderer.domElement);

        // Controls
        this.controls = new this._OrbitControls(this.camera, this.renderer.domElement);
        this.controls.enableDamping = true;
        this.controls.dampingFactor = 0.08;
        this.controls.maxDistance = maxExtent * 5;
        this.controls.minDistance = maxExtent * 0.1;
        this.controls.target.set(0, 0, -visualZExtent * 0.3);

        // Lights - improved for better visibility
        const ambientLight = new this._THREE.AmbientLight(0xffffff, 0.6);
        this.scene.add(ambientLight);

        const directionalLight1 = new this._THREE.DirectionalLight(0xffffff, 0.8);
        directionalLight1.position.set(1, 1, 0.5);
        this.scene.add(directionalLight1);

        const directionalLight2 = new this._THREE.DirectionalLight(0x4a90e2, 0.5);
        directionalLight2.position.set(-1, -0.5, -0.5);
        this.scene.add(directionalLight2);

        const directionalLight3 = new this._THREE.DirectionalLight(0xff6b6b, 0.3);
        directionalLight3.position.set(0, -1, 0.5);
        this.scene.add(directionalLight3);

        // Add grid
        this.addGridToScene(gridData);

        // Add observation stations if provided
        if (profilesStats) {
            this.addObservationStations(profilesStats, gridData);
        }

        // Add coordinate axes with labels
        this.addCoordinateAxes(maxExtent, xExtent, yExtent, zExtent);

        // NO grid helper - stations use absolute coordinates

        // Animation loop
        const animate = () => {
            requestAnimationFrame(animate);
            this.controls.update();
            this.renderer.render(this.scene, this.camera);
        };
        animate();

        // Handle resize
        const handleResize = () => {
            const newWidth = containerElement.clientWidth;
            const newHeight = containerElement.clientHeight;
            this.camera.aspect = newWidth / newHeight;
            this.camera.updateProjectionMatrix();
            this.renderer.setSize(newWidth, newHeight);
        };
        window.addEventListener('resize', handleResize);

        // Store resize handler for cleanup
        this.resizeHandler = handleResize;
    }

    // Add observation stations as cones on the surface
    addObservationStations(profilesStats, gridData) {
        if (!this.profilesData) return;

        const { xCells, yCells, zCells } = gridData;
        const xExtent = xCells.reduce((a, b) => a + b, 0);
        const yExtent = yCells.reduce((a, b) => a + b, 0);
        const zExtent = zCells.reduce((a, b) => a + b, 0);
        const maxExtent = Math.max(xExtent, yExtent, zExtent);

        // Parse stations from profiles data - get unique station coordinates
        const lines = this.profilesData.split('\n');
        const stationsMap = new Map();

        for (const line of lines) {
            if (line.trim().startsWith('#') || line.trim().startsWith('>') || !line.trim()) continue;

            const parts = line.trim().split(/\s+/);
            if (parts.length >= 7) {
                const code = parts[1];
                const x = parseFloat(parts[4]);
                const y = parseFloat(parts[5]);
                const z = parseFloat(parts[6]);

                if (!isNaN(x) && !isNaN(y)) {
                    stationsMap.set(code, { x, y, z });
                }
            }
        }

        // Group for all stations
        const stationsGroup = new this._THREE.Group();

        // The grid is drawn centred on the station area (see addGridToScene), so the
        // stations are drawn relative to that same centre, using the same axis mapping:
        // scene X = East (model Y), scene Y = North (model X).
        const centerX = (profilesStats.xMin + profilesStats.xMax) / 2; // North
        const centerY = (profilesStats.yMin + profilesStats.yMax) / 2; // East

        console.log(`[COARSE GENERATOR] Station centre (model coords): X(N)=${centerX.toFixed(2)}, Y(E)=${centerY.toFixed(2)}`);

        // Cone size proportional to grid extent for better visibility
        // Use a fraction of the max extent so cones are visible at any scale
        const coneHeight = Math.max(500, maxExtent * 0.015);   // At least 500m, or 1.5% of grid extent
        const coneRadius = Math.max(250, maxExtent * 0.0075);  // At least 250m, or 0.75% of grid extent
        const coneGeometry = new this._THREE.ConeGeometry(coneRadius, coneHeight, 8);

        // Material for station cones - bright orange/yellow with glow effect
        const coneMaterial = new this._THREE.MeshPhongMaterial({
            color: 0xFFAA00,
            emissive: 0xFF6600,
            emissiveIntensity: 0.5,
            shininess: 50,
            transparent: false
        });
        // Render cones after the surface plane
        coneMaterial.renderOrder = 1;

        stationsMap.forEach(({ x, y, z }, code) => {
            // model X = North -> scene Y, model Y = East -> scene X
            const sceneX = y - centerY;
            const sceneY = x - centerX;

            console.log(`[COARSE GENERATOR] Station ${code}: X(N)=${x.toFixed(2)}, Y(E)=${y.toFixed(2)}, Z=${z.toFixed(2)} -> Scene: X=${sceneX.toFixed(2)}, Y=${sceneY.toFixed(2)}`);

            // Create cone for this station
            const cone = new this._THREE.Mesh(coneGeometry, coneMaterial);

            // Position cone at station location on the surface (Z = 0)
            // Cone base sits on the surface (Z=0), tip points UP (+Z direction) for visibility
            cone.position.set(sceneX, sceneY, coneHeight / 2);

            // Cone in Three.js points along +Y by default; rotate -90 deg around X
            // so the apex points UP along +Z (visible above surface)
            cone.rotation.x = -Math.PI / 2;

            // Add station label
            const labelCanvas = document.createElement('canvas');
            const labelContext = labelCanvas.getContext('2d');
            labelCanvas.width = 256;
            labelCanvas.height = 64;
            labelContext.fillStyle = '#FFAA00';
            labelContext.font = 'bold 32px Arial';
            labelContext.textAlign = 'center';
            labelContext.textBaseline = 'middle';
            labelContext.fillText(code, 128, 32);

            const labelTexture = new this._THREE.CanvasTexture(labelCanvas);
            const labelMaterial = new this._THREE.SpriteMaterial({
                map: labelTexture,
                transparent: true,
                depthTest: false,
                depthWrite: false
            });
            // Render labels on top
            labelMaterial.renderOrder = 2;
            const labelSprite = new this._THREE.Sprite(labelMaterial);
            labelSprite.position.set(sceneX, sceneY, coneHeight + 100);
            labelSprite.scale.set(coneRadius * 4, coneRadius, 1);

            stationsGroup.add(cone);
            stationsGroup.add(labelSprite);
        });

        this.scene.add(stationsGroup);

        console.log(`[COARSE GENERATOR] Added ${stationsMap.size} observation stations with labels (East -> scene X, North -> scene Y)`);
        console.log(`[COARSE GENERATOR] Cone size: height=${coneHeight.toFixed(0)}m, radius=${coneRadius.toFixed(0)}m (grid extent: ${maxExtent.toFixed(0)}m)`);
    }

    // Add coordinate axes with labels
    // Scene X = model Y (East, green), scene Y = model X (North, red), scene -Z = depth.
    // Реализация вынесена в ./coordinateAxes.js (общая с ResultViewer).
    addCoordinateAxes(maxExtent, xExtent, yExtent, zExtent) {
        const axesGroup = createCoordinateAxes(this._THREE, {
            xExtent: yExtent,   // scene X = East = model Y extent
            yExtent: xExtent,   // scene Y = North = model X extent
            zExtent,
            zVisualScale: this._zVisualScale,
            axisLength: maxExtent * 0.7,
        });
        this.scene.add(axesGroup);
    }

    // Add grid mesh to scene
    addGridToScene(gridData) {
        const { xCells, yCells, zCells } = gridData;
        const zScale = this._zVisualScale || 1;

        // Scene axes follow the geographic convention used for MT models:
        //   model X = North -> scene Y,  model Y = East -> scene X,  depth -> -scene Z.
        // Feeding the cell arrays in this order is what keeps the picture oriented
        // like the model file. Mapping model X onto scene X instead gives a
        // left-handed (mirrored) frame, which reads as a 90 deg rotation of the grid.
        const xPositions = this.calculatePositions(yCells); // scene X = East  (model Y)
        const yPositions = this.calculatePositions(xCells); // scene Y = North (model X)
        const zPositions = this.calculatePositions(zCells);

        // Center the grid
        const xOffset = -(xPositions[xPositions.length - 1] / 2);
        const yOffset = -(yPositions[yPositions.length - 1] / 2);

        // Create wireframe geometry
        const geometry = new this._THREE.BufferGeometry();
        const vertices = [];
        const colors = [];

        // Helper to add colored line - CARTESIAN COORDS: (x, y, z) where Z is vertical
        const addLine = (p1, p2, color) => {
            vertices.push(...p1, ...p2);
            colors.push(...color, ...color);
        };

        // Color palette - brighter colors for better visibility
        const colorSurface = new this._THREE.Color(0x00ff88);      // Bright green for surface
        const colorPrimary = new this._THREE.Color(0x1A9FFF);      // Bright blue
        const colorSecondary = new this._THREE.Color(0x667eea);    // Medium blue
        const colorTertiary = new this._THREE.Color(0x444466);     // Dim blue
        const colorDepth = new this._THREE.Color(0xff4444);        // Red for deep layers

        // Calculate center region (where stations are) - indices follow the scene axes
        const centerXStart = Math.floor(yCells.length * 0.3);
        const centerXEnd = Math.floor(yCells.length * 0.7);
        const centerYStart = Math.floor(xCells.length * 0.3);
        const centerYEnd = Math.floor(xCells.length * 0.7);

        // Draw horizontal slices (XY planes at different depths)
        const layersToShow = [0, 1, 2, 5, 10, 15, 20, 30, 40, Math.floor(zCells.length * 0.8), zCells.length];

        for (const k of layersToShow) {
            if (k >= zPositions.length) continue;

            const z = -zPositions[k] * zScale;  // сцена: визуально растянутая глубина
            const depthRatio = k / zCells.length;
            const color = k === 0 ? colorSurface :
                         k <= 2 ? colorPrimary :
                         k <= 5 ? colorSecondary :
                         depthRatio > 0.7 ? colorDepth : colorTertiary;

            // X-direction lines (horizontal)
            for (let j = 0; j < yPositions.length; j++) {
                const y = yPositions[j] + yOffset;
                const lineColor = (j >= centerYStart && j <= centerYEnd) ? color :
                                 new this._THREE.Color(color.r * 0.4, color.g * 0.4, color.b * 0.4);

                addLine(
                    [xPositions[0] + xOffset, y, z],
                    [xPositions[xPositions.length - 1] + xOffset, y, z],
                    [lineColor.r, lineColor.g, lineColor.b]
                );
            }

            // Y-direction lines (horizontal)
            for (let i = 0; i < xPositions.length; i++) {
                const x = xPositions[i] + xOffset;
                const lineColor = (i >= centerXStart && i <= centerXEnd) ? color :
                                 new this._THREE.Color(color.r * 0.4, color.g * 0.4, color.b * 0.4);

                addLine(
                    [x, yPositions[0] + yOffset, z],
                    [x, yPositions[yPositions.length - 1] + yOffset, z],
                    [lineColor.r, lineColor.g, lineColor.b]
                );
            }
        }

        // Z-direction lines (vertical) - from surface down
        const step = Math.max(1, Math.floor(Math.min(xCells.length, yCells.length) / 20));

        for (let i = 0; i < xPositions.length; i += step) {
            for (let j = 0; j < yPositions.length; j += step) {
                const x = xPositions[i] + xOffset;
                const y = yPositions[j] + yOffset;

                const inCenter = (i >= centerXStart && i <= centerXEnd &&
                                 j >= centerYStart && j <= centerYEnd);

                const color = inCenter ? colorPrimary : colorTertiary;
                const opacity = inCenter ? 1.0 : 0.3;

                // Vertical line from surface (z=0) to bottom (z=-depth)
                addLine(
                    [x, y, 0],
                    [x, y, -zPositions[zPositions.length - 1] * zScale],
                    [color.r * opacity, color.g * opacity, color.b * opacity]
                );
            }
        }

        // Add vertical grid planes (XZ and YZ planes)
        // XZ planes (constant Y) - show front and back faces
        const ySlices = [0, Math.floor(yPositions.length / 4), Math.floor(yPositions.length / 2),
                        Math.floor(yPositions.length * 3 / 4), yPositions.length - 1];

        for (const j of ySlices) {
            const y = yPositions[j] + yOffset;
            const isEdge = (j === 0 || j === yPositions.length - 1);
            const planeColor = isEdge ? colorPrimary : colorTertiary;
            const planeOpacity = isEdge ? 0.6 : 0.2;

            // Vertical lines in X direction
            const xStepPlane = Math.max(1, Math.floor(xPositions.length / 15));
            for (let i = 0; i < xPositions.length; i += xStepPlane) {
                const x = xPositions[i] + xOffset;
                addLine(
                    [x, y, 0],
                    [x, y, -zPositions[zPositions.length - 1] * zScale],
                    [planeColor.r * planeOpacity, planeColor.g * planeOpacity, planeColor.b * planeOpacity]
                );
            }

            // Horizontal lines in Z direction
            const zStepPlane = Math.max(1, Math.floor(zPositions.length / 12));
            for (let k = 0; k < zPositions.length; k += zStepPlane) {
                const z = -zPositions[k] * zScale;
                addLine(
                    [xPositions[0] + xOffset, y, z],
                    [xPositions[xPositions.length - 1] + xOffset, y, z],
                    [planeColor.r * planeOpacity, planeColor.g * planeOpacity, planeColor.b * planeOpacity]
                );
            }
        }

        // YZ planes (constant X) - show left and right faces
        const xSlices = [0, Math.floor(xPositions.length / 4), Math.floor(xPositions.length / 2),
                        Math.floor(xPositions.length * 3 / 4), xPositions.length - 1];

        for (const i of xSlices) {
            const x = xPositions[i] + xOffset;
            const isEdge = (i === 0 || i === xPositions.length - 1);
            const planeColor = isEdge ? colorPrimary : colorTertiary;
            const planeOpacity = isEdge ? 0.6 : 0.2;

            // Vertical lines in Y direction
            const yStepPlane = Math.max(1, Math.floor(yPositions.length / 15));
            for (let j = 0; j < yPositions.length; j += yStepPlane) {
                const y = yPositions[j] + yOffset;
                addLine(
                    [x, y, 0],
                    [x, y, -zPositions[zPositions.length - 1] * zScale],
                    [planeColor.r * planeOpacity, planeColor.g * planeOpacity, planeColor.b * planeOpacity]
                );
            }

            // Horizontal lines in Z direction
            const zStepPlane = Math.max(1, Math.floor(zPositions.length / 12));
            for (let k = 0; k < zPositions.length; k += zStepPlane) {
                const z = -zPositions[k] * zScale;
                addLine(
                    [x, yPositions[0] + yOffset, z],
                    [x, yPositions[yPositions.length - 1] + yOffset, z],
                    [planeColor.r * planeOpacity, planeColor.g * planeOpacity, planeColor.b * planeOpacity]
                );
            }
        }

        // Add boundary box
        const maxX = xPositions[xPositions.length - 1] + xOffset;
        const minX = xPositions[0] + xOffset;
        const maxY = yPositions[yPositions.length - 1] + yOffset;
        const minY = yPositions[0] + yOffset;
        const maxZ = 0;
        const minZ = -zPositions[zPositions.length - 1] * zScale;

        const boxColor = colorPrimary;
        const box = [
            [[minX, minY, maxZ], [maxX, minY, maxZ]],
            [[maxX, minY, maxZ], [maxX, maxY, maxZ]],
            [[maxX, maxY, maxZ], [minX, maxY, maxZ]],
            [[minX, maxY, maxZ], [minX, minY, maxZ]],
            [[minX, minY, minZ], [maxX, minY, minZ]],
            [[maxX, minY, minZ], [maxX, maxY, minZ]],
            [[maxX, maxY, minZ], [minX, maxY, minZ]],
            [[minX, maxY, minZ], [minX, minY, minZ]],
            [[minX, minY, maxZ], [minX, minY, minZ]],
            [[maxX, minY, maxZ], [maxX, minY, minZ]],
            [[maxX, maxY, maxZ], [maxX, maxY, minZ]],
            [[minX, maxY, maxZ], [minX, maxY, minZ]]
        ];

        box.forEach(([p1, p2]) => {
            addLine(p1, p2, [boxColor.r, boxColor.g, boxColor.b]);
        });

        geometry.setAttribute('position', new this._THREE.Float32BufferAttribute(vertices, 3));
        geometry.setAttribute('color', new this._THREE.Float32BufferAttribute(colors, 3));

        const material = new this._THREE.LineBasicMaterial({
            vertexColors: true,
            linewidth: 2,
            transparent: true,
            opacity: 0.6  // Make lines more transparent (0.0 = fully transparent, 1.0 = opaque)
        });

        this.gridMesh = new this._THREE.LineSegments(geometry, material);
        // Render grid before cones and labels
        this.gridMesh.renderOrder = 0;
        this.scene.add(this.gridMesh);

        // Add semi-transparent surface plane at Z=0 (Cartesian coords)
        const planeGeometry = new this._THREE.PlaneGeometry(
            xPositions[xPositions.length - 1],
            yPositions[yPositions.length - 1]
        );
        const planeMaterial = new this._THREE.MeshPhongMaterial({
            color: 0x1a3a4a,
            transparent: true,
            opacity: 0.15,
            side: this._THREE.DoubleSide,
            shininess: 30
        });
        const plane = new this._THREE.Mesh(planeGeometry, planeMaterial);
        // No rotation needed - plane is already in XY plane with camera.up = (0,0,1)
        plane.position.z = 0;
        // Render plane first (behind other objects)
        plane.renderOrder = 0;
        this.scene.add(plane);
    }

    // Calculate cumulative positions (реализация в ./gridUtils.js)
    calculatePositions(cells) {
        return sharedCalculatePositions(cells);
    }

    // Download generated file
    downloadCoarse(filename = 'Coarse.dat') {
        if (!this.generatedCoarse) {
            throw new Error('No coarse data generated yet');
        }

        try {
            // Пересобираем контент, если ячейки редактировались
            const content = this.ensureContent();
            const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = filename;
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            console.log(`[COARSE GENERATOR] File ${filename} downloaded successfully`);
        } catch (error) {
            console.error('[COARSE GENERATOR] Download failed:', error);
            throw new Error(`Download failed: ${error.message}`);
        }
    }

    // Get generated coarse as File object
    getCoarseAsFile(filename = 'Coarse.dat') {
        if (!this.generatedCoarse) {
            throw new Error('No coarse data generated yet');
        }

        // Пересобираем контент, если ячейки редактировались
        return new File([this.ensureContent()], filename, { type: 'text/plain' });
    }

    // Clean up
    dispose() {
        if (this.renderer) {
            this.renderer.dispose();
        }
        if (this.controls) {
            this.controls.dispose();
        }
        if (this.gridMesh) {
            this.gridMesh.geometry.dispose();
            this.gridMesh.material.dispose();
        }
        if (this.resizeHandler) {
            window.removeEventListener('resize', this.resizeHandler);
        }
    }
}

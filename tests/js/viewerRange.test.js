import test from 'node:test';
import assert from 'node:assert/strict';

import { isLogRhoInRange } from '../../front/js/utils/colorScaleLegend.js';
import { ResultViewer } from '../../front/js/utils/resultViewer.js';
import { computeVisualZScale } from '../../front/js/utils/gridUtils.js';

function createViewerHarness(modelData) {
    const viewer = new ResultViewer();
    viewer.modelData = modelData;
    viewer._prepareCellCache(modelData);
    viewer._updateColorScaleLegend = () => {};

    viewer._tmpMatrix = {
        scale: null,
        position: null,
        makeScale(x, y, z) {
            this.scale = [x, y, z];
            return this;
        },
        setPosition(x, y, z) {
            this.position = [x, y, z];
            return this;
        },
    };
    viewer._tmpColor = {
        setRGB(r, g, b) {
            this.rgb = [r, g, b];
        },
    };

    const matrices = new Map();
    const colors = new Map();
    viewer.modelMesh = {
        instanceMatrix: {},
        instanceColor: {},
        setMatrixAt(index, matrix) {
            matrices.set(index, matrix.scale.slice());
        },
        setColorAt(index, color) {
            colors.set(index, color.rgb.slice());
        },
    };

    return { viewer, matrices, colors };
}

test('isLogRhoInRange не отбрасывает граничные сопротивления', () => {
    const minRho = 0.5;
    const maxRho = 2;
    const logMin = Math.log10(minRho);
    const logMax = Math.log10(maxRho);

    assert.equal(isLogRhoInRange(Math.log10(0.5), logMin, logMax), true);
    assert.equal(isLogRhoInRange(Math.log10(2), logMin, logMax), true);
    assert.equal(isLogRhoInRange(Math.log10(0.49), logMin, logMax), false);
    assert.equal(isLogRhoInRange(Math.log10(2.01), logMin, logMax), false);
    assert.equal(isLogRhoInRange(logMin - 5e-10, logMin, logMax), true);
    assert.equal(isLogRhoInRange(logMin - 1e-8, logMin, logMax), false);
});

test('ResultViewer хранит log10(rho) в Float64 и показывает равный диапазон', () => {
    const modelData = {
        nX: 1,
        nY: 1,
        nZ: 3,
        xCells: [10],
        yCells: [20],
        zCells: [30, 40, 50],
        rhoValues: [0.5, 2, 100],
    };
    const { viewer, matrices, colors } = createViewerHarness(modelData);

    assert.ok(viewer._logRho instanceof Float64Array);
    assert.deepEqual(
        Array.from(viewer._logRho),
        modelData.rhoValues.map((rho) => Math.log10(rho)),
    );

    viewer.setRange(0.5, 100);
    assert.deepEqual(matrices.get(0), [20, 10, 30]);
    assert.deepEqual(matrices.get(1), [20, 10, 40]);
    assert.deepEqual(matrices.get(2), [20, 10, 50]);

    viewer.setRange(0.5, 0.5);
    assert.deepEqual(matrices.get(0), [20, 10, 30]);
    assert.deepEqual(matrices.get(1), [0, 0, 0]);
    assert.deepEqual(matrices.get(2), [0, 0, 0]);
    assert.ok(colors.get(0).every(Number.isFinite));
    assert.equal(viewer._isCellPickable(0), true);
    assert.equal(viewer._isCellPickable(1), false);

    viewer.setRange(2, 2);
    assert.deepEqual(matrices.get(0), [0, 0, 0]);
    assert.deepEqual(matrices.get(1), [20, 10, 40]);
    assert.deepEqual(matrices.get(2), [0, 0, 0]);

    viewer.setRange(100, 100);
    assert.deepEqual(matrices.get(0), [0, 0, 0]);
    assert.deepEqual(matrices.get(1), [0, 0, 0]);
    assert.deepEqual(matrices.get(2), [20, 10, 50]);
});

test('computeVisualZScale растягивает только плоскую ось Z и ограничивает множитель', () => {
    assert.equal(computeVisualZScale(400000, 200000, 50000), 6);
    assert.equal(computeVisualZScale(100, 100, 100), 1);
    assert.equal(computeVisualZScale(100, 100, 200), 1, 'Z в сцене нельзя сжимать');
    assert.equal(computeVisualZScale(1e9, 1e9, 1000), 40);
    assert.equal(computeVisualZScale(0, 100, 100), 1);
});

test('ResultViewer растягивает Z только в сцене, реальные глубины остаются в метрах', () => {
    const modelData = {
        nX: 1,
        nY: 1,
        nZ: 1,
        xCells: [200000],
        yCells: [400000],
        zCells: [50000],
        rhoValues: [100],
    };
    const { viewer, matrices } = createViewerHarness(modelData);

    // Среднее горизонтальных размеров / глубина = (400 + 200) / 2 / 50 = 6.
    assert.equal(viewer._zVisualScale, 6);
    assert.deepEqual(Array.from(viewer._zCum), [0, 50000]);
    assert.deepEqual(viewer._boundsZ, [-300000, 0]);
    assert.deepEqual(Array.from(modelData.zCells), [50000]);

    viewer.setRange(100, 100);
    // Матрица ячейки в сцене: X=400 км, Y=200 км, визуальный Z=300 км.
    assert.deepEqual(matrices.get(0), [400000, 200000, 300000]);
    assert.deepEqual(viewer.getCellInfo(0).depthBottom, 50000);
    assert.deepEqual(viewer.getLayerDepthRange(0), { top: 0, bottom: 50000 });
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildRhoHistogram,
    normalizeTransferFunction,
    evaluateTransferAlpha,
} from '../../front/js/utils/rhoTransferFunction.js';
import { ResultViewer } from '../../front/js/utils/resultViewer.js';

test('buildRhoHistogram сохраняет конкретные сопротивления как отдельные столбики', () => {
    const bins = buildRhoHistogram([10, 100, 10, 1000, 100, 100], 64);
    assert.deepEqual(
        bins.map((b) => [Math.round(b.rho), b.count]),
        [[10, 2], [100, 3], [1000, 1]],
    );
});

test('buildRhoHistogram игнорирует невалидные значения и группирует большие наборы в лог-бины', () => {
    const values = [];
    for (let i = 0; i < 200; i++) values.push(Math.pow(10, i / 60));
    values.push(0, -1, NaN, Infinity);

    const bins = buildRhoHistogram(values, 32);
    assert.ok(bins.length <= 32);
    assert.equal(bins.reduce((sum, b) => sum + b.count, 0), 200);
    for (let i = 1; i < bins.length; i++) {
        assert.ok(bins[i].rho > bins[i - 1].rho);
    }
});

test('normalizeTransferFunction сортирует точки и ограничивает alpha диапазоном [0, 1]', () => {
    const points = normalizeTransferFunction([
        { rho: 100, alpha: 2 },
        { rho: 1, alpha: -1 },
        { rho: 10, alpha: 0.4 },
        { rho: 10, alpha: 0.7 },
        { rho: 0, alpha: 1 },
    ]);
    assert.deepEqual(points, [
        { rho: 1, alpha: 0 },
        { rho: 10, alpha: 0.7 },
        { rho: 100, alpha: 1 },
    ]);
});

test('evaluateTransferAlpha интерполирует ломаную по log10(rho) и доопределяет края', () => {
    const points = [
        { rho: 1, alpha: 0 },
        { rho: 100, alpha: 1 },
    ];
    assert.equal(evaluateTransferAlpha(Math.log10(0.1), points), 0);
    assert.equal(evaluateTransferAlpha(Math.log10(1), points), 0);
    assert.equal(evaluateTransferAlpha(Math.log10(10), points), 0.5);
    assert.equal(evaluateTransferAlpha(Math.log10(100), points), 1);
    assert.equal(evaluateTransferAlpha(Math.log10(10000), points), 1);
    assert.equal(evaluateTransferAlpha(Math.log10(10), []), 1);
    assert.equal(evaluateTransferAlpha(NaN, points), 0);
});

test('ResultViewer применяет transfer function: alpha=0 скрывает ячейки, промежуточная alpha видна', () => {
    const modelData = {
        nX: 1,
        nY: 1,
        nZ: 3,
        xCells: [10],
        yCells: [20],
        zCells: [30, 40, 50],
        rhoValues: [1, 10, 100],
    };
    const viewer = new ResultViewer();
    viewer.modelData = modelData;
    viewer._prepareCellCache(modelData);
    viewer._updateColorScaleLegend = () => {};
    viewer._tmpMatrix = {
        scale: null,
        makeScale(x, y, z) { this.scale = [x, y, z]; return this; },
        setPosition() { return this; },
    };
    viewer._tmpColor = { setRGB() {} };
    const matrices = new Map();
    viewer.modelMesh = {
        instanceMatrix: {},
        instanceColor: {},
        setMatrixAt(index, matrix) { matrices.set(index, matrix.scale.slice()); },
        setColorAt() {},
    };

    viewer.setTransferFunction([
        { rho: 1, alpha: 0 },
        { rho: 100, alpha: 1 },
    ]);

    assert.deepEqual(matrices.get(0), [0, 0, 0]);
    assert.deepEqual(matrices.get(1), [20, 10, 40]);
    assert.deepEqual(matrices.get(2), [20, 10, 50]);
    assert.equal(viewer._isCellPickable(0), false);
    assert.equal(viewer._isCellPickable(1), true);
    assert.equal(viewer._alphaForLogRho(Math.log10(10)), 0.5);
});


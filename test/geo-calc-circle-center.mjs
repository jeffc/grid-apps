// Run with: node --experimental-vm-modules test/geo-calc-circle-center.mjs
// Verify calcCircleCenter guards against collinear points and long closing edges (cam-73).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.THREE = { Vector3: class { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } } };

async function loadWithMocks(relPath, mocks) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [k, v] of Object.entries(values)) this.setExport(k, v);
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

const makePt = (x = 0, y = 0, z = 0) => ({
    x, y, z,
    distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); },
});
const baseMod = await loadWithMocks('../src/geo/base.js', {
    './point.js': { newPoint: makePt },
    '../ext/earcut.js': { default: () => [] },
});
const pointMod = { newPoint: makePt };
const arcsMod = await loadWithMocks('../src/geo/poly/arcs.js', {
    '../base.js': baseMod,
    '../point.js': pointMod,
});

function makePoly(coords) {
    const points = coords.map(([x, y, z = 0]) => pointMod.newPoint(x, y, z));
    return {
        points,
        perimeter() {
            let sum = 0;
            for (let i = 0; i < this.points.length; i++) {
                sum += this.points[i].distTo2D(this.points[(i + 1) % this.points.length]);
            }
            return sum;
        },
    };
}

// Fewer than 3 points returns undefined immediately
assert.equal(arcsMod.calcCircleCenter(makePoly([[0, 0], [1, 0]])), undefined);

// Zero-perimeter polygon (all coincident points) returns undefined immediately
const zeroPerim = makePoly([[2, 3], [2, 3], [2, 3], [2, 3], [2, 3], [2, 3], [2, 3]]);
assert.equal(arcsMod.calcCircleCenter(zeroPerim), undefined);

// Collinear 7-point polygon returns undefined instead of throwing
const collinear = makePoly([[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0]]);
assert.equal(arcsMod.calcCircleCenter(collinear), undefined);

// Long closing edge 7-point polygon returns undefined instead of throwing
const longClose = makePoly([[0, 0], [1, 0], [2, 1], [3, 1], [4, 1], [5, 1], [100, 1]]);
assert.equal(arcsMod.calcCircleCenter(longClose), undefined);

// Normal circle centered at (5, -3) with radius 4 still returns exact center
const circlePts = Array.from({ length: 24 }, (_, i) => {
    const a = (i / 24) * Math.PI * 2;
    return [5 + 4 * Math.cos(a), -3 + 4 * Math.sin(a), 7];
});
const center = arcsMod.calcCircleCenter(makePoly(circlePts));
assert.ok(center, 'circle center must be found');
assert.ok(Math.abs(center.x - 5) < 1e-6, `expected x=5, got ${center.x}`);
assert.ok(Math.abs(center.y + 3) < 1e-6, `expected y=-3, got ${center.y}`);
assert.equal(center.z, 7);

// Execute slice.js holes() to verify circularity ordering and undefined-center guard
let nonCircularCenterCalls = 0;
let zeroPerimCenterCalls = 0;
function makeHolePoly(coords, circularityValue, areaValue, onCenterCall) {
    const poly = makePoly(coords);
    poly.circularity = () => circularityValue;
    poly.area = () => areaValue;
    poly.calcCircleCenter = () => {
        if (onCenterCall) onCenterCall();
        const fitted = arcsMod.calcCircleCenter(poly);
        if (fitted) {
            fitted.isInPolygon = () => false;
        }
        return fitted;
    };
    return poly;
}

const radius = 3;
const circleArea = Math.PI * radius * radius;
const makeCircleAtZ = z => Array.from({ length: 24 }, (_, i) => {
    const angle = (i / 24) * Math.PI * 2;
    return [5 + radius * Math.cos(angle), -3 + radius * Math.sin(angle), z];
});
const mockSlices = [
    {
        z: 10,
        tops: [{
            inner: [
                makeHolePoly([[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0]], 0.5, 1, () => {
                    nonCircularCenterCalls++;
                }),
                makeHolePoly([[1, 1], [1, 1], [1, 1], [1, 1], [1, 1], [1, 1], [1, 1]], NaN, 0, () => {
                    zeroPerimCenterCalls++;
                }),
                makeHolePoly(makeCircleAtZ(10), 1.0, circleArea),
            ],
        }],
    },
    {
        z: 5,
        tops: [{
            inner: [
                makeHolePoly(makeCircleAtZ(5), 1.0, circleArea),
            ],
        }],
    },
];

const sliceMod = await loadWithMocks('../src/kiri/mode/cam/work/slice.js', {
    './init-work.js': { CAM: {} },
    '../../../../geo/line.js': { newLine: () => ({}) },
    '../../../../geo/point.js': { newPoint: makePt },
    '../../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../core/ops.js': { ops: {} },
    '../../../../geo/polygons.js': { polygons: {} },
    '../../../core/slice.js': { setSliceTracker() {} },
    './slicer-cam.js': {
        Slicer: class {
            constructor() {
                this.zFlat = { 10: true };
            }
            interval() {
                return [5];
            }
            async slice(indices, opts) {
                for (const mockSlice of mockSlices) {
                    opts.each(mockSlice);
                }
            }
        },
    },
    '../core/tool.js': {
        Tool: class {
            fluteDiameter() {
                return 6;
            }
        },
    },
    '../core/vars.js': { resolveOpsForRun: ops => ops },
    '../../../../geo/base.js': { util: {} },
});

const mockWidget = {
    track: { top: 10, box: { d: 10 } },
    async shadowAt() {
        return [];
    },
};
const drills = await sliceMod.holes(
    { process: { camStockIndexed: true, camZBottom: 0 }, stock: { z: 10 } },
    mockWidget,
    false,
    { tool: 1, precision: 1, fromTop: false },
    () => {}
);
assert.equal(nonCircularCenterCalls, 0, 'holes() must skip non-circular polygons before calling calcCircleCenter()');
assert.equal(zeroPerimCenterCalls, 1, 'holes() must reach calcCircleCenter() on NaN-circularity polygon and skip undefined center');
assert.equal(drills.length, 1, 'holes() must still assemble the valid cylindrical hole');
assert.ok(Math.abs(drills[0].x - 5) < 1e-6);
assert.ok(Math.abs(drills[0].y + 3) < 1e-6);
assert.equal(drills[0].z, 10);
assert.equal(drills[0].depth, 5);
assert.equal(drills[0].selected, true);

console.log('geo-calc-circle-center: all assertions passed');

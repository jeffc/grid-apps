// Run with: node --experimental-vm-modules test/fdm-adaptive-slice.mjs
// Verify adaptive slicing keeps rounded Z indices aligned with slicer.js output
// and avoids float-drift extra layers or overshooting nextZ.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

// Match Number.prototype.round from src/geo/base.js used by slicer.js and slice.js.
if (!Number.prototype.round) {
    Number.prototype.round = function (digits) {
        const scale = 10 ** (digits || 0);
        return Math.round(this * scale) / scale;
    };
}

globalThis.self = {
    kiri_worker: {
        minions: { concurrent: 0, setPoints() {} },
    },
};

const source = await readFile(new URL('../src/kiri/mode/fdm/work/slice.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);

let lastZIndexes = [];

function createMockSlice(z) {
    return {
        z,
        tops: [],
        addTops(tops) {
            this.tops = tops;
            return this;
        },
        topPolys() { return []; },
        output() {
            return {
                setLayer() { return this; },
                addPolys() { return this; },
                addLines() { return this; },
                addAreas() { return this; },
                addLine() { return this; },
            };
        },
    };
}

const mocks = {
    './post.js': { layerProcessTop: () => {} },
    './fill.js': { fill: () => [], fill_fixed: () => [] },
    './belt.js': { generateBeltAnchor: () => [], embossBeltPooch: () => {}, finalizeBeltBounds: () => {} },
    '../core/params.js': { getRangeParameters: (process) => process },
    '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../../core/slice.js': { newSlice: createMockSlice },
    '../../../../geo/polygons.js': { polygons: { subtract() {}, union: () => [], nest: () => [] } },
    '../../../../geo/slicer.js': {
        sliceZ: () => ({}),
        slice: (_points, opts) => {
            const rawIndexes = opts.zGen({
                zMin: opts.zMin,
                zMax: opts.zMax,
                zIndexes: lastZIndexes,
            });
            // Match src/geo/slicer.js:133 bucket rounding.
            const rounded = rawIndexes.map(v => v.round(3));
            const slices = rounded.map(z => ({ z, tops: [{}] }));
            return Promise.resolve({ slices });
        },
    },
    '../../../../geo/base.js': { util: { round: (n, d) => Number(n.toFixed(d)) } },
};

await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await module.evaluate();

const { sliceOne } = module.namespace;
assert.equal(typeof sliceOne, 'function', 'expected sliceOne export');

async function runAdaptiveCase({ zOrdered, sliceHeight = 0.2, firstSliceHeight = 0.2, sliceMinHeight = 0.1 }) {
    lastZIndexes = zOrdered.slice();
    const zMax = zOrdered[zOrdered.length - 1];
    const widget = {
        id: 'w1',
        anno: {},
        track: { box: { w: 10, h: 10, d: zMax }, pos: { x: 0, y: 0, z: 0 } },
        getPoints: () => [],
        getBoundingBox: () => ({ min: { x: -5, y: -5, z: 0 }, max: { x: 5, y: 5, z: zMax } }),
        slices: null,
    };
    const settings = {
        render: false,
        device: { bedBelt: false, extruders: [{ extNozzle: 0.4 }] },
        controller: { devel: false, healMesh: false, threaded: false, assembly: false },
        process: {
            sliceAdaptive: true,
            sliceHeight,
            firstSliceHeight,
            sliceMinHeight,
            sliceShells: 1,
            sliceTopLayers: 0,
            sliceBottomLayers: 0,
            sliceFillSparse: 0,
            sliceFillType: 'vase',
            sliceSupportType: 'disabled',
            outputRaft: false,
            outputBrimCount: 0,
            outputPurgeTower: 0,
            ranges: [],
        },
    };
    await new Promise((resolve, reject) => {
        sliceOne(settings, widget, () => {}, err => {
            if (typeof err === 'string') reject(new Error(err));
            else resolve();
        });
    });
    // Drop the trailing empty sentinel slice appended by processSlices().
    return widget.slices.slice(0, -1);
}

// Case 1: 1.2 mm exact multiple with 0.2 mm layers should stay at 6 slices (0.2..1.2), not bump to 7.
const exact = await runAdaptiveCase({ zOrdered: [0, 1.2] });
assert.deepEqual(exact.map(s => s.z), [0.2, 0.4, 0.6, 0.8, 1.0, 1.2]);
assert.deepEqual(exact.map(s => s.index), [0, 1, 2, 3, 4, 5]);
assert.ok(exact.every(s => Number.isFinite(s.height) && s.height > 0));

// Case 2: Non-divisible step (zDelta = 1.0, zInc = 0.18 -> 6 steps with fractional zStep) keeps all indices valid.
const fractional = await runAdaptiveCase({ zOrdered: [0, 1.2], sliceHeight: 0.18, firstSliceHeight: 0.2, sliceMinHeight: 0.1 });
assert.equal(fractional.length, 7);
assert.deepEqual(fractional.map(s => s.index), [0, 1, 2, 3, 4, 5, 6]);
assert.equal(fractional[fractional.length - 1].z, 1.2);
assert.ok(fractional.every(s => Number.isFinite(s.height) && s.height >= 0.1));

// Case 3: Exact multiples 1.6, 1.8, 2.0 never overshoot nextZ.
for (const topZ of [1.6, 1.8, 2.0]) {
    const slices = await runAdaptiveCase({ zOrdered: [0, topZ] });
    assert.equal(slices[slices.length - 1].z, topZ);
    assert.equal(slices.length, Math.round(topZ / 0.2));
    assert.deepEqual(slices.map(s => s.index), slices.map((_, i) => i));
    assert.ok(slices.every(s => Number.isFinite(s.height) && s.height > 0));
}

// Case 4: Clamp step count against zDivMin so zStep never falls below sliceMinHeight.
const clamped = await runAdaptiveCase({ zOrdered: [0, 0.45], sliceHeight: 0.2, firstSliceHeight: 0.2, sliceMinHeight: 0.15 });
assert.equal(clamped.length, 2);
assert.deepEqual(clamped.map(s => s.z), [0.2, 0.45]);
assert.ok(clamped.every(s => s.height >= 0.15));

console.log('fdm-adaptive-slice: all checks passed');

// Run with: node --experimental-vm-modules test/fdm-fillcubic-and-sliceone.mjs
// Verify fillCubic scales diagonal step by sqrt(2) with slope 1.0 (fdm-21), and
// sliceOne avoids mutating settings.process.sliceSupportFill / process.xray and renders Z=0 xray (fdm-23).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

if (!Number.prototype.round) {
    Number.prototype.round = function (digits) {
        const scale = 10 ** (digits || 0);
        return Math.round(this * scale) / scale;
    };
}

// 1. fdm-21: execute fillCubic on orthogonal (ztype=1) and diagonal (ztype=2) layers.
const fillSrc = await readFile(new URL('../src/kiri/mode/fdm/work/fill.js', import.meta.url), 'utf8');
const fillMod = new vm.SourceTextModule(fillSrc);
await fillMod.link(specifier => {
    const mocks = {
        '../../../../geo/gyroid.js': { slice: () => ({ polys: [] }) },
        '../../../../geo/polygon.js': { newPolygon: () => ({}) },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected fill.js import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await fillMod.evaluate();
const { fill } = fillMod.namespace;

function captureCubic(zIndex) {
    const segments = [];
    let current = null;
    const target = {
        bounds: () => ({ min: { x: 0, y: 0 }, max: { x: 100, y: 100 } }),
        lineWidth: () => 0.4,
        density: () => 0.1,
        zIndex: () => zIndex,
        repeat: () => 1,
        newline: () => { current = []; segments.push(current); },
        emit: (x, y) => { current.push({ x, y }); },
    };
    fill.cubic(target);
    return segments;
}

const orthSegs = captureCubic(1); // ztype === 1 (vertical lines spaced by `step`)
const diagSegs = captureCubic(2); // ztype === 2 (45-deg diagonals spaced by `step * sqrt(2)`)
const orthStep = orthSegs[1][0].x - orthSegs[0][0].x;
const diagStep = diagSegs[1][0].x - diagSegs[0][0].x;
assert.ok(
    Math.abs((diagStep / orthStep) - Math.SQRT2) < 1e-6,
    `expected diagonal step ratio sqrt(2), got ${diagStep / orthStep}`
);
for (const [p0, p1] of diagSegs) {
    const slope = (p1.y - p0.y) / (p1.x - p0.x);
    assert.ok(Math.abs(slope - 1) < 1e-9, `expected slope 1.0 (45 deg), got ${slope}`);
}

// 2. fdm-23: execute sliceOne twice with a shared process object and xray=[0, 1].
// Spy on fillArea, minions.subtract, POLY.union (wasm solid fill), and fill.hex
// to prove all five slice.xray !== undefined guards treat xray === 0 identically to non-zero xray.
const renderedLayers = [];
const fillAreaCalls = [];
const minionsSubtractCalls = [];
const fillSolidsUnionCalls = [];
const sparseFillCalls = [];
const mockFillOffPoly = {
    areaDeep: () => 25,
    thickness: () => 2,
    perimeter: () => 20,
    cloneZ: () => mockFillOffPoly,
};
let mockSlices = [
    { z: 0, tops: [{ poly: { points: [], areaDeep: () => 25 }, fill_off: [mockFillOffPoly], fill_lines: [] }], lines: [{ p1: { x: 0, y: 0 }, p2: { x: 1, y: 0 } }], groups: [] },
    { z: 1, tops: [{ poly: { points: [], areaDeep: () => 25 }, fill_off: [mockFillOffPoly], fill_lines: [] }], lines: [{ p1: { x: 0, y: 0 }, p2: { x: 1, y: 1 } }], groups: [] },
];
const makeMockSlice = z => {
    const out = {
        setLayer(name) { renderedLayers.push({ z, name }); return out; },
        addLine() { return out; },
        addPoly() { return out; },
        addPolys() { return out; },
        addLines() { return out; },
        setZ() { return out; },
    };
    let sliceSolids = [];
    sliceSolids._sliceZ = z;
    return {
        z, tops: [], supports: [], index: -1,
        get solids() { return sliceSolids; },
        set solids(value) {
            sliceSolids = value;
            if (Array.isArray(value)) value._sliceZ = z;
        },
        addTops(tops) { this.tops = tops; return this; },
        addTop() { return this; },
        output() { return out; },
        setDirty() {},
        topPolys: () => [mockFillOffPoly],
        topInners: () => [mockFillOffPoly],
        topFillOff: () => [mockFillOffPoly],
        fingerprintSame: () => false,
    };
};

globalThis.self = {
    ClipperLib: {
        ClipType: {},
        PolyType: {},
        PolyFillType: {},
        Clipper: class { execute() {} },
        PolyTree: class {},
    },
    kiri_worker: {
        minions: {
            concurrent: false,
            running: false,
            subtract: async args => {
                minionsSubtractCalls.push(args.z);
            },
        },
    },
};

const sliceSrc = await readFile(new URL('../src/kiri/mode/fdm/work/slice.js', import.meta.url), 'utf8');
const sliceMod = new vm.SourceTextModule(sliceSrc);
await sliceMod.link(specifier => {
    const mocks = {
        './post.js': { layerProcessTop: (_z, top) => { top.fill_off = [mockFillOffPoly]; top.fill_lines = []; return top; } },
        './fill.js': {
            fill: {
                hex: target => { sparseFillCalls.push(target.zValue()); },
            },
            fill_fixed: {},
        },
        './belt.js': { generateBeltAnchor: () => {}, embossBeltPooch: () => {}, finalizeBeltBounds: () => {} },
        '../core/params.js': { getRangeParameters: p => p },
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../../../geo/polygon.js': { newPolygon: () => ({}) },
        '../../../core/slice.js': { newSlice: makeMockSlice },
        '../../../../geo/polygons.js': {
            polygons: {
                nest: () => [],
                flatten: () => [],
                union: (polys, _z, _clean, opt) => {
                    if (opt && opt.wasm === true) {
                        fillSolidsUnionCalls.push(polys._sliceZ);
                    }
                    return [];
                },
                offset: () => [],
                subtract: () => [],
                fillArea: (polys, angle, spacing) => {
                    fillAreaCalls.push({ polys, angle, spacing });
                    return [];
                },
                fingerprint: () => '',
                fingerprintCompare: () => false,
                setZ: polys => polys,
            },
        },
        '../../../../geo/slicer.js': {
            slice: async (_pts, _opt) => ({ slices: mockSlices }),
            sliceZ: () => [],
        },
        '../../../../geo/base.js': { util: { bound: (v, lo, hi) => Math.max(lo, Math.min(hi, v)) } },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected slice.js import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await sliceMod.evaluate();

const sharedProcess = {
    sliceHeight: 0.2,
    sliceLineWidth: 0.4,
    sliceFillOverlap: 0.2,
    sliceFillAngle: 45,
    sliceFillWidth: 1,
    sliceTopLayers: 2,
    sliceBottomLayers: 1,
    sliceFillSparse: 0.2,
    sliceFillType: 'hex',
    sliceSolidMinArea: 1,
    sliceSolidMinThick: 1,
    sliceFillGrow: 0,
    sliceSupportDensity: 0,
    sliceSupportOffset: 0.5,
    sliceSupportFill: 0,
    sliceSupportType: 'none',
    xray: [0, 1],
};
const settings = {
    render: true,
    process: sharedProcess,
    device: { bedBelt: false, extruders: [{ extNozzle: 0.4 }] },
    controller: { devel: false, assembly: false, threaded: false, lineType: 'line' },
};
const widget = {
    anno: {},
    track: {},
    getPoints: () => [],
    getGeoVertices: () => [],
    getBoundingBox: () => ({ min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 10, z: 10 } }),
    computeShadowStack: async () => {},
    shadowAt: async () => [],
    slices: [],
};

// Verify xray=0 renders and process fields remain untouched across two sliceOne calls.
const runSliceOne = (procSettings = settings) => new Promise(resolve => {
    sliceMod.namespace.sliceOne(procSettings, widget, () => {}, () => resolve(widget.slices));
});
const firstSlices = await runSliceOne();
assert.equal(sharedProcess.sliceSupportFill, 0, 'sliceOne must not mutate process.sliceSupportFill (call 1)');
assert.deepEqual(sharedProcess.xray, [0, 1], 'sliceOne must not drain process.xray (call 1)');
assert.equal(firstSlices[0].xray, 0, 'first slice must carry xray=0');
assert.ok(renderedLayers.some(l => l.z === 0 && l.name === 'l0'), 'layerRender must run for xray === 0');
assert.equal(fillAreaCalls.length, 0, 'layerMakeSolid must skip xray === 0 slice');
assert.equal(firstSlices[0].isSolidLayer, undefined, 'xray === 0 slice must not be marked solid');
assert.equal(minionsSubtractCalls.length, 0, 'layerDiff must skip xray === 0 slice');
assert.equal(sparseFillCalls.length, 0, 'layerSparseFill must skip xray === 0 slice');

await runSliceOne();
assert.equal(sharedProcess.sliceSupportFill, 0, 'sliceOne must not mutate process.sliceSupportFill (call 2)');
assert.deepEqual(sharedProcess.xray, [0, 1], 'sliceOne must not drain process.xray (call 2)');

// Run with top/bottom layers disabled so slice.isSolidLayer stays falsy and verify
// the trailing sentinel slice (xray=-1) and xray slices (0, 1) are all skipped by layerFillSolids,
// then call layerFillSolids directly on a non-xray slice (z=2) to prove the spy stays live.
const nonSolidSettings = {
    ...settings,
    process: { ...sharedProcess, sliceTopLayers: 0, sliceBottomLayers: 0 },
};
const nonSolidSlices = await runSliceOne(nonSolidSettings);
assert.equal(nonSolidSlices[0].xray, 0, 'non-solid pass first slice must carry xray=0');
assert.equal(nonSolidSlices.at(-1).xray, -1, 'synthetic sentinel slice must carry xray=-1 so layerDiff/layerFillSolids skip it');
assert.ok(
    !fillSolidsUnionCalls.includes(0) && !fillSolidsUnionCalls.includes(1),
    `layerFillSolids must skip xray slices (saw z=${JSON.stringify(fillSolidsUnionCalls)})`
);
assert.equal(fillSolidsUnionCalls.length, 0, 'layerFillSolids must skip synthetic xray sentinel slice');
// Re-run with xray unset so we prove the layerFillSolids spy observes non-xray slices.
await runSliceOne({ ...nonSolidSettings, process: { ...nonSolidSettings.process, xray: undefined } });
assert.ok(
    fillSolidsUnionCalls.length > 0,
    `expected layerFillSolids spy to observe non-xray slices (saw z=${JSON.stringify(fillSolidsUnionCalls)})`
);
assert.equal(sparseFillCalls.length, 0, 'layerSparseFill must skip xray === 0 slice in non-solid pass');

console.log('fdm-fillcubic-and-sliceone: all checks passed');

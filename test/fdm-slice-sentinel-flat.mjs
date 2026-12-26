// Run with: node --experimental-vm-modules test/fdm-slice-sentinel-flat.mjs
// Verify top sentinel slice Z/index/topLayers accounting (fdm-11),
// flat/empty slicer return and decodeSlices guard (fdm-15),
// and Slice.topRouteFlat() handling of tops without shells (fdm-41).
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

globalThis.self = { kiri_worker: { minions: { concurrent: 0, setPoints() {}, subtract: () => Promise.resolve([]) } } };

function makeSliceObj(z) {
    return {
        z,
        index: 0,
        tops: [],
        addTops(tops) { this.tops = tops; return this; },
        addTop(poly) {
            const top = { poly, simple: poly };
            this.tops.push(top);
            return top;
        },
        topPolys() { return this.tops.map(t => t.poly || t); },
        topInners() { return []; },
        topShells() { return []; },
        topFillOff() { return []; },
        fingerprintSame() { return true; },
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

// 1. Test fdm-41 directly against src/kiri/core/slice.js.
const coreSliceSrc = await readFile(new URL('../src/kiri/core/slice.js', import.meta.url), 'utf8');
const coreSliceMod = new vm.SourceTextModule(coreSliceSrc);
const flattenedInputs = [];
await coreSliceMod.link(specifier => {
    const mocks = {
        '../app/layers.js': { Layers: class {} },
        '../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../geo/polygons.js': {
            polygons: {
                flatten(polys) {
                    flattenedInputs.push(polys);
                    return polys;
                },
            },
        },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await coreSliceMod.evaluate();
const { newSlice: newCoreSlice } = coreSliceMod.namespace;
const s41 = newCoreSlice(1);
s41.addTop({ id: 'no-shells', length: 4, area: () => 10 });
const shellPoly = { id: 'first-shell', clone() { return this; } };
const topWithShell = s41.addTop({ id: 'with-shell', length: 4, area: () => 10 });
topWithShell.shells = [shellPoly];
const routes = s41.topRouteFlat();
assert.equal(routes.length, 1);
assert.equal(routes[0].id, 'first-shell');

// 2. Test fdm-11 and fdm-15 against src/kiri/mode/fdm/work/slice.js.
let mockSlicerResult = { slices: [] };
const fdmSliceSrc = await readFile(new URL('../src/kiri/mode/fdm/work/slice.js', import.meta.url), 'utf8');
const fdmSliceMod = new vm.SourceTextModule(fdmSliceSrc);
await fdmSliceMod.link(specifier => {
    const mocks = {
        './post.js': { layerProcessTop: () => {} },
        './fill.js': { fill: () => [], fill_fixed: () => [] },
        './belt.js': { generateBeltAnchor: () => [], embossBeltPooch: () => {}, finalizeBeltBounds: () => {} },
        '../core/params.js': { getRangeParameters: (process, index) => {
            const match = (process.ranges || []).find(r => index >= r.lo && index <= r.hi);
            return match ? { ...process, ...match.fields } : process;
        } },
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../../../geo/polygon.js': { newPolygon: () => ({}) },
        '../../../core/slice.js': { newSlice: makeSliceObj },
        '../../../../geo/polygons.js': {
            polygons: {
                subtract() {}, union: () => [], nest: () => [],
                fill: () => [], outer: p => p, expand: () => [], diff: () => [],
                fillArea: () => [], flatten: () => [], setZ: p => p,
            },
        },
        '../../../../geo/slicer.js': {
            sliceZ: () => ({}),
            slice: (_points, opts) => {
                opts.zGen?.({ zMin: opts.zMin, zMax: opts.zMax, zIndexes: [] });
                return Promise.resolve(mockSlicerResult);
            },
        },
        '../../../../geo/base.js': { util: { round: (n, d) => Number(n.toFixed(d)) } },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await fdmSliceMod.evaluate();
const { sliceOne } = fdmSliceMod.namespace;

async function runSlice(slicerResult, processOverrides = {}) {
    mockSlicerResult = slicerResult;
    const widget = {
        id: 'w1',
        anno: {},
        track: { box: { w: 10, h: 10, d: 2.5 }, pos: { x: 0, y: 0, z: 0 } },
        getPoints: () => [],
        getBoundingBox: () => ({ min: { x: -5, y: -5, z: 0 }, max: { x: 5, y: 5, z: 2.5 } }),
        slices: null,
    };
    const settings = {
        render: false,
        device: { bedBelt: false, extruders: [{ extNozzle: 0.4 }] },
        controller: { devel: false, healMesh: false, threaded: false, assembly: false },
        process: {
            sliceHeight: 0.25,
            firstSliceHeight: 0.25,
            sliceMinHeight: 0,
            sliceAdaptive: false,
            sliceShells: 1,
            sliceTopLayers: 1,
            sliceBottomLayers: 0,
            sliceFillSparse: 0,
            sliceFillType: 'hex',
            sliceFillOverlap: 0.2,
            sliceSolidMinArea: 1,
            sliceSupportType: 'disabled',
            outputRaft: false,
            outputBrimCount: 0,
            outputPurgeTower: 0,
            ranges: [],
            ...processOverrides,
        },
    };
    await new Promise((resolve, reject) => {
        sliceOne(settings, widget, () => {}, err => {
            if (typeof err === 'string') reject(new Error(err));
            else resolve();
        });
    });
    return widget.slices;
}

// fdm-15: missing output.slices (legacy {}) and empty slices return cleanly.
const missingSlices = await runSlice({});
assert.deepEqual(missingSlices, []);
const emptySlices = await runSlice({ slices: [] });
assert.deepEqual(emptySlices, []);

// fdm-15: verify src/geo/slicer.js returns { slices: [] } for flat meshes (zSpan <= 0).
const slicerSrc = await readFile(new URL('../src/geo/slicer.js', import.meta.url), 'utf8');
const slicerMod = new vm.SourceTextModule(slicerSrc);
await slicerMod.link(specifier => {
    const mocks = {
        './base.js': { base: { util: { area2: () => 0 } } },
        './line.js': { newOrderedLine: () => ({}) },
        '../geo/polygon.js': { newPolygon: () => ({}) },
        '../geo/polygons.js': { polygons: {} },
        '../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../geo/base.js': { config: {} },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await slicerMod.evaluate();
const flatResult = await slicerMod.namespace.slice([
    { x: 0, y: 0, z: 0, round() { return this; } },
    { x: 1, y: 0, z: 0, round() { return this; } },
    { x: 0, y: 1, z: 0, round() { return this; } },
], { zMin: 0, zMax: 0 });
assert.deepEqual(flatResult.slices, []);

// fdm-11: 10-layer cube sentinel has z = last.z + last.height, index = 10, and topLayers marks exact real slices.
const tenLayers = Array.from({ length: 10 }, (_, i) => ({ z: (0.125 + i * 0.25).round(3), tops: [{}] }));
const res1 = await runSlice({ slices: tenLayers }, { sliceTopLayers: 1, sliceFillType: 'hex', ranges: [{ lo: 0, hi: 0, fields: { sliceSolidMinArea: 99 } }] });
assert.equal(res1.length, 11);
const sentinel = res1[10];
assert.ok(Math.abs(sentinel.z - (2.375 + 0.25)) < 1e-6, `unexpected sentinel z ${sentinel.z}`);
assert.equal(sentinel.index, 10);
assert.equal(sentinel.params.sliceSolidMinArea, 1, 'sentinel must not inherit layer-0 range override');
assert.equal(sentinel.finishSolids, undefined);
assert.equal(sentinel.isSolidLayer, undefined);
assert.equal(res1[9].finishSolids, true);
assert.equal(res1[9].isFlatsLayer, true);
assert.equal(res1.slice(0, 10).filter(s => s.isSolidLayer).length, 1);
assert.equal(res1.slice(0, 10).filter(s => s.isFlatsLayer).length, 1);

const res3 = await runSlice({ slices: tenLayers }, { sliceTopLayers: 3 });
assert.equal(res3[9].isFlatsLayer, true);
assert.equal(res3[9].finishSolids, true);
assert.equal(res3[10].index, 10);
assert.equal(res3[10].isFlatsLayer, undefined);
assert.equal(res3.slice(0, 10).filter(s => s.isSolidLayer).length, 3);

// 3. Test fdm-15 SLA caller guard directly against src/kiri/mode/sla/work/slice.js.
let mockSlaSlicerResult = { slices: [] };
const slaSliceSrc = await readFile(new URL('../src/kiri/mode/sla/work/slice.js', import.meta.url), 'utf8');
const slaSliceMod = new vm.SourceTextModule(slaSliceSrc);
await slaSliceMod.link(specifier => {
    const mocks = {
        '../../../../geo/slicer.js': {
            slicer: {
                sliceZ: () => ({}),
                slice: () => Promise.resolve(mockSlaSlicerResult),
            },
        },
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../../../geo/polygon.js': { newPolygon: () => ({}) },
        '../../../../geo/polygons.js': {
            polygons: {
                nest: () => [],
                union: () => [],
                expand: () => [],
                flatten: () => [],
                subtract() {},
            },
        },
        '../../../core/slice.js': { newSlice: makeSliceObj, newTop: poly => ({ poly }) },
        '../../fdm/work/slice.js': { layerProcessTops() {}, layerDiff() {} },
        '../../../../ext/pngjs.esm.js': { PNG: class { parse(_bin, cb) { cb?.(null, null); } } },
        '../core/formats.js': { getSLAFormat: () => '' },
        './init-work.js': { SLA: { legacy: false } },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await slaSliceMod.evaluate();
const { sla_slice } = slaSliceMod.namespace;

// Exercise sla_slice with missing or empty slicer output and verify widget.slices is [].
async function runSlaSlice(slicerResult) {
    mockSlaSlicerResult = slicerResult;
    globalThis.self.kiri_worker.current = { snap: { url: 'data:image/png;base64,' } };
    const slaWidget = {
        getBoundingBox: () => ({ min: { x: -5, y: -5, z: 0 }, max: { x: 5, y: 5, z: 1 } }),
        getPoints: () => [],
        slices: null,
    };
    const slaSettings = {
        device: { deviceName: 'Anycubic.Photon' },
        controller: { healMesh: false, threaded: false },
        process: {
            slaSlice: 0.05,
            // Open top avoids the empty-slices cap path so this test isolates output?.slices guarding.
            slaOpenTop: true,
            slaOpenBase: true,
            slaShell: 0,
            slaFillDensity: 0,
            slaSupportEnable: false,
            slaSupportDensity: 0,
            indices: false,
            xray: false,
        },
    };
    await new Promise((resolve, reject) => {
        // sla_slice invokes onSliceDone inside an unreturned .then(); capture rejections so regressions fail fast.
        const handleRejection = err => reject(err);
        process.once('unhandledRejection', handleRejection);
        sla_slice(slaSettings, slaWidget, () => {}, err => {
            process.removeListener('unhandledRejection', handleRejection);
            if (typeof err === 'string') reject(new Error(err));
            else resolve();
        });
    });
    return slaWidget.slices;
}

const slaMissingSlices = await runSlaSlice({});
assert.deepEqual(slaMissingSlices, [], 'sla_slice must treat missing output.slices as empty');
const slaEmptySlices = await runSlaSlice({ slices: [] });
assert.deepEqual(slaEmptySlices, [], 'sla_slice must handle empty output.slices cleanly');

console.log('fdm-slice-sentinel-flat: all checks passed');

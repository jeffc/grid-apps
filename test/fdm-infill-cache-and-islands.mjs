// Run with: node --experimental-vm-modules test/fdm-infill-cache-and-islands.mjs
// Verify range infill cache invalidation after range overrides (fdm-06)
// and single-top assignment for nested islands inside holes (fdm-12).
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

// Track Clipper executions and generated densities across layers.
const clipperPolys = [];
let fillCallLog = [];

let clipperExecCount = 0;
globalThis.ClipperLib = {
    Clipper: class {
        AddPaths() {}
        Execute(_type, ctre) {
            clipperExecCount++;
            ctre.m_AllPolys = clipperPolys.slice();
            return true;
        }
    },
    ClipType: { ctIntersection: 0 },
    PolyType: { ptSubject: 0, ptClip: 1 },
    PolyFillType: { pftNonZero: 0, pftEvenOdd: 1 },
    PolyTree: class { constructor() { this.m_AllPolys = []; } },
};

globalThis.self = {
    ClipperLib: globalThis.ClipperLib,
    kiri_worker: {
        minions: { concurrent: 0, setPoints() {}, subtract: () => Promise.resolve([]) },
    },
};

function pointInRectOrNear(point, rect, tolerance = 0) {
    return point.x >= rect.minx - tolerance && point.x <= rect.maxx + tolerance
        && point.y >= rect.miny - tolerance && point.y <= rect.maxy + tolerance;
}

function makeRectPoly(minx, miny, maxx, maxy, inner = null) {
    const points = [
        { x: minx, y: miny },
        { x: maxx, y: miny },
        { x: maxx, y: maxy },
        { x: minx, y: maxy },
    ];
    return {
        minx, miny, maxx, maxy, inner, points,
        bounds: { minx, miny, maxx, maxy },
        area() { return (maxx - minx) * (maxy - miny); },
        perimeter() { return 2 * ((maxx - minx) + (maxy - miny)); },
        // Match src/geo/polygon.js isInside() by verifying all vertices and edge midpoints.
        isInside(other, tolerance = 0) {
            for (let i = 0; i < points.length; i++) {
                const prev = points[i];
                const next = points[(i + 1) % points.length];
                const mid = { x: (prev.x + next.x) / 2, y: (prev.y + next.y) / 2 };
                if (!pointInRectOrNear(next, other, tolerance) || !pointInRectOrNear(mid, other, tolerance)) {
                    return false;
                }
            }
            return true;
        },
        clone() { return makeRectPoly(minx, miny, maxx, maxy, inner); },
        cloneZ() { return makeRectPoly(minx, miny, maxx, maxy, inner); },
        isEmpty() { return false; },
    };
}

const source = await readFile(new URL('../src/kiri/mode/fdm/work/slice.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);

const outerRing = makeRectPoly(-20, -20, 20, 20, [makeRectPoly(-12, -12, 12, 12)]);
const innerPin = makeRectPoly(-8, -8, 8, 8, null);

function makeSliceObj(z, topsData = []) {
    return {
        z,
        index: 0,
        tops: topsData,
        addTops(tops) { this.tops = tops; return this; },
        topPolys() { return this.tops.map(t => t.poly); },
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

const mocks = {
    './post.js': { layerProcessTop: () => {} },
    './fill.js': {
        fill: {
            hex: (target) => {
                fillCallLog.push({ z: target.zValue(), density: target.density() });
                target.emit(0, 0);
                target.emit(1, 0);
                target.newline();
            },
        },
        fill_fixed: { hex: true },
    },
    './belt.js': { generateBeltAnchor: () => [], embossBeltPooch: () => {}, finalizeBeltBounds: () => {} },
    '../core/params.js': {
        getRangeParameters: (process, index) => {
            const match = (process.ranges || []).find(r => index >= r.lo && index <= r.hi);
            return match ? { ...process, ...match.fields, _range: true } : { ...process, _range: false };
        },
    },
    '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z, toClipper: () => ({}) }) },
    '../../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../../core/slice.js': { newSlice: makeSliceObj },
    '../../../../geo/polygons.js': {
        polygons: {
            subtract() {},
            union: p => p,
            nest: () => [],
            fill: () => [],
            outer: p => p,
            expand: () => [],
            diff: () => [],
            fillArea: () => [],
            flatten: p => p,
            setZ: p => p,
            fingerprint: () => 'fp',
            fingerprintCompare: () => true,
            toClipper: () => [],
            fromClipperNode: (node) => node.poly,
        },
    },
    '../../../../geo/slicer.js': {
        sliceZ: () => ({}),
        slice: (_points, opts) => {
            const zs = opts.zGen({ zMin: opts.zMin, zMax: opts.zMax, zIndexes: [] });
            return Promise.resolve({
                slices: zs.map(z => ({
                    z,
                    tops: [
                        { poly: outerRing, fill_off: [outerRing], fill_sparse: [], fill_lines: [] },
                        { poly: innerPin, fill_off: [innerPin], fill_sparse: [], fill_lines: [] },
                    ],
                })),
            });
        },
    },
    '../../../../geo/base.js': { util: { round: (n, d) => Number(n.toFixed(d)) } },
};

await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await module.evaluate();

const { sliceOne } = module.namespace;

const pinSeg = makeRectPoly(-4, -4, 4, 4);
const ringSeg = makeRectPoly(14, -2, 18, 2);
clipperPolys.push({ poly: pinSeg }, { poly: ringSeg });

const widget = {
    id: 'w1',
    anno: {},
    track: { box: { w: 40, h: 40, d: 3.5 }, pos: { x: 0, y: 0, z: 0 } },
    getPoints: () => [],
    getBoundingBox: () => ({ min: { x: -20, y: -20, z: 0 }, max: { x: 20, y: 20, z: 3.5 } }),
    slices: null,
};
const settings = {
    render: false,
    device: { bedBelt: false, extruders: [{ extNozzle: 0.4 }] },
    controller: { devel: false, healMesh: false, threaded: false, assembly: false },
    process: {
        sliceHeight: 0.5,
        firstSliceHeight: 0.5,
        sliceMinHeight: 0,
        sliceAdaptive: false,
        sliceShells: 1,
        sliceTopLayers: 0,
        sliceBottomLayers: 0,
        sliceFillSparse: 0.1,
        sliceFillType: 'hex',
        sliceFillRepeat: 1,
        sliceFillAngle: 45,
        sliceFillOverlap: 0.2,
        sliceSupportType: 'disabled',
        outputRaft: false,
        outputBrimCount: 0,
        outputPurgeTower: 0,
        ranges: [{ lo: 2, hi: 3, fields: { sliceFillSparse: 0.6 } }],
    },
};

await new Promise((resolve, reject) => {
    sliceOne(settings, widget, () => {}, err => {
        if (typeof err === 'string') reject(new Error(err));
        else resolve();
    });
});

// fdm-06: layer 0 generates 0.1, layer 1 clones 0.1, layers 2-3 generate 0.6, layer 4 MUST regenerate 0.1, layer 5 clones 0.1.
assert.equal(widget.slices[0]._clone_sparse, undefined);
assert.equal(widget.slices[1]._clone_sparse, true);
assert.equal(widget.slices[2]._clone_sparse, undefined);
assert.equal(widget.slices[3]._clone_sparse, undefined);
assert.equal(widget.slices[4]._clone_sparse, undefined, 'layer immediately after range must not clone range infill');
assert.equal(widget.slices[5]._clone_sparse, true, 'subsequent matching non-range layer can clone restored infill');
assert.deepEqual(fillCallLog.map(c => c.density), [0.1, 0.1, 0.6, 0.6, 0.1, 0.1, 0.1]);
// 7 layers total (0..6): layers 1, 5, and 6 reuse sparse infill via _clone_sparse, so Clipper runs 4 times (layers 0, 2, 3, 4).
assert.equal(clipperExecCount, 4, `expected 4 Clipper runs (layers 0,2,3,4), got ${clipperExecCount}`);

// fdm-12: pinSeg belongs ONLY to innerPin, ringSeg belongs ONLY to outerRing.
const [topOuter, topPin] = widget.slices[0].tops;
assert.equal(topOuter.fill_sparse.length, 1);
assert.equal(topOuter.fill_sparse[0], ringSeg);
assert.equal(topPin.fill_sparse.length, 1);
assert.equal(topPin.fill_sparse[0], pinSeg);

// fdm-06: verify remaining fillKey fields (repeat, angle, overlap) also invalidate the cache on range exit.
for (const [field, overrideValue] of [
    ['sliceFillRepeat', 3],
    ['sliceFillAngle', 90],
    ['sliceFillOverlap', 0.4],
]) {
    clipperExecCount = 0;
    fillCallLog = [];
    const rangeWidget = {
        ...widget,
        slices: null,
    };
    const rangeSettings = {
        ...settings,
        process: {
            ...settings.process,
            ranges: [{ lo: 2, hi: 3, fields: { [field]: overrideValue } }],
        },
    };
    await new Promise((resolve, reject) => {
        sliceOne(rangeSettings, rangeWidget, () => {}, err => {
            if (typeof err === 'string') reject(new Error(err));
            else resolve();
        });
    });
    assert.equal(rangeWidget.slices[2]._clone_sparse, undefined, `${field} range start must regenerate`);
    assert.equal(rangeWidget.slices[4]._clone_sparse, undefined, `${field} range exit must not clone stale infill`);
    assert.equal(rangeWidget.slices[5]._clone_sparse, true, `${field} restored layer after exit can clone`);
    assert.equal(clipperExecCount, 4, `${field} expected 4 Clipper runs (layers 0,2,3,4), got ${clipperExecCount}`);
}

// fdm-12 (concurrent path): exercise minwork.clip in src/kiri/run/worker.js directly.
globalThis.self.navigator = { hardwareConcurrency: 4 };
globalThis.self.Worker = class {};
const workerSrc = await readFile(new URL('../src/kiri/run/worker.js', import.meta.url), 'utf8');
const workerMod = new vm.SourceTextModule(workerSrc);
const workerMocks = {
    '../../add/array.js': {},
    '../../add/class.js': {},
    '../../add/three.js': {},
    '../../geo/base.js': { base: {}, util: { time: () => Date.now() } },
    '../core/codec.js': {
        codec: {
            encode: value => value,
            decode: value => value,
            encodePointArray2D: points => points,
            toCodable: value => value,
        },
    },
    '../../ext/jszip-esm.js': { JSZip: class {} },
    '../../load/png.js': { load: () => {} },
    '../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../core/print.js': { newPrint: () => ({}) },
    '../../geo/polygons.js': { polygons: { flatten: polys => polys } },
    '../../gpu/raster.js': { RasterPath: class {} },
    '../core/render.js': { render: {} },
    '../../moto/license.js': { version: 'test' },
    '../../geo/wasm.js': { wasm_ctrl: {} },
    '../core/widget.js': { Widget: class {}, newWidget: () => ({}) },
    '../../load/gbr.js': { toMesh: () => {} },
    '../mode/cam/work/init-work.js': { CAM: { init() {} } },
    '../mode/drag/init-work.js': { DRAG: { init() {} } },
    '../mode/fdm/work/init-work.js': { FDM: { init() {} } },
    '../mode/laser/init-work.js': { LASER: { init() {} } },
    '../mode/sla/work/init-work.js': { SLA: { init() {} } },
    '../mode/wedm/init-work.js': { WEDM: { init() {} } },
    '../mode/wjet/init-work.js': { WJET: { init() {} } },
    '../../ext/pngjs.esm.js': { PNG: class {} },
};
await workerMod.link(specifier => {
    const values = workerMocks[specifier];
    assert.ok(values, `unexpected worker import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await workerMod.evaluate();

const { minions } = globalThis.self.kiri_worker;
assert.ok(minions.concurrent >= 2, 'concurrent minion count must enable minwork.clip');
const workerTopOuter = { poly: outerRing, fill_sparse: [] };
const workerTopPin = { poly: innerPin, fill_sparse: [] };
const workerSlice = { z: 1.0, tops: [workerTopOuter, workerTopPin] };
const queuedClipRequests = [];
minions.queue = (work, ondone) => {
    queuedClipRequests.push(work);
    // Simulate decoded clip result containing one segment inside the nested island and one in the outer ring.
    ondone({ clips: [pinSeg, ringSeg] });
};
const clippedPolys = await minions.clip(workerSlice, [outerRing, innerPin], []);
assert.equal(queuedClipRequests.length, 1);
assert.equal(queuedClipRequests[0].cmd, 'clip');
assert.equal(clippedPolys.length, 2);
assert.equal(workerTopOuter.fill_sparse.length, 1, 'outer ring must not receive nested-island sparse infill');
assert.equal(workerTopOuter.fill_sparse[0], ringSeg);
assert.equal(workerTopPin.fill_sparse.length, 1, 'nested island must receive its own sparse infill once');
assert.equal(workerTopPin.fill_sparse[0], pinSeg);

console.log('fdm-infill-cache-and-islands: all checks passed');

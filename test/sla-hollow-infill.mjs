// Run with: node --experimental-vm-modules test/sla-hollow-infill.mjs
// Covers sla-01: missing settings.bounds, settings.bounds fallback, both bounds missing,
// fill_cache reuse across multiple slices, slaFillLine = 0 / < slaSlice/2, off-center rect w/d/z,
// and init-menu.js slaFillLine lower bound > 0.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

let capturedFillRects = [];
let cloneCalls = [];
let trimCalls = [];

class FakePolygon {
    constructor(points = []) {
        this.points = points;
        this.z = null;
    }
    centerRectangle(center, w, d) {
        const halfW = w / 2;
        const halfD = d / 2;
        this.points = [
            { x: center.x - halfW, y: center.y - halfD, z: center.z },
            { x: center.x + halfW, y: center.y - halfD, z: center.z },
            { x: center.x + halfW, y: center.y + halfD, z: center.z },
            { x: center.x - halfW, y: center.y + halfD, z: center.z }
        ];
        this.center = center;
        this.w = w;
        this.d = d;
        this.z = center.z;
        capturedFillRects.push({ x: center.x, y: center.y, z: center.z, w, d });
        return this;
    }
    clone(deep) {
        cloneCalls.push({ deep, sourceZ: this.z });
        const copiedPoints = deep ? this.points.map(point => ({ ...point })) : this.points.slice();
        const copy = new FakePolygon(copiedPoints);
        copy.center = this.center ? { ...this.center } : undefined;
        copy.w = this.w;
        copy.d = this.d;
        copy.z = this.z;
        return copy;
    }
    setZ(z) {
        this.z = z;
        for (const point of this.points) {
            point.z = z;
        }
        return this;
    }
    bounds() {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const point of this.points) {
            minX = Math.min(minX, point.x);
            minY = Math.min(minY, point.y);
            maxX = Math.max(maxX, point.x);
            maxY = Math.max(maxY, point.y);
        }
        return { minX, minY, maxX, maxY };
    }
}

class FakeSlice {
    constructor(z) {
        this.z = z;
        this.index = 0;
        this.tops = [];
        this.unioned = [];
    }
    addTops(tops) {
        this.tops = tops.map(poly => ({ poly }));
        this.unioned = tops;
        return this;
    }
    topShells() { return this.tops.map(top => top.poly); }
    topPolys() { return this.tops.map(top => top.poly); }
    output() {
        return {
            setLayer() { return this; },
            addZVolume() { return this; },
            poly() { return this; },
            addPolys() { return this; }
        };
    }
}

globalThis.self = {
    kiri_worker: {
        minions: { concurrent: false },
        current: { snap: { url: 'data:image/png;base64,' } }
    }
};
globalThis.atob = () => '';

let sliceDefs = [];

function createClipPoly(bounds) {
    const poly = new FakePolygon();
    if (bounds) {
        const width = bounds.max.x - bounds.min.x;
        const depth = bounds.max.y - bounds.min.y;
        const centerX = (bounds.min.x + bounds.max.x) / 2;
        const centerY = (bounds.min.y + bounds.max.y) / 2;
        poly.points = [
            { x: centerX - width / 2, y: centerY - depth / 2, z: 0 },
            { x: centerX + width / 2, y: centerY - depth / 2, z: 0 },
            { x: centerX + width / 2, y: centerY + depth / 2, z: 0 },
            { x: centerX - width / 2, y: centerY + depth / 2, z: 0 }
        ];
    }
    return poly;
}

const sliceSource = await readFile(new URL('../src/kiri/mode/sla/work/slice.js', import.meta.url), 'utf8');
async function loadSliceModule({ exportFillPolys = false } = {}) {
    const sourceToLoad = exportFillPolys ? `${sliceSource}\nexport { fillPolys };\n` : sliceSource;
    const mod = new vm.SourceTextModule(sourceToLoad);
    const sliceMocks = {
        '../../../../geo/slicer.js': {
            slicer: {
                slice: async () => ({ slices: sliceDefs }),
                sliceZ: () => {}
            }
        },
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../../../geo/polygon.js': { newPolygon: () => new FakePolygon() },
        '../../../../geo/polygons.js': {
            polygons: {
                nest: arr => arr,
                flatten: arr => arr,
                // Return a fresh array copy so callers do not alias the cached fill array.
                union: arr => arr.slice(),
                trimTo: (polys, clipPolys) => {
                    trimCalls.push({ polyCount: polys.length, clipCount: clipPolys.length });
                    if (!clipPolys.length || !clipPolys[0].points.length) {
                        return polys.slice();
                    }
                    const clipBounds = clipPolys[0].bounds();
                    return polys.filter(poly => {
                        if (!poly.points.length) return false;
                        const polyBounds = poly.bounds();
                        return polyBounds.maxX >= clipBounds.minX &&
                            polyBounds.minX <= clipBounds.maxX &&
                            polyBounds.maxY >= clipBounds.minY &&
                            polyBounds.minY <= clipBounds.maxY;
                    });
                }
            }
        },
        '../../../core/slice.js': { newSlice: z => new FakeSlice(z), newTop: poly => ({ poly }) },
        '../../fdm/work/slice.js': { layerProcessTops: () => {}, layerDiff: () => {} },
        '../../../../ext/pngjs.esm.js': { PNG: class { parse(_bin, cb) { cb?.(null, null); } } },
        '../core/formats.js': { getSLAFormat: () => '' },
        './init-work.js': { SLA: { legacy: false } }
    };
    await mod.link(specifier => {
        const exportsMap = sliceMocks[specifier];
        assert.ok(exportsMap, `unexpected import ${specifier}`);
        return new vm.SyntheticModule(Object.keys(exportsMap), function () {
            for (const [key, value] of Object.entries(exportsMap)) {
                this.setExport(key, value);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}
const { sla_slice } = await loadSliceModule();

function runSlice(processOverrides, widgetBounds, { settingsBounds, zLevels = [0.05] } = {}) {
    capturedFillRects = [];
    cloneCalls = [];
    trimCalls = [];
    const activeBounds = widgetBounds || settingsBounds;
    sliceDefs = zLevels.map(z => ({
        z,
        lines: [],
        groups: [createClipPoly(activeBounds)]
    }));
    const widget = {
        slices: [],
        getBoundingBox: () => widgetBounds,
        getPoints: () => []
    };
    const settings = {
        device: { deviceName: 'Test' },
        controller: { healMesh: false, threaded: false },
        process: {
            slaSlice: 0.05,
            slaShell: 1.0,
            slaFillDensity: 0.2,
            slaFillLine: 0.5,
            slaOpenTop: true,
            slaOpenBase: true,
            slaSupportEnable: false,
            ...processOverrides
        }
    };
    if (settingsBounds !== undefined) {
        settings.bounds = settingsBounds;
    }
    return new Promise((resolve, reject) => {
        try {
            sla_slice(settings, widget, () => {}, () => resolve({
                widget,
                rects: capturedFillRects,
                clones: cloneCalls,
                trims: trimCalls
            }));
        } catch (err) {
            reject(err);
        }
    });
}

// 1. Missing settings.bounds with off-center widget bounds across 2 slices (seq = Math.round(0.1/0.05) = 2)
// validates off-center x/y/w/d/z math AND fill_cache reuse with deep clone on slice index 1.
const offCenter = { min: { x: 40, y: 20, z: 0 }, max: { x: 60, y: 40, z: 10 } };
const res1 = await runSlice({ slaFillLine: 0.1 }, offCenter, { zLevels: [0.05, 0.10, 0.15] });
assert.ok(res1.rects.length > 0, 'infill rects generated without settings.bounds');
assert.ok(res1.clones.length > 0, 'slice index 1 must reuse fill_cache via clone(true)');
assert.ok(res1.clones.every(call => call.deep === true), 'fill_cache reuse must deep-clone polygons');
assert.equal(res1.trims.length, 3, 'trimTo must run on every non-synth slice');
const slice0Rects = res1.rects.filter(rect => rect.z === 0.05);
const slice1Rects = res1.rects.filter(rect => rect.z === 0.10);
const slice2Rects = res1.rects.filter(rect => rect.z === 0.15);
assert.ok(slice0Rects.length > 0, 'seq_c=0 builds fresh rects at z=0.05');
assert.equal(slice1Rects.length, 0, 'seq_c=0 slice index 1 reuses cache without generating new rects');
assert.ok(slice2Rects.length > 0, 'seq_c=1 builds horizontal-only rects at z=0.15');
for (const rect of res1.rects) {
    assert.ok(rect.x >= 40 && rect.x <= 60, `rect x=${rect.x} within off-center bounds [40,60]`);
    assert.ok(rect.y >= 20 && rect.y <= 40, `rect y=${rect.y} within off-center bounds [20,40]`);
    if (rect.w === 0.1) {
        assert.equal(rect.d, 20, 'vertical bar spans full depth');
        assert.equal(rect.y, 30, 'vertical bar centered at off-center y=30');
    } else {
        assert.equal(rect.w, 20, 'horizontal bar spans full width');
        assert.equal(rect.d, 0.1, 'horizontal bar uses slaFillLine thickness');
        assert.equal(rect.x, 50, 'horizontal bar centered at off-center x=50');
    }
}
const slice1Infill = res1.widget.slices[1].unioned.filter(poly => poly.w !== undefined);
assert.ok(slice1Infill.length > 0, 'slice index 1 must contain cloned infill polygons');
assert.ok(slice1Infill.every(poly => poly.z === 0.10), 'cloned cached infill updated to z=0.10');

// 2. settings.bounds fallback when widgetBounds is null/undefined, and
// 3. missing bounds on both widget and settings.
// sla_slice reads bounds.min.z before calling fillPolys, so invoke fillPolys directly
// via a test-only re-export after initializing fill_cache through sla_slice with 0 slices.
const directNs = await loadSliceModule({ exportFillPolys: true });
const fallbackBounds = { min: { x: 10, y: 20, z: 0 }, max: { x: 30, y: 40, z: 10 } };
sliceDefs = [];
await new Promise((resolve, reject) => {
    try {
        directNs.sla_slice(
            {
                device: { deviceName: 'Test' },
                controller: { healMesh: false, threaded: false },
                process: {
                    slaSlice: 0.05,
                    slaShell: 1.0,
                    slaFillDensity: 0.2,
                    slaFillLine: 0.5,
                    slaOpenTop: true,
                    slaOpenBase: true,
                    slaSupportEnable: false
                }
            },
            { slices: [], getBoundingBox: () => fallbackBounds, getPoints: () => [] },
            () => {},
            resolve
        );
    } catch (err) {
        reject(err);
    }
});

capturedFillRects = [];
const fallbackSlice = new FakeSlice(0.05).addTops([createClipPoly(fallbackBounds)]);
directNs.fillPolys(
    fallbackSlice,
    {
        bounds: fallbackBounds,
        process: { slaSlice: 0.05, slaShell: 1.0, slaFillDensity: 0.2, slaFillLine: 0.5 }
    },
    null
);
assert.ok(capturedFillRects.length > 0, 'settings.bounds fallback must generate infill rects');
for (const rect of capturedFillRects) {
    assert.ok(rect.x >= 10 && rect.x <= 30);
    assert.ok(rect.y >= 20 && rect.y <= 40);
    assert.equal(rect.z, 0.05);
    assert.ok((rect.w === 0.5 && rect.d === 20 && rect.y === 30) || (rect.w === 20 && rect.d === 0.5 && rect.x === 20));
}

capturedFillRects = [];
const noBoundsSlice = new FakeSlice(0.05).addTops([new FakePolygon()]);
directNs.fillPolys(
    noBoundsSlice,
    {
        process: { slaSlice: 0.05, slaShell: 1.0, slaFillDensity: 0.2, slaFillLine: 0.5 }
    },
    null
);
assert.equal(capturedFillRects.length, 0, 'missing widget and settings bounds must skip infill');

// 4. slaFillLine = 0 must not hang or produce rects.
const resZero = await runSlice({ slaFillLine: 0 }, offCenter);
assert.equal(resZero.rects.length, 0);

// 5. slaFillLine = 0.01 (< slaSlice / 2) across 2 slices must clamp seq >= 1 and avoid NaN/Infinity.
const resTiny = await runSlice(
    { slaFillLine: 0.01 },
    { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 2, z: 1 } },
    { zLevels: [0.05, 0.10] }
);
assert.ok(resTiny.rects.length > 0);
for (const rect of resTiny.rects) {
    assert.ok(Number.isFinite(rect.x) && Number.isFinite(rect.y) && Number.isFinite(rect.w) && Number.isFinite(rect.d));
}

// 6. Execute init-menu.js menu() with a mocked api to verify slaFillLine lower bound > 0.
const menuSource = await readFile(new URL('../src/kiri/mode/sla/app/init-menu.js', import.meta.url), 'utf8');
const menuModule = new vm.SourceTextModule(menuSource);
const mockApi = {
    language: { current: new Proxy({}, { get: (_target, key) => String(key) }) },
    const: { MODES: { SLA: 'SLA' } },
    web: { $: id => id },
    event: { emit() {} },
    ui: {},
    uc: {
        bound: (min, max) => ({ min, max }),
        toInt: value => parseInt(value, 10),
        toFloat: value => parseFloat(value),
        newBoolean: (label, handler, opts) => ({ type: 'boolean', label, handler, opts }),
        newGroup: (label, el, opts) => ({ type: 'group', label, el, opts }),
        newInput: (label, opts) => ({ type: 'input', label, opts }),
        newSelect: (label, opts, key) => ({ type: 'select', label, opts, key })
    }
};
await menuModule.link(specifier => {
    assert.equal(specifier, '../../../app/api.js', `unexpected menu import ${specifier}`);
    return new vm.SyntheticModule(['api'], function () {
        this.setExport('api', mockApi);
    });
});
await menuModule.evaluate();
const slaMenu = menuModule.namespace.menu();
assert.ok(
    slaMenu.slaFillLine.opts.bound.min > 0,
    `slaFillLine lower bound must be > 0, got ${slaMenu.slaFillLine.opts.bound.min}`
);

console.log('sla-hollow-infill tests passed');

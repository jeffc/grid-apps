// Run with: node --experimental-vm-modules test/laser-slice-order.mjs
// Verify inner-before-outer cutting (laser-04), numeric prepare progress (laser-09),
// reassigned ctOutClean including real nested Polygon/open-inner behavior (laser-10),
// and LASER-only ctOutStack-gated ctOutFilter (laser-11).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = { kiri_worker: { current: { mode: 'LASER' } } };
globalThis.THREE = {
    Vector3: class Vector3 {
        constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    },
};

let lastSliceGroups = [];
const cleanCalls = [];

function makePoly(name, areaVal, inner = [], { open = false } = {}) {
    return {
        name,
        open,
        inner,
        points: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }],
        bounds: { minx: 0, maxx: 1, miny: 0, maxy: 1 },
        area() { return areaVal; },
        isOpen() { return this.open; },
        setZ() { return this; },
        move() { return this; },
        // Match real Polygon.clone(deep): only copy nested inner polygons when deep is truthy.
        clone(deep) {
            const copiedInner = deep && this.inner
                ? this.inner.map(child => child.clone(true))
                : undefined;
            return makePoly(this.name, areaVal, copiedInner, { open: this.open });
        },
        clean() {
            cleanCalls.push(this.name);
            return makePoly(`${this.name}:cleaned`, areaVal, this.inner, { open: this.open });
        },
        flattenTo(out) { out.push(this); (this.inner || []).forEach(ip => ip.flattenTo(out)); },
    };
}

const laserWorkUrl = new URL('../src/kiri/mode/laser/init-work.js', import.meta.url);
const laserSource = await readFile(laserWorkUrl, 'utf8');
const mod = new vm.SourceTextModule(laserSource);
const mocks = {
    '../../../geo/base.js': { base: { util: { round: (n, d) => Number(n.toFixed(d)) } } },
    '../../app/pack.js': {
        Packer: class {
            pack(tiles) { tiles.forEach(tile => { tile.fit = { x: 0, y: 0 }; }); return { max: { w: 100, h: 100 } }; }
        },
    },
    '../../../geo/bounds.js': { newBounds: () => ({ minx: 0, maxx: 1, miny: 0, maxy: 1, merge() {}, update() {}, width() { return 1; }, height() { return 1; } }) },
    '../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z, clone() { return { ...this }; }, distTo2D() { return 0; } }) },
    '../../core/print.js': {
        newPrint: settings => ({
            settings,
            polyPrintPath(poly, pos, group) {
                group.push({ point: { x: 0, y: 0, z: 0, clone() { return { ...this }; } }, emit: 1, name: poly.name });
                return pos;
            },
        }),
    },
    '../../../geo/polygons.js': {
        polygons: {
            nest: groups => groups,
            setZ: () => {},
            offset: polys => polys,
            flatten: arr => arr.flatMap(poly => [poly, ...(poly.inner || [])]),
        },
    },
    '../../core/render.js': { render: { path: output => output } },
    '../../../geo/slicer.js': {
        slicer: {
            slice(points, opts) {
                const zValues = opts.zGen({ zMin: 0, zMax: 2, zIndexes: [0, 2] });
                return Promise.resolve({
                    slices: zValues.map(z => ({ z, lines: [], groups: lastSliceGroups })),
                });
            },
        },
    },
    '../../core/slice.js': {
        newSlice: z => ({
            z,
            addTops(tops) { this.tops = tops; return this; },
            output() { return { setLayer() { return { addPolys() {} }; } }; },
        }),
    },
    '../../../geo/polygon.js': { newPolygon: () => makePoly('new', 1) },
    '../../../load/obj.js': { encode: () => '' },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await mod.evaluate();
const { LASER, FUNC } = mod.namespace;
// Real generateDragKnifePath returns a new Polygon with no .inner array
FUNC.generateDragKnifePath = poly => makePoly(poly.name, poly.area(), [], { open: poly.open });

const baseWidget = () => ({
    track: { ignore: false },
    meta: { disabled: false },
    bounds: { max: { z: 2 } },
    getBoundingBox: () => ({ min: { z: 0 }, max: { z: 2 } }),
    getPoints: () => [],
});

// --- laser-10 + laser-11: ctOutClean reassigned (skips open paths), ctOutFilter gated on ctOutStack ---
cleanCalls.length = 0;
lastSliceGroups = [
    makePoly('big', 100),
    makePoly('small', 0.64),
    makePoly('openLine', 0.5, [], { open: true }),
];
const wSlice = baseWidget();
await new Promise(resolve => {
    LASER.slice(
        {
            mode: 'LASER',
            controller: { dark: false },
            process: { ctSliceSingle: true, ctSliceHeight: 1, ctOutClean: true, ctOutFilter: 1, ctOutStack: false },
        },
        wSlice,
        () => {},
        resolve
    );
});
assert.equal(wSlice.slices.length, 1, 'single-slice mode must emit 1 slice from zGen');
assert.equal(wSlice.slices[0].z, 1, 'single-slice z must match ctSliceHeight');
const names2D = wSlice.slices[0].tops.map(poly => poly.name);
assert.deepEqual(names2D, ['big:cleaned', 'small:cleaned', 'openLine'], 'ctOutClean applies only to closed polys and ctOutFilter does not run when ctOutStack=false');
assert.deepEqual(cleanCalls, ['big', 'small']);

// When mode=LASER and ctOutStack=true, ctOutFilter=1 filters shapes <= 1 mm^2
lastSliceGroups = [makePoly('big', 100), makePoly('small', 0.64)];
const wStack = baseWidget();
await new Promise(resolve => {
    LASER.slice(
        {
            mode: 'LASER',
            controller: { dark: false },
            process: { ctSliceSingle: true, ctSliceHeight: 1, ctOutClean: false, ctOutFilter: 1, ctOutStack: true },
        },
        wStack,
        () => {},
        resolve
    );
});
assert.deepEqual(wStack.slices[0].tops.map(poly => poly.name), ['big']);

// When mode=DRAG and ctOutStack=true, ctOutFilter must NOT filter polygons
lastSliceGroups = [makePoly('big', 100), makePoly('small', 0.64)];
const wDragFilter = baseWidget();
await new Promise(resolve => {
    LASER.slice(
        {
            mode: 'DRAG',
            controller: { dark: false },
            process: { ctSliceSingle: true, ctSliceHeight: 1, ctOutClean: false, ctOutFilter: 1, ctOutStack: true },
        },
        wDragFilter,
        () => {},
        resolve
    );
});
assert.deepEqual(wDragFilter.slices[0].tops.map(poly => poly.name), ['big', 'small'], 'DRAG must ignore ctOutStack when applying ctOutFilter');

// --- laser-10 real Polygon.clean(true) with nested open inner path and top-level open path ---
const moduleCache = new Map();
async function loadCachedModule(url) {
    const key = url.href;
    if (moduleCache.has(key)) return moduleCache.get(key);
    const source = await readFile(url, 'utf8');
    const realMod = new vm.SourceTextModule(source, { identifier: key });
    moduleCache.set(key, realMod);
    return realMod;
}
async function loadRealModule(url, overrides = {}) {
    const realMod = await loadCachedModule(url);
    await realMod.link(async (specifier, ref) => {
        if (specifier in overrides) {
            const cacheKey = `override:${specifier}`;
            if (moduleCache.has(cacheKey)) return moduleCache.get(cacheKey);
            const values = overrides[specifier];
            const syn = new vm.SyntheticModule(Object.keys(values), function () {
                for (const [exportKey, exportVal] of Object.entries(values)) {
                    this.setExport(exportKey, exportVal);
                }
            });
            moduleCache.set(cacheKey, syn);
            return syn;
        }
        return loadCachedModule(new URL(specifier, ref.identifier));
    });
    await realMod.evaluate();
    return realMod;
}

const realPolysMod = await loadRealModule(new URL('../src/geo/polygons.js', import.meta.url), {
    '../ext/earcut.js': { default: () => [] },
});
const realPolyMod = moduleCache.get(new URL('../src/geo/polygon.js', import.meta.url).href);
const { newPolygon: newRealPolygon } = realPolyMod.namespace;
const { polygons: realPolygons } = realPolysMod.namespace;

const realOuter = newRealPolygon()
    .add(0, 0, 0)
    .add(10, 0, 0) // collinear redundant midpoint removed by Polygon.clean(true)
    .add(20, 0, 0)
    .add(20, 20, 0)
    .add(0, 20, 0);
const realOpenHole = newRealPolygon()
    .add(4, 4, 0)
    .add(10, 4, 0)
    .add(16, 4, 0)
    .add(16, 12, 0)
    .setOpen();
realOuter.addInner(realOpenHole);
const realTopOpen = newRealPolygon()
    .add(30, 0, 0)
    .add(35, 0, 0) // collinear midpoint must remain because top-level open paths skip clean()
    .add(40, 0, 0)
    .setOpen();

let realSliceGroups = [];
const realLaserMod = new vm.SourceTextModule(laserSource, { identifier: `${laserWorkUrl.href}?real-clean` });
const realMocks = {
    '../../../geo/base.js': moduleCache.get(new URL('../src/geo/base.js', import.meta.url).href).namespace,
    '../../app/pack.js': mocks['../../app/pack.js'],
    '../../../geo/bounds.js': moduleCache.get(new URL('../src/geo/bounds.js', import.meta.url).href).namespace,
    '../../../geo/point.js': moduleCache.get(new URL('../src/geo/point.js', import.meta.url).href).namespace,
    '../../core/print.js': mocks['../../core/print.js'],
    '../../../geo/polygons.js': { polygons: realPolygons },
    '../../core/render.js': mocks['../../core/render.js'],
    '../../../geo/slicer.js': {
        slicer: {
            slice(points, opts) {
                const zValues = opts.zGen({ zMin: 0, zMax: 2, zIndexes: [0, 2] });
                return Promise.resolve({
                    slices: zValues.map(z => ({ z, lines: [], groups: realSliceGroups })),
                });
            },
        },
    },
    '../../core/slice.js': mocks['../../core/slice.js'],
    '../../../geo/polygon.js': realPolyMod.namespace,
    '../../../load/obj.js': mocks['../../../load/obj.js'],
};
await realLaserMod.link(specifier => {
    const values = realMocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await realLaserMod.evaluate();

realSliceGroups = [realOuter, realOpenHole, realTopOpen];
const wRealClean = baseWidget();
await new Promise(resolve => {
    realLaserMod.namespace.LASER.slice(
        {
            mode: 'LASER',
            controller: { dark: false },
            process: { ctSliceSingle: true, ctSliceHeight: 1.5, ctOutClean: true, ctOutFilter: 0, ctOutStack: false },
        },
        wRealClean,
        () => {},
        resolve
    );
});
const realTops = wRealClean.slices[0].tops;
assert.equal(realTops.length, 2, 'nested outer polygon and top-level open path must both be kept');
const cleanedOuter = realTops.find(poly => !poly.isOpen());
const untouchedTopOpen = realTops.find(poly => poly.isOpen());
assert.ok(cleanedOuter, 'cleaned outer polygon must remain closed');
assert.ok(untouchedTopOpen, 'top-level open path must remain open');
assert.equal(cleanedOuter.length, 4, 'Polygon.clean(true) must remove the redundant collinear vertex on outer contour');
assert.equal(untouchedTopOpen.length, 3, 'top-level open path must skip clean() and retain all 3 vertices');
assert.ok(cleanedOuter.inner && cleanedOuter.inner.length === 1, 'cleaned outer polygon must retain its nested inner path');
assert.equal(cleanedOuter.inner[0].isOpen(), true, 'nested open inner path must preserve open flag');
assert.deepEqual(
    { x: cleanedOuter.inner[0].points[0].x, y: cleanedOuter.inner[0].points[0].y },
    { x: 4, y: 4 },
    'nested open inner path must preserve its start point after clean(true)'
);
assert.equal(cleanedOuter.getZ(), 1.5, 'POLY.setZ must update outer Z after clean');
assert.equal(cleanedOuter.inner[0].getZ(), 1.5, 'POLY.setZ must update nested inner Z after clean');

// --- laser-04: ungrouped LASER cuts inner hole before outer contour ---
const washer = makePoly('outer', 1600, [makePoly('inner', 100)]);
const wUngrouped = { ...baseWidget(), slices: [{ z: 0, thick: 1, index: 0, offset: [washer] }] };
self.kiri_worker.current.mode = 'LASER';
const outLaser = await LASER.prepare([wUngrouped], {
    device: { bedWidth: 200, bedDepth: 200 },
    process: { ctOutGroup: false, ctOutMark: false, ctOutStack: false, ctOutMerged: false, ctSliceSingle: true, ctOriginCenter: true, ctOutLayer: false, ctOutTileSpacing: 1 },
}, () => {});
assert.deepEqual(outLaser[0].map(rec => rec.name), ['inner', 'outer'], 'ungrouped LASER must emit inner hole before outer');

// --- laser-04 + laser-09: DRAG nested inner-before-outer order & numeric prepare progress ---
const nested = makePoly('outer', 1600, [makePoly('hole', 400, [makePoly('island', 50)])]);
const wDrag = {
    ...baseWidget(),
    slices: [
        { z: 0, thick: 1, index: 0, offset: [nested] },
        { z: 1, thick: 1, index: 1, offset: [makePoly('s1', 100)] },
        { z: 2, thick: 1, index: 2, offset: [makePoly('s2', 100)] },
    ],
};
self.kiri_worker.current.mode = 'DRAG';
const progress = [];
const outDrag = await LASER.prepare([wDrag], {
    device: { bedWidth: 200, bedDepth: 200 },
    process: { ctOutGroup: true, ctOutMark: false, ctOutStack: false, ctOutMerged: false, ctSliceSingle: true, ctOriginCenter: true, ctOutLayer: false, ctOutTileSpacing: 1, ctOutKnifeTip: 2 },
}, (progressVal, msg) => { if (msg === 'prepare') progress.push(progressVal); });
assert.deepEqual(outDrag[0].map(rec => rec.name), ['island', 'hole', 'outer'], 'DRAG must flatten innermost contour first');
assert.equal(progress.length, 3, 'prepare phase must emit 3 progress callbacks');
assert.ok(progress.every(val => Number.isFinite(val)), `prepare progress must not be NaN: ${JSON.stringify(progress)}`);
assert.deepEqual(progress.map(val => Number(val.toFixed(3))), [0, 0.167, 0.333]);

console.log('laser-slice-order: all assertions passed');

// Run with: node --experimental-vm-modules test/fdm-belt-supports-bounds.mjs
// Verify belt slicePost support retention and empty-slice safety (fdm-14),
// manual painted support Z transform at non-45 angles (fdm-19),
// finalizeBeltBounds support-only and empty slice handling (fdm-20),
// and embossBeltPooch array-index/slope handling after anchor prepending (fdm-22).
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

function makePoint(x, y, z = 0) {
    return {
        x, y, z,
        rotate(rad) {
            const c = Math.cos(rad), s = Math.sin(rad);
            return makePoint(this.x * c - this.y * s, this.x * s + this.y * c, this.z);
        },
        clone() { return makePoint(this.x, this.y, this.z); },
    };
}

function makeBounds() {
    return {
        minx: 1e8, maxx: -1e8, miny: 1e8, maxy: -1e8,
        merge(b) {
            this.minx = Math.min(this.minx, b.minx);
            this.maxx = Math.max(this.maxx, b.maxx);
            this.miny = Math.min(this.miny, b.miny);
            this.maxy = Math.max(this.maxy, b.maxy);
        },
    };
}

function makePoly(pts = []) {
    return {
        points: pts,
        add(x, y, z) { this.points.push(makePoint(x, y, z)); return this; },
        setOpen() { return this; },
    };
}

// 1. Test belt.js (fdm-20 and fdm-22).
const beltSrc = await readFile(new URL('../src/kiri/mode/fdm/work/belt.js', import.meta.url), 'utf8');
const beltMod = new vm.SourceTextModule(beltSrc);
await beltMod.link(specifier => {
    const mocks = {
        '../../../../geo/bounds.js': { newBounds: makeBounds },
        '../../../../geo/point.js': { newPoint: makePoint },
        '../../../../geo/polygon.js': { newPolygon: makePoly },
        '../../../core/slice.js': { newSlice: z => ({ z, tops: [] }) },
        '../core/params.js': { getRangeParameters: p => p },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await beltMod.evaluate();
const { finalizeBeltBounds, embossBeltPooch } = beltMod.namespace;

// fdm-20: empty slices returns cleanly without throwing.
finalizeBeltBounds({ slices: [], widget: { belt: {} } });

// fdm-20: support-only first slice uses support poly.bounds.
const suppWidget = { belt: {} };
finalizeBeltBounds({
    slices: [{
        tops: [],
        supports: [{ bounds: { minx: -5, maxx: 5, miny: 3, maxy: 11 } }],
    }],
    widget: suppWidget,
});
assert.equal(suppWidget.belt.miny, -3);
assert.equal(suppWidget.belt.midy, 7);

// fdm-22: fake OffscreenCanvas producing a solid horizontal band; verify prepended anchors do not shift target slices.
function makePoochRun(anchorCount) {
    const w = 10, h = 10;
    const buf = new Uint32Array(w * h);
    for (let x = 0; x < w; x++) {
        for (let y = 2; y < 8; y++) buf[y * w + x] = 0xffffffff;
    }
    globalThis.self = {
        OffscreenCanvas: class {
            constructor() {}
            getContext() {
                return {
                    scale() {},
                    fillText() {},
                    getImageData: () => ({ data: { buffer: buf.buffer } }),
                };
            }
        },
    };
    const anchors = Array.from({ length: anchorCount }, (_, i) => ({
        index: -1, z: -0.2 * (anchorCount - i), belt: { anchor: true, touch: false }, topPolys: () => [],
    }));
    const rad = 30 * Math.PI / 180;
    const cosf = Math.cos(rad), sinf = Math.sin(rad), slope = cosf / sinf;
    const partSlices = Array.from({ length: 6 }, (_, i) => {
        const z = i * 0.5;
        const yEdge = slope * z - 2.0; // p0y = 2.0 -> height = 2.0 * sin(30) = 1.0
        const poly = { points: [makePoint(0, yEdge, z), makePoint(5, yEdge, z)] };
        return { index: i, z, belt: { touch: true }, topPolys: () => [poly] };
    });
    const slices = [...anchors, ...partSlices];
    embossBeltPooch({
        slices,
        widget: { belt: { slope, cosf, sinf, angle: 30 } },
        process: { pooch: { width: 5, height: 1.0, length: 5.0, text: 'A' } },
        lineWidth: 0.4,
        smin: 0,
    });
    return partSlices.map(s => (s.supports || []).length);
}
const origLog = console.log;
let withoutAnchors, withAnchors;
console.log = () => {};
try {
    withoutAnchors = makePoochRun(0);
    withAnchors = makePoochRun(3);
} finally {
    console.log = origLog;
}
assert.ok(withoutAnchors.some(c => c > 0), 'expected embossed support lines');
assert.deepEqual(withAnchors, withoutAnchors, 'prepended anchor slices must not shift pooch target slices');

// 2. Test slice.js (fdm-14 and fdm-19).
const sliceSrc = await readFile(new URL('../src/kiri/mode/fdm/work/slice.js', import.meta.url), 'utf8');
const sliceMod = new vm.SourceTextModule(sliceSrc);
const placedSupports = [];
await sliceMod.link(specifier => {
    const mocks = {
        './post.js': { layerProcessTop: () => {} },
        './fill.js': { fill: {}, fill_fixed: {} },
        './belt.js': { generateBeltAnchor: () => [], embossBeltPooch: () => {}, finalizeBeltBounds: () => {} },
        '../core/params.js': { getRangeParameters: p => p },
        '../../../../geo/point.js': { newPoint: makePoint },
        '../../../../geo/polygon.js': {
            newPolygon: () => ({
                centerCircle(pt) { placedSupports.push(pt); return this; },
                centerRectangle() { return this; },
                move() { return this; },
            }),
        },
        '../../../core/slice.js': {
            newSlice: z => ({
                z, index: 0, tops: [],
                addTops(tops) { this.tops = tops; return this; },
                topPolys: () => [], topInners: () => [], topShells: () => [], topFillOff: () => [],
                fingerprintSame: () => true,
                output() { return { setLayer() { return this; }, addPolys() { return this; }, addLines() { return this; }, addAreas() { return this; }, addLine() { return this; } }; },
            }),
        },
        '../../../../geo/polygons.js': {
            polygons: {
                subtract() {}, union: p => p, nest: () => [], fill: () => [], outer: p => p,
                expand: () => [], diff: () => [], fillArea: () => [], flatten: p => p, setZ: p => p,
                trimTo: p => p, offset: p => p,
            },
        },
        '../../../../geo/slicer.js': {
            sliceZ: () => ({}),
            slice: (_pts, opts) => {
                opts.zGen?.({ zMin: opts.zMin, zMax: opts.zMax, zIndexes: [] });
                return Promise.resolve({
                    slices: [
                        { z: 0.1, tops: [{}] },
                        { z: 0.3, tops: [{}] },
                        { z: 0.5, tops: [{}] },
                    ],
                });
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
await sliceMod.evaluate();

// fdm-14: empty widget slices don't throw; default extruder 0 counts with extruder 1; support extension slices survive while anchors are removed.
const wEmpty = { meta: { disabled: false }, anno: {}, track: { pos: { x: 0, y: 0 }, box: { w: 10, h: 10 } }, slices: [] };
const w0 = {
    meta: { disabled: false }, anno: {}, track: { pos: { x: 0, y: 0 }, box: { w: 10, h: 10 } },
    slices: [{ z: 0.1, index: -1, belt: { anchor: true } }, { z: 0.2, index: 0, belt: {} }],
};
const w1 = {
    meta: { disabled: false }, anno: { extruder: 1 }, track: { pos: { x: 10, y: 0 }, box: { w: 10, h: 10 } },
    slices: [
        { z: 0.1, index: -1, belt: { anchor: true } },
        { z: 0.15, index: -1, belt: {} }, // belt support extension slice
        { z: 0.2, index: 0, belt: {} },
    ],
};
globalThis.self = { kiri_worker: { minions: { concurrent: 0, setPoints() {}, subtract: () => Promise.resolve([]) }, cache: { wEmpty, w0, w1 } } };
sliceMod.namespace.slicePost({ bounds: { min: { x: 0, y: 0 } } }, () => {});
assert.equal(w0.slices.length, 2, 'first widget keeps its anchor');
assert.deepEqual(w1.slices.map(s => s.z), [0.15, 0.2], 'second widget strips anchor but keeps belt support extension slice');

// fdm-19: manual painted support Z component cancels lead offset cleanly at sliceAngle = 30, 45, 60 deg.
for (const angle of [30, 45, 60]) {
    placedSupports.length = 0;
    const rad = angle * Math.PI / 180;
    const lead = 10;
    const anchorLen = lead * Math.cos(rad);
    const widget = {
        id: 'wb',
        anno: { paint: [{ point: { x: 0, y: 0, z: 0.35 }, radius: 2 }] },
        belt: { angle, dy: -lead, slope: Math.cos(rad) / Math.sin(rad), anchor: { len: anchorLen } },
        track: { box: { w: 10, h: 10, d: 1 }, pos: { x: 0, y: 0, z: 0 } },
        getPoints: () => [],
        getBoundingBox: () => ({ min: { x: -5, y: -5, z: 0 }, max: { x: 5, y: 5, z: 1 }, dim: { x: 10, y: 10, z: 1 } }),
        slices: null,
    };
    const settings = {
        render: false,
        device: { bedBelt: true, extruders: [{ extNozzle: 0.4 }] },
        controller: { devel: false, healMesh: false, threaded: false, assembly: false },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, sliceMinHeight: 0, sliceAdaptive: false,
            sliceShells: 1, sliceTopLayers: 0, sliceBottomLayers: 0, sliceFillSparse: 0,
            sliceFillType: 'hex', sliceSupportType: 'manual', sliceSupportAngle: 45, sliceSupportDensity: 0,
            outputRaft: false, outputBrimCount: 0, outputPurgeTower: 0, firstLayerBeltLead: 0, ranges: [],
        },
    };
    await new Promise((resolve, reject) => {
        sliceMod.namespace.sliceOne(settings, widget, () => {}, err => {
            if (typeof err === 'string') reject(new Error(err));
            else resolve();
        });
    });
    // Expected rotated position for (y=0, z=0.35) with lead canceled: y = -0.35*sin(rad), z = 0.35*cos(rad).
    const expectedY = -0.35 * Math.sin(rad);
    const expectedZ = 0.35 * Math.cos(rad);
    assert.ok(placedSupports.length >= 1, `angle=${angle}: expected placed manual support circle`);
    assert.ok(Math.abs(placedSupports[0].y - expectedY) < 1e-6, `angle=${angle} y=${placedSupports[0].y} expected=${expectedY}`);
    assert.ok(Math.abs(placedSupports[0].z - expectedZ) < 1e-6, `angle=${angle} z=${placedSupports[0].z} expected=${expectedZ}`);
}

console.log('fdm-belt-supports-bounds: all checks passed');

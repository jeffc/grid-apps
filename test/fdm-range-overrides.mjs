// Run with: node --experimental-vm-modules test/fdm-range-overrides.mjs
// Verify FDM range overrides apply to bottom/top solid layers, sparse infill
// overlap/repeat/angle, support density/fill/outline (including zero-density
// guard against Infinity/NaN), post.js clip/fill offsets, and prepare.js
// per-slice sliceSupportOutline handling (fdm-13).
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
if (!Object.clone) {
    Object.clone = obj => structuredClone(obj);
}

const sparseCalls = [];
const supportFillCalls = [];
const postOffsets = [];
const clipCalls = [];

globalThis.self = {
    ClipperLib: {
        Clipper: class { AddPaths() {} Execute(_t, ctre) { ctre.m_AllPolys = []; return true; } },
        ClipType: { ctIntersection: 0 },
        PolyType: { ptSubject: 0, ptClip: 1 },
        PolyFillType: { pftNonZero: 0, pftEvenOdd: 1 },
        PolyTree: class { constructor() { this.m_AllPolys = []; } },
    },
    kiri_worker: {
        current: {},
        minions: { concurrent: 0, setPoints() {}, subtract: () => Promise.resolve([]) },
    },
};

const getRangeParameters = (process, index) => {
    if (index === undefined || index === null || index < 0) {
        return process;
    }
    const ranges = process.ranges;
    if (!(ranges && ranges.length)) {
        return process;
    }
    const params = Object.clone(process);
    for (const range of ranges) {
        if (index >= range.lo && index <= range.hi) {
            for (const [key, value] of Object.entries(range.fields)) {
                params[key] = value;
                params._range = true;
            }
        }
    }
    return params;
};

function makePoint(x, y, z = 0) {
    return {
        x, y, z,
        clone() { return makePoint(this.x, this.y, this.z); },
        setZ(val) { this.z = val; return this; },
        move(d) { this.x += d.x || 0; this.y += d.y || 0; this.z += d.z || 0; return this; },
        add(o) { return makePoint(this.x + (o.x || 0), this.y + (o.y || 0), this.z + (o.z || 0)); },
        sub(o) { return makePoint(this.x - (o.x || 0), this.y - (o.y || 0), this.z - (o.z || 0)); },
        distTo2D(o) { return Math.hypot(this.x - o.x, this.y - o.y); },
        distToSq2D(o) { return (this.x - o.x) ** 2 + (this.y - o.y) ** 2; },
        followTo(o) { return makePoint(o.x, o.y, o.z); },
        inPolygon() { return true; },
        toClipper() { return { X: this.x * 1000, Y: this.y * 1000 }; },
    };
}

class MockPolygon {
    constructor(points = []) {
        this.points = points.map(p => makePoint(p.x, p.y, p.z));
        this.open = false;
        this.bounds = {
            minx: 0, miny: 0, maxx: 10, maxy: 10,
            width() { return this.maxx - this.minx; },
            height() { return this.maxy - this.miny; },
        };
    }
    get length() { return this.points.length; }
    push(p) { this.points.push(p); return this; }
    first() { return this.points[0]; }
    getZ() { return this.points[0]?.z || 0; }
    clone() {
        const copy = new MockPolygon(this.points);
        copy.open = this.open;
        copy.bounds = { ...this.bounds };
        return copy;
    }
    simple() { return this; }
    setOpen() { this.open = true; return this; }
    setZ(z) {
        for (const p of this.points) p.z = z;
        return this;
    }
    move(delta) {
        for (const p of this.points) {
            p.x += delta.x || 0;
            p.y += delta.y || 0;
            p.z += delta.z || 0;
        }
        return this;
    }
    centerRectangle(pos, w, h) {
        const hw = w / 2, hh = h / 2;
        this.points = [
            makePoint(pos.x - hw, pos.y - hh, pos.z || 0),
            makePoint(pos.x + hw, pos.y - hh, pos.z || 0),
            makePoint(pos.x + hw, pos.y + hh, pos.z || 0),
            makePoint(pos.x - hw, pos.y + hh, pos.z || 0),
        ];
        this.bounds = {
            minx: pos.x - hw, miny: pos.y - hh, maxx: pos.x + hw, maxy: pos.y + hh,
            width() { return this.maxx - this.minx; },
            height() { return this.maxy - this.miny; },
        };
        return this;
    }
    area() { return 100; }
    perimeter() { return 40; }
    offset() { return [this.clone()]; }
    innerShells() { return []; }
    findClosestPointTo(pt) {
        const target = this.points[0] || makePoint(0, 0, 0);
        return { distance: target.distTo2D(pt), point: target };
    }
}

const dummyPoly = new MockPolygon().centerRectangle({ x: 5, y: 5, z: 0 }, 10, 10);

// 1. Verify slicerPostProcessor in post.js computes per-range fillOffset and clipOffset.
const postSrc = await readFile(new URL('../src/kiri/mode/fdm/work/post.js', import.meta.url), 'utf8');
const postMod = new vm.SourceTextModule(postSrc);
const mockSlicer = { slicePost: {} };
await postMod.link(specifier => {
    const mocks = {
        '../../../../ext/jspoly.js': {},
        '../../../../geo/base.js': { base: { config: {} } },
        '../../../../geo/polygon.js': { newPolygon: () => new MockPolygon(), Polygon: MockPolygon },
        '../../../../geo/polygons.js': {
            polygons: {
                nest: p => p,
                renest: p => p,
                flatten: p => p,
                offset: (polys, dist, opt) => {
                    if (opt && opt.outs) postOffsets.push(dist);
                    else if (typeof dist === 'number' && dist > 0) clipCalls.push(dist);
                    return polys;
                },
            },
            fillArea: () => [],
        },
        '../core/params.js': { getRangeParameters },
        '../../../../geo/slicer.js': { slicer: mockSlicer },
        '../../../../geo/point.js': { Point: class {} },
        '../../../../geo/slope.js': { Slope: class {} },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await postMod.evaluate();

const postData = { z: 0.4, groups: [dummyPoly] };
mockSlicer.slicePost.FDM(postData, {
    zIndexes: [0.2, 0.4],
    useAssembly: false,
    post_args: {
        lineWidth: 0.4,
        shellOffset: 0.4,
        fillOffset: 0.36,
        clipOffset: 0.7,
        vaseMode: false,
        process: {
            sliceShells: 1,
            sliceFillOverlap: 0.1,
            sliceSupportOffset: 0.5,
            ranges: [{ lo: 1, hi: 1, fields: { sliceFillOverlap: 0.5, sliceSupportOffset: 2.0 } }],
        },
    },
});
// Expect fillOff = -(0.4 * (1 - 0.5)) = -0.2 and clipOff = 2.0 + 0.2 = 2.2 on layer 1.
assert.ok(postOffsets.some(d => Math.abs((Array.isArray(d) ? d[0] : d) - (-0.2)) < 1e-6), `expected fill offset -0.2, got ${JSON.stringify(postOffsets)}`);
assert.ok(clipCalls.some(d => Math.abs(d - 2.2) < 1e-6), `expected clip offset 2.2, got ${JSON.stringify(clipCalls)}`);

// 2. Verify sliceOne() in slice.js honors bottom/top layers, sparse overlap/repeat/angle,
// support density (including 0 override without Infinity/NaN), legacy angle offset, and outline connection.
const sliceSrc = await readFile(new URL('../src/kiri/mode/fdm/work/slice.js', import.meta.url), 'utf8');
const sliceMod = new vm.SourceTextModule(sliceSrc);
const makeSupportPoly = z => new MockPolygon().centerRectangle({ x: 20, y: 5, z }, 6, 6);
await sliceMod.link(specifier => {
    const mocks = {
        './post.js': { layerProcessTop: () => {} },
        './fill.js': {
            fill: {
                linear: (target) => {
                    const opts = target.options();
                    sparseCalls.push({
                        index: target.zIndex(),
                        spacing: target.offset(),
                        repeat: target.repeat(),
                        angle: opts.process.sliceFillAngle,
                    });
                },
            },
            fill_fixed: {},
        },
        './belt.js': { generateBeltAnchor: () => [], embossBeltPooch: () => {}, finalizeBeltBounds: () => {} },
        '../core/params.js': { getRangeParameters },
        '../../../../geo/point.js': { newPoint: makePoint },
        '../../../../geo/polygon.js': { newPolygon: () => new MockPolygon() },
        '../../../core/slice.js': {
            newSlice: z => ({
                z, index: 0, tops: [], supports: null,
                addTops(tops) { this.tops = tops; return this; },
                topPolys: () => [], topInners: () => [], topShells: () => [], topFillOff: () => [],
                fingerprintSame: () => true,
                output() { return { setLayer() { return this; }, addPolys() { return this; }, addLines() { return this; }, addAreas() { return this; }, addLine() { return this; } }; },
            }),
        },
        '../../../../geo/polygons.js': {
            polygons: {
                subtract(_a, _b, out) { if (out) out.push(..._a); },
                union: p => (p.length ? [p[0]] : []),
                nest: () => [],
                fill: () => [],
                outer: p => p,
                expand: () => [],
                diff: () => [],
                offset: p => p,
                trimTo: p => p,
                fillArea: (polys, angle, spacing, output) => {
                    // layerMakeSolid passes output=null; supportPolyFill passes poly.fill array.
                    if (!output) {
                        return [];
                    }
                    const z = polys[0]?.getZ() ?? 0;
                    supportFillCalls.push({ z, angle, spacing });
                    // Emit two close parallel segments so connect_lines merges them when outline is false.
                    if (Number.isFinite(spacing)) {
                        output.push(
                            makePoint(18, 3, z), makePoint(22, 3, z),
                            makePoint(18, 4, z), makePoint(22, 4, z)
                        );
                    }
                    return output;
                },
                flatten: p => p,
                setZ: (p, z) => { p.forEach(poly => poly.setZ(z)); return p; },
                fingerprint: () => 'fp',
                fingerprintCompare: () => true,
                toClipper: () => [],
                fromClipperNode: n => n,
            },
        },
        '../../../../geo/slicer.js': {
            sliceZ: () => ({}),
            slice: (_pts, opts) => {
                const zs = opts.zGen({ zMin: opts.zMin, zMax: opts.zMax, zIndexes: [] });
                return Promise.resolve({
                    slices: zs.map(z => ({ z, tops: [{ poly: dummyPoly, fill_off: [dummyPoly], fill_lines: [], fill_sparse: [] }] })),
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

async function runSlice(processOverrides, ranges) {
    sparseCalls.length = 0;
    supportFillCalls.length = 0;
    const widget = {
        id: 'w1', anno: {},
        track: { box: { w: 10, h: 10, d: 2.5 }, pos: { x: 0, y: 0, z: 0 } },
        getPoints: () => [],
        getBoundingBox: () => ({ min: { x: -5, y: -5, z: 0 }, max: { x: 5, y: 5, z: 2.5 } }),
        computeShadowStack: async () => {},
        shadowAt: async z => (z >= 2.5 ? [] : [makeSupportPoly(z)]),
        slices: null,
    };
    const settings = {
        render: false,
        device: { bedBelt: false, extruders: [{ extNozzle: 0.4 }] },
        controller: { devel: false, healMesh: false, threaded: false, assembly: false },
        process: {
            sliceHeight: 0.5, firstSliceHeight: 0.5, sliceMinHeight: 0, sliceAdaptive: false,
            sliceShells: 1, sliceTopLayers: 3, sliceBottomLayers: 3,
            sliceFillSparse: 0.2, sliceFillType: 'linear', sliceFillRepeat: 1, sliceFillAngle: 45, sliceFillOverlap: 0.1,
            sliceSupportType: 'auto', sliceSupportAngle: 45, sliceSupportDensity: 0, sliceSupportGap: 0,
            sliceSupportOffset: 0.5, sliceSupportExtra: 0, sliceSupportFill: 45, sliceSupportOutline: true,
            outputRaft: false, outputBrimCount: 0, outputPurgeTower: 0,
            ranges,
            ...processOverrides,
        },
    };
    await new Promise((resolve, reject) => {
        sliceMod.namespace.sliceOne(settings, widget, () => {}, err => {
            if (typeof err === 'string') reject(new Error(err));
            else resolve();
        });
    });
    return widget;
}

// 2a. Global density 0, range enables density 0.25 on layer 0 (outline false, angle 30) and layer 2 (outline true, angle 60).
// Layer 0..2 override bottom layers to 0; layer 4 (top real slice of 5; slice.js appends 1 empty sentinel)
// overrides top layers to 0 while layer 3 stays solid under global sliceTopLayers=3 (3 > 6 - 3 - 1).
const wA = await runSlice(
    { sliceSupportDensity: 0 },
    [
        {
            lo: 0, hi: 2,
            fields: {
                sliceBottomLayers: 0,
                sliceFillOverlap: 0.5,
                sliceFillRepeat: 3,
                sliceFillAngle: 15,
            },
        },
        {
            lo: 0, hi: 0,
            fields: {
                sliceSupportDensity: 0.25,
                sliceSupportFill: 30,
                sliceSupportOutline: false,
            },
        },
        {
            lo: 2, hi: 2,
            fields: {
                sliceSupportDensity: 0.25,
                sliceSupportFill: 60,
                sliceSupportOutline: true,
            },
        },
        { lo: 4, hi: 4, fields: { sliceTopLayers: 0 } },
    ]
);
// PR-FDM-03 excludes the trailing empty sentinel slice (realCount = 5), so global sliceTopLayers=3
// covers layers 2..4 (with layer 4 overridden to 0) -> [false, false, true, true, false].
assert.deepEqual(
    [0, 1, 2, 3, 4].map(i => Boolean(wA.slices[i].isSolidLayer)),
    [false, false, true, true, false],
    'expected bottom/top layer range overrides to control solid layers'
);
const call0 = sparseCalls.find(c => c.index === 0);
assert.ok(
    call0 && Math.abs(call0.spacing - 0.2) < 1e-6 && call0.repeat === 3 && call0.angle === 15,
    `unexpected sparse call0: ${JSON.stringify(call0)}`
);
assert.equal(supportFillCalls.length, 2, `expected support fill only on layers 0 and 2, got ${JSON.stringify(supportFillCalls)}`);
const fill0 = supportFillCalls[0];
const fill2 = supportFillCalls[1];
assert.ok(Math.abs(fill0.spacing - 1.6) < 1e-6 && fill0.angle === 1030, `unexpected layer 0 support fill: ${JSON.stringify(fill0)}`);
assert.ok(Math.abs(fill2.spacing - 1.6) < 1e-6 && fill2.angle === 1060, `unexpected layer 2 support fill: ${JSON.stringify(fill2)}`);
// outline:false invokes connect_lines(), inserting a connecting segment (length 6) and reversing alternate lines.
assert.equal(wA.slices[0].supports[0].fill.length, 6, 'expected connect_lines to add a connecting segment when outline is false');
assert.equal(wA.slices[0].supports[0].fill[4].x, 22, 'expected connect_lines to reverse alternate segment when outline is false');
assert.equal(wA.slices[2].supports[0].fill.length, 4, 'expected raw unconnected segments when outline is true');
assert.equal(wA.slices[2].supports[0].fill[2].x, 18, 'expected raw segment order when outline is true');

// 2b. Global density 0.2 with range override sliceSupportDensity: 0 on layer 1 must skip layer 1
// and never pass Infinity or NaN spacing into fillArea().
const wB = await runSlice(
    { sliceSupportDensity: 0.2, sliceSupportFill: 45 },
    [{ lo: 1, hi: 1, fields: { sliceSupportDensity: 0 } }]
);
assert.ok(supportFillCalls.length > 0, 'expected non-overridden support layers to be filled');
assert.ok(
    supportFillCalls.every(c => Number.isFinite(c.spacing) && c.spacing > 0),
    `non-finite support fill spacing detected: ${JSON.stringify(supportFillCalls)}`
);
const layer1Z = wB.slices[1].z;
assert.ok(
    supportFillCalls.every(c => Math.abs(c.z - layer1Z) > 1e-6),
    `expected layer 1 (z=${layer1Z}) with sliceSupportDensity:0 to be skipped, got ${JSON.stringify(supportFillCalls)}`
);

// 3. Verify prepare.js honors per-slice slice.params.sliceSupportOutline: false over global true.
const prepareSrc = await readFile(new URL('../src/kiri/mode/fdm/work/prepare.js', import.meta.url), 'utf8');
const prepareMod = new vm.SourceTextModule(prepareSrc);
const supportTraceCalls = [];
let activeType = '';
const createPrint = settings => ({
    settings,
    output: [],
    tools: {},
    async ready() {},
    setType(t) { activeType = t; },
    setWidget() {},
    addPrintPoints(src, dst) { dst.push(...src); },
    addOutput(layer, point, emit, rate, tool) {
        const rec = { point, emit, rate, tool, type: activeType, set_retract() { this.retract = true; return this; } };
        layer.push(rec);
        return rec;
    },
    polyPrintPath(poly, start, layer, opts = {}) {
        if (activeType === 'support' && !opts.open) {
            supportTraceCalls.push({ z: poly.getZ(), tool: opts.tool });
        }
        for (const p of poly.points) this.addOutput(layer, p.clone(), 1, opts.rate, opts.tool);
        const last = poly.points[poly.points.length - 1] || start;
        last.layer_time = 1;
        return last;
    },
});
await prepareMod.link(specifier => {
    const mocks = {
        './init-work.js': { FDM: {} },
        '../../../../geo/base.js': { base: { config: {} }, util: { numOrDefault: (v, d) => v ?? d, orderClosest: pts => pts || [] } },
        '../../../../geo/paths.js': {
            poly2polyEmit: (polys, start, fn) => {
                let p = start;
                for (let i = 0; i < polys.length; i++) p = fn(polys[i], i, polys.length, p);
                return p;
            },
            tip2tipEmit: (_polys, start) => start,
        },
        '../../../../geo/bounds.js': { newBounds: () => ({ minx: 0, miny: 0, maxx: 0, maxy: 0, merge() {} }) },
        '../../../../geo/point.js': { newPoint: makePoint, Point: class {} },
        '../../../../geo/polygon.js': { newPolygon: () => new MockPolygon(), Polygon: MockPolygon },
        '../../../../geo/polygons.js': {
            polygons: {
                nest: p => p, setZ: p => p, union: p => p, expand: p => p,
                subtract() {}, offset: p => p, fill: () => [], outer: p => p,
            },
            fillArea: () => [],
        },
        '../../../core/print.js': { newPrint: createPrint },
        '../../../core/slice.js': {
            newSlice: z => ({
                z, tops: [], supports: null,
                findClosestPointTo(pt) {
                    const target = this.supports?.[0]?.first() || makePoint(0, 0, z);
                    return { distance: target.distTo2D(pt), point: target };
                },
            }),
        },
        '../../../core/widget.js': {
            newWidget: () => ({
                slices: [],
                track: { ignore: false, pos: { x: 0, y: 0, z: 0 }, box: { w: 4, h: 4, d: 1 } },
                meta: { disabled: false },
            }),
        },
        '../../../core/render.js': { render: { path: () => ({}) } },
        '../core/params.js': { getRangeParameters },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await prepareMod.evaluate();

function makePrepSlice(z, index, params) {
    const partPoly = new MockPolygon().centerRectangle({ x: 0, y: 0, z }, 4, 4);
    const supPoly = new MockPolygon().centerRectangle({ x: 10, y: 0, z }, 4, 4);
    return {
        z, index, height: 0.2, extruder: 0, params,
        tops: [{ poly: partPoly, shells: [], fill_sparse: [], fill_lines: [], thin_fill: [], simple: partPoly, innerShells() { return []; } }],
        supports: [supPoly],
        belt: null, prep: false,
        findClosestPointTo(pt) { return { distance: pt.distTo2D(makePoint(0, 0, z)), point: makePoint(0, 0, z) }; },
        topPolys: () => [partPoly], topPolysFlat: () => [], topShells: () => [], topInfill: () => [], topSimples: () => [partPoly],
    };
}
await prepareMod.namespace.fdm_prepare([
    {
        id: 'sup-w', mesh: {}, group: [], anno: { extruder: 0 }, belt: null,
        track: { ignore: false, pos: { x: 0, y: 0, z: 0 }, box: { w: 4, h: 4, d: 1 } },
        meta: { disabled: false },
        slices: [
            makePrepSlice(0.2, 0, { sliceSupportOutline: false }),
            makePrepSlice(0.4, 1, { sliceSupportOutline: true }),
        ],
    },
], {
    device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.4 }] },
    controller: { lineType: 'line' },
    bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 12, y: 2, z: 1 } },
    process: {
        sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60,
        outputSeekrate: 100, outputPurgeTower: 0, sliceSupportType: 'auto', sliceSupportNozzle: 0,
        sliceSupportOutline: true, outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
    },
}, () => {});
assert.ok(
    supportTraceCalls.every(c => Math.abs(c.z - 0.2) > 1e-6),
    `expected slice 0 with slice.params.sliceSupportOutline:false to skip support outline, got ${JSON.stringify(supportTraceCalls)}`
);
assert.ok(
    supportTraceCalls.some(c => Math.abs(c.z - 0.4) < 1e-6),
    `expected slice 1 with slice.params.sliceSupportOutline:true to emit support outline, got ${JSON.stringify(supportTraceCalls)}`
);

console.log('fdm-range-overrides: all checks passed');

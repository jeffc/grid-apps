// Run with: node --experimental-vm-modules test/fdm-time-and-adaptive-ext.mjs
// Verify adaptive thin-wall output passes extruder/tool (fdm-32) and export/prepare
// preserve print.total_time, sum layerout.print_time, and time retracts 1x each (fdm-34).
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

globalThis.self = {};
const exportSrc = await readFile(new URL('../src/kiri/mode/fdm/work/export.js', import.meta.url), 'utf8');
const exportMod = new vm.SourceTextModule(exportSrc);
await exportMod.link(specifier => {
    const mocks = {
        '../../../../geo/base.js': { base: { config: {} }, util: { round: (n, d) => Number(n.toFixed(d)) } },
        '../core/params.js': { getRangeParameters: p => p },
        './init-work.js': { FDM: { extrudeMM: (d, perMM, f) => d * perMM * f, extrudePerMM: () => 0.1 } },
        '../../../../moto/license.js': { version: 'test' },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected export import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await exportMod.evaluate();
const { fdm_export } = exportMod.namespace;

const pt = (x, y, z = 0.2) => ({ x, y, z, distTo2D: o => Math.hypot(x - o.x, y - o.y) });
function makePrint(totalTime, retractDist = 5, layerCount = 2) {
    const layers = Array.from({ length: layerCount }, (_, idx) => {
        const l = [
            { point: pt(0, 0, 0.2 * (idx + 1)), emit: 0, speed: 40 },
            { point: pt(10, 0, 0.2 * (idx + 1)), emit: 1, speed: 40, retract: idx === 0 },
        ];
        l.slice = { index: idx }; l.layer = idx; l.height = 0.2; l.z = 0.2 * (idx + 1); l.print_time = 60;
        return l;
    });
    return {
        widgets: [], output: layers, tools: { 0: true }, total_time: totalTime,
        constReplace: (line, subst) => line.replace(/\{(\w+)\}/g, (_, k) => subst[k]),
        settings: {
            bounds: { min: { x: 0, y: 0 }, max: { x: 10, y: 10 } },
            controller: {},
            device: {
                bedBelt: false, bedWidth: 200, bedDepth: 200, maxHeight: 200,
                extruders: [{ extOffsetX: 0, extOffsetY: 0, extNozzle: 0.4, extFilament: 1.75 }],
                gcodePre: [], gcodePost: [],
                gcodeLayer: [';; R={remain_time}'],
            },
            process: { outputSeekrate: 100, outputFeedrate: 40, sliceHeight: 0.2, outputRetractDist: retractDist, outputRetractSpeed: 10 },
            filter: { FDM: 'test' }, mode: 'FDM',
        },
    };
}

// fdm-34: two consecutive exports on the same print produce identical output and keep print.total_time unchanged.
const print = makePrint(120, 5);
const runOnce = p => {
    const chunks = [];
    fdm_export(p, c => chunks.push(c), () => {});
    return chunks.join('\n');
};
const first = runOnce(print);
const second = runOnce(print);
assert.equal(print.total_time, 120, 'export must not mutate print.total_time');
assert.match(first, /^;; R=2$/m);
assert.match(first, /^;; R=1$/m);
assert.equal(first.replace(/; .*(?:GMT|UTC).*\n/, ''), second.replace(/; .*(?:GMT|UTC).*\n/, ''));

// fdm-34: compare with retractDist=0 to isolate retract/unretract timing (0.5s each for 5mm @ 10mm/s).
const noRetract = runOnce(makePrint(120, 0));
const getTime = out => {
    const m = out.match(/; --- print time: ([\d.]+)s ---/);
    assert.ok(m, 'expected print time footer');
    return parseFloat(m[1]);
};
const retractCount = (first.match(/e-retract/g) || []).length;
const unretractCount = (first.match(/e-engage/g) || []).length;
const expectedDelta = (retractCount + unretractCount) * 0.5;
const actualDelta = getTime(first) - getTime(noRetract);
assert.ok(retractCount >= 1 && unretractCount >= 1, `expected retracts/unretracts, got ${retractCount}/${unretractCount}`);
assert.equal(actualDelta, expectedDelta, `expected retract delta ${expectedDelta}s for ${retractCount}+${unretractCount} moves, got ${actualDelta}s`);

// fdm-34: overrun remaining time must clamp to 0 across a third layer instead of emitting R=-1.
const overrunOut = runOnce(makePrint(30, 0, 3));
assert.match(overrunOut, /^;; R=0$/m, 'remain_time must clamp at 0 once layer print_time exceeds total_time');
assert.doesNotMatch(overrunOut, /^;; R=-/m, 'remain_time must never be negative');

// fdm-32 & fdm-34: execute src/kiri/mode/fdm/work/prepare.js via vm.SourceTextModule.
class MockPoint {
    constructor(x, y, z = 0) {
        this.x = x;
        this.y = y;
        this.z = z;
        this.index = 0;
        this.del = false;
    }
    clone() { return new MockPoint(this.x, this.y, this.z); }
    add(other) { return new MockPoint(this.x + (other.x || 0), this.y + (other.y || 0), this.z + (other.z || 0)); }
    sub(other) { return new MockPoint(this.x - (other.x || 0), this.y - (other.y || 0), this.z - (other.z || 0)); }
    distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); }
    distToSq2D(other) { return (this.x - other.x) ** 2 + (this.y - other.y) ** 2; }
    midPointTo(other) { return new MockPoint((this.x + other.x) / 2, (this.y + other.y) / 2, (this.z + other.z) / 2); }
    followTo(target, dist) {
        const total = this.distTo2D(target);
        if (!total) return this.clone();
        const frac = Math.min(1, dist / total);
        return new MockPoint(this.x + (target.x - this.x) * frac, this.y + (target.y - this.y) * frac, this.z);
    }
    inPolygon() { return true; }
}

function makePrepPoly(minx, miny, maxx, maxy, z = 0.2) {
    const pts = [
        new MockPoint(minx, miny, z),
        new MockPoint(maxx, miny, z),
        new MockPoint(maxx, maxy, z),
        new MockPoint(minx, maxy, z),
    ];
    return {
        points: pts,
        bounds: { minx, miny, maxx, maxy, center: () => new MockPoint((minx + maxx) / 2, (miny + maxy) / 2, z) },
        get length() { return this.points.length; },
        center() { return this.bounds.center(); },
        innerShells() { return []; },
        findClosestPointTo(point) { return { distance: pts[0].distTo2D(point), point: pts[0] }; },
        forEachSegment(fn) {
            for (let i = 0; i < pts.length; i++) fn(pts[i], pts[(i + 1) % pts.length]);
        },
        clone() { return makePrepPoly(minx, miny, maxx, maxy, z); },
        setZ(nz) { return makePrepPoly(minx, miny, maxx, maxy, nz); },
        setOpen() { return this; },
        centerRectangle(pos, width, height) {
            return makePrepPoly(pos.x - width / 2, pos.y - height / 2, pos.x + width / 2, pos.y + height / 2, pos.z || z);
        },
        area() { return (maxx - minx) * (maxy - miny); },
    };
}

let capturedPrint = null;
const prepOutputs = [];
function createMockPrint(settings) {
    capturedPrint = {
        settings,
        output: [],
        tools: {},
        total_time: 0,
        async ready() {},
        setType() {},
        setWidget() {},
        addPrintPoints(src, dst) { dst.push(...src); },
        addOutput(layer, point, emit, speed, tool) {
            const rec = {
                point, emit, speed, tool,
                set_retract() { this.retract = true; return this; },
            };
            layer.push(rec);
            prepOutputs.push(rec);
            return rec;
        },
        polyPrintPath(poly, _startPoint, layer, opts = {}) {
            const p0 = poly.points[0].clone();
            const p1 = poly.points[1].clone();
            const p2 = poly.points[2].clone();
            this.addOutput(layer, p0, 0, opts.rate || 40, opts.tool ?? 0);
            this.addOutput(layer, p1, 1, opts.rate || 40, opts.tool ?? 0);
            this.addOutput(layer, p2, 1, opts.rate || 40, opts.tool ?? 0);
            return p2;
        },
    };
    return capturedPrint;
}

globalThis.self = { kiri_worker: { current: {} } };
if (!Object.clone) {
    Object.clone = obj => structuredClone(obj);
}
const prepareSrc = await readFile(new URL('../src/kiri/mode/fdm/work/prepare.js', import.meta.url), 'utf8');
const prepareMod = new vm.SourceTextModule(prepareSrc);
const prepareMocks = {
    './init-work.js': { FDM: {} },
    '../../../../geo/base.js': {
        base: { config: {}, key: { SEGINT: 'segint' } },
        util: { numOrDefault: (v, d) => v ?? d, orderClosest: pts => pts || [], intersect: () => null },
    },
    '../../../../geo/paths.js': { poly2polyEmit: (_p, s) => s, tip2tipEmit: (_p, s) => s },
    '../../../../geo/bounds.js': { newBounds: () => ({ minx: 0, miny: 0, maxx: 0, maxy: 0, merge() {} }) },
    '../../../../geo/point.js': { newPoint: (x, y, z) => new MockPoint(x, y, z), Point: MockPoint },
    '../../../../geo/polygon.js': { newPolygon: () => makePrepPoly(-1, -1, 1, 1), Polygon: class {} },
    '../../../../geo/polygons.js': {
        polygons: { nest: p => p, setZ: p => p, union: p => p, expand: p => p, subtract() {}, offset: p => p, fill: () => [], outer: p => p },
        fillArea: () => [],
    },
    '../../../core/print.js': { newPrint: createMockPrint },
    '../../../core/slice.js': { newSlice: z => ({ z, tops: [] }) },
    '../../../core/widget.js': { newWidget: () => ({ slices: [] }) },
    '../../../core/render.js': { render: { path: () => ({}) } },
    '../core/params.js': { getRangeParameters: p => p },
};
await prepareMod.link(specifier => {
    const values = prepareMocks[specifier];
    assert.ok(values, `unexpected prepare import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await prepareMod.evaluate();
const { fdm_prepare } = prepareMod.namespace;

const adaptivePoly = makePrepPoly(0, 0, 10, 10, 0.2);
const shellPoly = makePrepPoly(20, 0, 40, 10, 0.2);
const widgetAdaptive = {
    id: 'w_adaptive', mesh: {}, group: [], anno: { extruder: 1 },
    track: { ignore: false, pos: { x: 0, y: 0, z: 0 }, box: { w: 10, h: 10, d: 0.2 } },
    meta: { disabled: false },
    slices: [{
        z: 0.2, index: 0, height: 0.2, extruder: 1,
        tops: [{
            poly: adaptivePoly,
            shells: [],
            // Three points give the second emitted segment a non-zero dst so flowrate damping runs.
            thin_wall: [[{ x: 0, y: 0, r: 0.2 }, { x: 10, y: 0, r: 0.2 }, { x: 20, y: 0, r: 0.2 }]],
            thin_sort: [1],
            fill_lines: [], fill_sparse: [], thin_fill: [], simple: adaptivePoly, innerShells: () => [],
        }],
        findClosestPointTo: () => ({ distance: 0, point: new MockPoint(0, 0, 0.2) }),
        topPolys: () => [adaptivePoly], topShells: () => [], topInfill: () => [], topSimples: () => [adaptivePoly],
        topPolysFlat: () => [], topRouteFlat: () => [],
    }],
};
const widgetShell = {
    id: 'w_shell', mesh: {}, group: [], anno: { extruder: 0 },
    track: { ignore: false, pos: { x: 0, y: 0, z: 0 }, box: { w: 20, h: 10, d: 0.2 } },
    meta: { disabled: false },
    slices: [{
        z: 0.2, index: 0, height: 0.2, extruder: 0,
        tops: [{
            poly: shellPoly, shells: [shellPoly],
            fill_lines: [], fill_sparse: [], thin_fill: [], simple: shellPoly, innerShells: () => [],
        }],
        findClosestPointTo: () => ({ distance: 0, point: new MockPoint(20, 0, 0.2) }),
        topPolys: () => [shellPoly], topShells: () => [shellPoly], topInfill: () => [], topSimples: () => [shellPoly],
        topPolysFlat: () => [], topRouteFlat: () => [],
    }],
};

await fdm_prepare([widgetAdaptive, widgetShell], {
    device: {
        bedBelt: false, bedWidth: 200, bedDepth: 200,
        extruders: [{ extNozzle: 0.4 }, { extNozzle: 0.8 }],
    },
    controller: { lineType: 'line' },
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 40, y: 10, z: 0.2 } },
    process: {
        sliceHeight: 0.2, firstSliceHeight: 0.2,
        // Use 50 mm/s on first layer so nozzle 1 (0.8 mm * 0.2 mm * 50 = 8 mm^3/s) damps to 25 mm/s at max flow 4.
        firstLayerRate: 50, outputFeedrate: 50, outputSeekrate: 100, outputMaxFlowrate: 4,
        outputShellMult: 1, outputRetractWipe: 0, outputRetractDist: 1, outputPurgeTower: 0,
        sliceSupportType: 'disabled', sliceSupportNozzle: 0, outputRaft: false, outputBrimCount: 0,
        outputDraftShield: false, ranges: [],
    },
}, () => {});

// fdm-32: adaptive wall travel and extrude outputs carry tool 1 and undergo max-flowrate damping for nozzle 1.
const adaptiveTravel = prepOutputs.find(rec => rec.point.x === 0 && rec.point.y === 0 && rec.emit === 0);
const adaptiveExtrude = prepOutputs.find(rec => rec.point.x === 20 && rec.point.y === 0 && rec.emit > 0);
assert.ok(adaptiveTravel && adaptiveExtrude, 'expected adaptive wall travel and extrude outputs');
assert.equal(adaptiveTravel.tool, 1, 'adaptive wall travel move must preserve extruder 1');
assert.equal(adaptiveExtrude.tool, 1, 'adaptive wall extrude move must preserve extruder 1');
assert.ok(Math.abs(adaptiveExtrude.speed - 25) < 1e-6, `expected nozzle-1 flowrate damping to 25 mm/s, got ${adaptiveExtrude.speed}`);

// fdm-34: layerout.print_time sums both widgets on the same Z layer (0.2s adaptive wall + 0.2s shell = 0.4s).
assert.equal(capturedPrint.output.length, 1, 'both widgets share one Z layer');
assert.ok(Math.abs(capturedPrint.output[0].print_time - capturedPrint.total_time) < 1e-6,
    `layerout.print_time (${capturedPrint.output[0].print_time}) must equal summed print.total_time (${capturedPrint.total_time})`);
assert.ok(Math.abs(capturedPrint.output[0].print_time - 0.4) < 1e-6,
    `expected combined multi-widget layer print_time 0.4s, got ${capturedPrint.output[0].print_time}`);

console.log('fdm-time-and-adaptive-ext: all checks passed');

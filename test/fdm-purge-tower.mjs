// Run with: node --experimental-vm-modules test/fdm-purge-tower.mjs
// Verify belt negative-Z purge tower scaling (no div-by-zero, nozzle-diameter width clamp,
// and restored layout), 0-based tower block positioning, support nozzle gating (disabled
// and enabled supports), no layer-0 pre-change purge, and raft outputRaftSpacing Z offset.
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

const source = await readFile(new URL('../src/kiri/mode/fdm/work/prepare.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);

function makePoint(x, y, z = 0) {
    return {
        x, y, z,
        clone() { return makePoint(this.x, this.y, this.z); },
        setZ(z) { this.z = z; return this; },
        move(d) { this.x += d.x || 0; this.y += d.y || 0; this.z += d.z || 0; return this; },
        add(o) { return makePoint(this.x + (o.x || 0), this.y + (o.y || 0), this.z + (o.z || 0)); },
        sub(o) { return makePoint(this.x - (o.x || 0), this.y - (o.y || 0), this.z - (o.z || 0)); },
        distTo2D(o) { return Math.hypot(this.x - o.x, this.y - o.y); },
        distToSq2D(o) { return (this.x - o.x) ** 2 + (this.y - o.y) ** 2; },
        followTo(o) { return makePoint(o.x, o.y, o.z); },
        inPolygon() { return true; },
    };
}

class MockPolygon {
    constructor(points = []) {
        this.points = points.map(p => makePoint(p.x, p.y, p.z));
        this.open = false;
        this.bounds = { minx: -2, miny: -2, maxx: 2, maxy: 2 };
    }
    get length() { return this.points.length; }
    push(p) { this.points.push(p); return this; }
    first() { return this.points[0]; }
    getZ() { return this.points[0]?.z || 0; }
    offset() { return [this.clone()]; }
    innerShells() { return []; }
    findClosestPointTo(pt) {
        const target = this.points[0] || makePoint(0, 0, 0);
        return { distance: target.distTo2D(pt), point: target };
    }
    setOpen() { this.open = true; return this; }
    centerRectangle(pos, w, h) {
        const hw = w / 2, hh = h / 2;
        this.points = [
            makePoint(pos.x - hw, pos.y - hh, pos.z || 0),
            makePoint(pos.x + hw, pos.y - hh, pos.z || 0),
            makePoint(pos.x + hw, pos.y + hh, pos.z || 0),
            makePoint(pos.x - hw, pos.y + hh, pos.z || 0),
        ];
        return this;
    }
    clone() {
        const c = new MockPolygon(this.points);
        c.open = this.open;
        return c;
    }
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
    area() {
        if (this.points.length < 3) return 0;
        let sum = 0;
        for (let i = 0; i < this.points.length; i++) {
            const a = this.points[i];
            const b = this.points[(i + 1) % this.points.length];
            sum += a.x * b.y - b.x * a.y;
        }
        return Math.abs(sum) / 2;
    }
}

function makePolygon(points = []) {
    return new MockPolygon(points);
}

let currentType = '';
const purgeEvents = [];
const allEvents = [];
const consoleLogs = [];

function createPrint(settings) {
    return {
        settings,
        output: [],
        tools: {},
        async ready() {},
        setType(t) { currentType = t; },
        setWidget() {},
        addPrintPoints(src, dst) { dst.push(...src); },
        addOutput(layer, point, emit, rate, tool) {
            const rec = { point, emit, rate, tool, type: currentType, set_retract() { this.retract = true; return this; } };
            layer.push(rec);
            allEvents.push({ type: currentType, tool, z: point.z });
            return rec;
        },
        polyPrintPath(poly, start, layer, opts = {}) {
            if (currentType === 'purge tower') {
                purgeEvents.push({
                    tool: opts.tool,
                    rate: opts.rate,
                    open: opts.open,
                    extrude: opts.extrude,
                    points: poly.points.map(p => ({ x: p.x, y: p.y, z: p.z })),
                });
            }
            for (const p of poly.points) {
                this.addOutput(layer, p.clone(), opts.extrude === 0 ? 0 : 1, opts.rate, opts.tool);
            }
            const last = poly.points[poly.points.length - 1] || start;
            last.layer_time = 1;
            return last;
        },
    };
}

const mocks = {
    './init-work.js': { FDM: {} },
    '../../../../geo/base.js': { base: { config: {} }, util: { numOrDefault: (v, d) => v ?? d, orderClosest: (pts) => pts || [] } },
    '../../../../geo/paths.js': {
        poly2polyEmit: (polys, start, fn) => {
            let p = start;
            for (let i = 0; i < polys.length; i++) p = fn(polys[i], i, polys.length, p);
            return p;
        },
        tip2tipEmit: (polys, start, fn) => start,
    },
    '../../../../geo/bounds.js': {
        newBounds: () => ({ minx: 0, miny: 0, maxx: 0, maxy: 0, merge() {} }),
    },
    '../../../../geo/point.js': { newPoint: makePoint, Point: class {} },
    '../../../../geo/polygon.js': { newPolygon: makePolygon, Polygon: MockPolygon },
    '../../../../geo/polygons.js': {
        polygons: {
            nest: p => p,
            setZ: (p, z) => p,
            union: p => p,
            expand: (p) => p,
            subtract() {},
            offset: (p) => p,
            fill: () => [],
            outer: p => p,
        },
        fillArea: (polys) => {
            if (!polys.length || polys[0].points.length < 4) return [];
            const [p0, , p2] = polys[0].points;
            if (p2.x <= p0.x || p2.y <= p0.y) return [];
            const ym = (p0.y + p2.y) / 2;
            return [makePoint(p0.x, ym, 0), makePoint(p2.x, ym, 0)];
        },
    },
    '../../../core/print.js': { newPrint: createPrint },
    '../../../core/slice.js': {
        newSlice: z => ({
            z,
            tops: [],
            supports: null,
            addTop(poly) {
                const top = { poly, simple: poly, shells: [], fill_lines: [], fill_sparse: [], thin_fill: [], innerShells() { return []; } };
                this.tops.push(top);
                return top;
            },
            findClosestPointTo(pt) {
                const poly = this.tops[0]?.poly || this.supports?.[0];
                const target = poly?.first() || makePoint(0, 0, z);
                return { distance: target.distTo2D(pt), point: target };
            },
            topShells() { return []; },
            topPolys() { return this.tops.map(t => t.poly); },
            topPolysFlat() { return []; },
            topInfill() { return []; },
            topSimples() { return this.tops.map(t => t.simple); },
        }),
    },
    '../../../core/widget.js': {
        newWidget: () => ({
            slices: [],
            track: { ignore: false, pos: { x: 0, y: 0, z: 0 }, box: { w: 0, h: 0, d: 0 } },
            meta: { disabled: false },
        }),
    },
    '../../../core/render.js': { render: { path: () => ({}) } },
    '../core/params.js': { getRangeParameters: p => p },
};

await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await module.evaluate();

const { fdm_prepare } = module.namespace;

const origLog = console.log;
console.log = (...args) => consoleLogs.push(args);

function makeSlice(z, index, extruder, x, y = 0, height = 0.2, supports = null) {
    const poly = makePolygon().centerRectangle({ x, y, z }, 4, 4);
    const top = { poly, shells: [poly], fill_sparse: [], fill_lines: [], thin_fill: [], simple: poly, innerShells() { return []; } };
    return {
        z, index, height, extruder,
        tops: [top],
        supports,
        belt: null,
        prep: false,
        findClosestPointTo(pt) {
            const center = makePoint(x, y, z);
            return { distance: center.distTo2D(pt), point: center };
        },
        topPolys: () => [poly],
        topPolysFlat: () => [],
        topShells: () => [poly],
        topInfill: () => [],
        topSimples: () => [poly],
    };
}

function makeWidget(id, extruder, slices, belt = null) {
    return {
        id,
        mesh: {},
        group: [],
        anno: { extruder },
        track: { ignore: false, pos: { x: 0, y: 0, z: 0 }, box: { w: 4, h: 4, d: 1 } },
        meta: { disabled: false },
        belt,
        slices,
    };
}

function resetEvents() {
    purgeEvents.length = 0;
    allEvents.length = 0;
    consoleLogs.length = 0;
}

try {
    globalThis.self = { kiri_worker: { current: {} } };
    const beltInfo = { xpos: 0, ypos: 0, cosf: 1, sinf: 0 };

    // Test 1a: fdm-03 belt negative-Z purge tower at z === zmin (scale === 0) with extIndex = 2
    // clamps block width to device.extruders[2].extNozzle (0.6mm), not shadowed extruder index (2mm),
    // and restores full 10mm layout for z >= 0.
    resetEvents();
    const w0 = makeWidget('b0', 0, [
        makeSlice(-0.6, -3, 0, 0),
        makeSlice(-0.3, -2, 0, 0),
        makeSlice(0.2, 0, 0, 0),
    ], beltInfo);
    const w2 = makeWidget('b2', 2, [
        makeSlice(-0.6, -3, 2, 10),
        makeSlice(-0.3, -2, 2, 10),
        makeSlice(0.2, 0, 2, 10),
    ], beltInfo);
    await fdm_prepare([w0, w2], {
        device: {
            bedBelt: true, bedWidth: 200, bedDepth: 200,
            extruders: [{ extNozzle: 0.4 }, { extNozzle: 0.4 }, { extNozzle: 0.6 }],
        },
        controller: { lineType: 'line' },
        bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 12, y: 2, z: 1 } },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60,
            outputSeekrate: 100, outputPurgeTower: 100, sliceSupportType: 'disabled', sliceSupportNozzle: 0,
            outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
        },
    }, () => {});
    assert.ok(purgeEvents.length > 0, 'expected belt purge events');
    for (const ev of purgeEvents) {
        assert.ok(Number.isFinite(ev.rate), `non-finite rate: ${ev.rate}`);
        for (const p of ev.points) {
            assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z), `non-finite point: ${JSON.stringify(p)}`);
        }
    }
    const zminExt2Outlines = purgeEvents.filter(ev => !ev.open && ev.tool === 2 && ev.points.every(p => Math.abs(p.z - (-0.6)) < 1e-6));
    assert.ok(zminExt2Outlines.length > 0, 'expected z=-0.6 belt purge block for extIndex=2');
    const zminExt2Ys = zminExt2Outlines[0].points.map(p => p.y);
    const zminExt2Width = Math.max(...zminExt2Ys) - Math.min(...zminExt2Ys);
    assert.ok(Math.abs(zminExt2Width - 0.6) < 1e-6, `expected 0.6mm nozzle-clamped block width at z===zmin for extIndex=2, got ${zminExt2Width}`);

    const layer0BeltOutlines = purgeEvents.filter(ev => !ev.open && ev.points.every(p => Math.abs(p.z - 0.2) < 1e-6));
    assert.ok(layer0BeltOutlines.length > 0, 'expected z=0.2 belt purge block');
    const ys = layer0BeltOutlines[0].points.map(p => p.y);
    const heightAtZ0 = Math.max(...ys) - Math.min(...ys);
    assert.ok(Math.abs(heightAtZ0 - 10) < 1e-6, `expected full 10mm tower block at z=0.2, got ${heightAtZ0}`);

    // Test 1b: fdm-03 belt negative-Z purge tower at z === zmin (scale === 0) with extIndex = 0
    // clamps block width to device.extruders[0].extNozzle (0.4mm), not 0mm.
    // Place ext 2 at origin so its 0*10000 distance still beats ext 0 at x=10, making ext 2 print first.
    resetEvents();
    const b2First = makeWidget('b2-first', 2, [
        makeSlice(-0.6, -3, 2, 0),
        makeSlice(0.2, 0, 2, 0),
    ], beltInfo);
    const b0Second = makeWidget('b0-second', 0, [
        makeSlice(-0.6, -3, 0, 10),
        makeSlice(0.2, 0, 0, 10),
    ], beltInfo);
    await fdm_prepare([b2First, b0Second], {
        device: {
            bedBelt: true, bedWidth: 200, bedDepth: 200,
            extruders: [{ extNozzle: 0.4 }, { extNozzle: 0.4 }, { extNozzle: 0.6 }],
        },
        controller: { lineType: 'line' },
        bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 12, y: 2, z: 1 } },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60,
            outputSeekrate: 100, outputPurgeTower: 100, sliceSupportType: 'disabled', sliceSupportNozzle: 0,
            outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
        },
    }, () => {});
    const zminExt0Outlines = purgeEvents.filter(ev => !ev.open && ev.tool === 0 && ev.points.every(p => Math.abs(p.z - (-0.6)) < 1e-6));
    assert.ok(zminExt0Outlines.length > 0, 'expected z=-0.6 belt purge block for extIndex=0');
    const zminExt0Ys = zminExt0Outlines[0].points.map(p => p.y);
    const zminExt0Width = Math.max(...zminExt0Ys) - Math.min(...zminExt0Ys);
    assert.ok(Math.abs(zminExt0Width - 0.4) < 1e-6, `expected 0.4mm nozzle-clamped block width at z===zmin for extIndex=0, got ${zminExt0Width}`);

    // Test 1c: fdm-03 process.sliceLineWidth takes precedence over per-extruder extNozzle at z === zmin.
    resetEvents();
    await fdm_prepare([
        makeWidget('lw0', 0, [makeSlice(-0.6, -3, 0, 0), makeSlice(0.2, 0, 0, 0)], beltInfo),
        makeWidget('lw2', 2, [makeSlice(-0.6, -3, 2, 10), makeSlice(0.2, 0, 2, 10)], beltInfo),
    ], {
        device: {
            bedBelt: true, bedWidth: 200, bedDepth: 200,
            extruders: [{ extNozzle: 0.4 }, { extNozzle: 0.4 }, { extNozzle: 0.6 }],
        },
        controller: { lineType: 'line' },
        bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 12, y: 2, z: 1 } },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, sliceLineWidth: 0.45, firstLayerRate: 20, outputFeedrate: 60,
            outputSeekrate: 100, outputPurgeTower: 100, sliceSupportType: 'disabled', sliceSupportNozzle: 0,
            outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
        },
    }, () => {});
    const zminLwOutlines = purgeEvents.filter(ev => !ev.open && ev.tool === 2 && ev.points.every(p => Math.abs(p.z - (-0.6)) < 1e-6));
    assert.ok(zminLwOutlines.length > 0, 'expected z=-0.6 belt purge block with sliceLineWidth');
    const zminLwYs = zminLwOutlines[0].points.map(p => p.y);
    const zminLwWidth = Math.max(...zminLwYs) - Math.min(...zminLwYs);
    assert.ok(Math.abs(zminLwWidth - 0.45) < 1e-6, `expected 0.45mm sliceLineWidth clamp at z===zmin, got ${zminLwWidth}`);

    // Test 2: fdm-25 non-contiguous extruders (0 and 2) center the single block at blokpos with no layer-0 exhaustion.
    resetEvents();
    await fdm_prepare([
        makeWidget('e0', 0, [makeSlice(0.2, 0, 0, 0), makeSlice(0.4, 1, 0, 0)]),
        makeWidget('e2', 2, [makeSlice(0.2, 0, 2, 10), makeSlice(0.4, 1, 2, 10)]),
    ], {
        device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.4 }, { extNozzle: 0.4 }, { extNozzle: 0.4 }] },
        controller: { lineType: 'line' },
        bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 12, y: 2, z: 1 } },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60,
            outputSeekrate: 100, outputPurgeTower: 100, sliceSupportType: 'disabled', sliceSupportNozzle: 0,
            outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
        },
    }, () => {});
    const noTowerLogs = consoleLogs.filter(args => args[0] && 'no_purge_tower_for' in args[0]);
    assert.equal(noTowerLogs.length, 0, `unexpected no_purge_tower_for logs: ${JSON.stringify(noTowerLogs)}`);
    const tool2Outlines = purgeEvents.filter(ev => !ev.open && ev.points.every(p => Math.abs(p.z - 0.2) < 1e-6));
    assert.ok(tool2Outlines.length > 0);
    const centerY = (Math.min(...tool2Outlines[0].points.map(p => p.y)) + Math.max(...tool2Outlines[0].points.map(p => p.y))) / 2;
    // mkblok places blokpos.y at mp - ts/2 + step/2 = 0.2 for gap=0.4; with blockIndex=0 it must not shift by 2*step (21.0)
    assert.ok(Math.abs(centerY - 0.2) < 1e-6, `expected single tower block at blokpos.y (0.2), got ${centerY}`);

    // Test 3a: fdm-25 disabled supports on a valid 2-extruder device with outputPurgeTower > 0
    // do not allocate the unused support nozzle as an active extruder or emit purge blocks.
    resetEvents();
    await fdm_prepare([
        makeWidget('s0-disabled', 0, [makeSlice(0.2, 0, 0, 0)]),
    ], {
        device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.4 }, { extNozzle: 0.4 }] },
        controller: { lineType: 'line' },
        bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 2, y: 2, z: 1 } },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60,
            outputSeekrate: 100, outputPurgeTower: 100, sliceSupportType: 'disabled', sliceSupportNozzle: 1,
            outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
        },
    }, () => {});
    assert.equal(purgeEvents.length, 0, 'expected no purge tower when supports are disabled');
    assert.equal(self.kiri_worker.current.print.extruders[1], undefined, 'unused support nozzle must not be registered');

    // Test 3b: fdm-25 disabled supports with out-of-range sliceSupportNozzle do not throw.
    resetEvents();
    await fdm_prepare([
        makeWidget('s0-oob', 0, [makeSlice(0.2, 0, 0, 0)]),
    ], {
        device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.4 }] },
        controller: { lineType: 'line' },
        bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 2, y: 2, z: 1 } },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60,
            outputSeekrate: 100, outputPurgeTower: 100, sliceSupportType: 'disabled', sliceSupportNozzle: 1,
            outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
        },
    }, () => {});
    assert.equal(purgeEvents.length, 0);

    // Test 3c: fdm-25 enabled supports with non-empty slice.supports allocate sliceSupportNozzle
    // and emit a purge block when switching to the support extruder.
    resetEvents();
    const supportPoly = makePolygon().centerRectangle({ x: 8, y: 0, z: 0.2 }, 3, 3);
    await fdm_prepare([
        makeWidget('s0-enabled', 0, [makeSlice(0.2, 0, 0, 0, 0, 0.2, [supportPoly])]),
    ], {
        device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.4 }, { extNozzle: 0.4 }] },
        controller: { lineType: 'line' },
        bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 10, y: 2, z: 1 } },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60,
            outputSeekrate: 100, outputPurgeTower: 100, sliceSupportType: 'auto', sliceSupportNozzle: 1,
            outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
        },
    }, () => {});
    assert.ok(self.kiri_worker.current.print.extruders[1], 'enabled supports must register sliceSupportNozzle');
    assert.ok(purgeEvents.some(ev => !ev.open && ev.tool === 1), 'expected purge block for support extruder 1');

    // Test 4: fdm-25 raft Z offset (4 raft layers + outputRaftSpacing) is included in purge tower Z coordinates.
    resetEvents();
    await fdm_prepare([
        makeWidget('r0', 0, [makeSlice(0.2, 0, 0, 0)]),
        makeWidget('r1', 1, [makeSlice(0.2, 0, 1, 10)]),
    ], {
        device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.4 }, { extNozzle: 0.4 }] },
        controller: { lineType: 'line' },
        bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 12, y: 2, z: 1 } },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60,
            outputSeekrate: 100, outputPurgeTower: 100, sliceSupportType: 'disabled', sliceSupportNozzle: 0,
            outputRaft: true, outputRaftSpacing: 0.2, outputBrimCount: 0, outputDraftShield: false, ranges: [],
        },
    }, () => {});
    assert.ok(purgeEvents.length > 0, 'expected raft purge events');
    // 4 raft layers total 3 * nozzle (1.2mm) plus outputRaftSpacing (0.2mm) => offset.z = 1.4, layer.z = 1.6
    assert.ok(
        purgeEvents.every(ev => ev.points.every(p => Math.abs(p.z - 1.6) < 1e-6)),
        `expected purge Z = 1.6 (slice 0.2 + raft 1.2 + spacing 0.2), got ${JSON.stringify(purgeEvents[0].points[0])}`
    );

    // Test 5: fdm-25 starting a print on extruder > 0 skips layer-0 pre-slice purge (lastOut is falsy).
    resetEvents();
    await fdm_prepare([
        makeWidget('start1', 1, [makeSlice(0.2, 0, 1, 0)]),
        makeWidget('next2', 2, [makeSlice(0.2, 0, 2, 10)]),
    ], {
        device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.4 }, { extNozzle: 0.4 }, { extNozzle: 0.4 }] },
        controller: { lineType: 'line' },
        bounds: { min: { x: -2, y: -2, z: 0 }, max: { x: 12, y: 2, z: 1 } },
        process: {
            sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60,
            outputSeekrate: 100, outputPurgeTower: 100, sliceSupportType: 'disabled', sliceSupportNozzle: 0,
            outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
        },
    }, () => {});
    assert.equal(self.kiri_worker.current.print.firstTool, 1, 'expected firstTool to be 1');
    assert.equal(allEvents[0].type, 'shells', 'first slice on extruder > 0 must print shells without a pre-slice purge');
    assert.equal(allEvents[0].tool, 1, 'first layer event should use extruder 1');
    assert.ok(purgeEvents.some(ev => !ev.open && ev.tool === 2), 'expected purge block when switching from 1 to 2');

    console.log('fdm-purge-tower: all checks passed');
} finally {
    console.log = origLog;
}

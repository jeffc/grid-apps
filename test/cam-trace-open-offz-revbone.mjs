// Run with: node --experimental-vm-modules test/cam-trace-open-offz-revbone.mjs
// Verifies open 2-point trace safety and multi-segment tool_shadow (cam-10),
// tr_offz and down=0+thru in trace mode (cam-31), and camTraceRevbone key (cam-66).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';
import { conf } from '../src/kiri/app/conf/defaults.js';

globalThis.self = {};
const { ClipperLib } = await import('../src/ext/clip2.esm.js');
globalThis.self.ClipperLib = ClipperLib;

class Point {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    clone() { return new Point(this.x, this.y, this.z); }
    isEqual(o) { return this.x === o.x && this.y === o.y && this.z === o.z; }
    move(d) { this.x += d.x; this.y += d.y; this.z += d.z; return this; }
    isInPolygon() { return false; }
}
const newPoint = (x, y, z) => new Point(x, y, z);

async function loadModule(relPath, mocks) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

class Poly {
    constructor(pts = [], open = false) {
        this.points = pts.map(p => newPoint(p.x, p.y, p.z));
        this.open = open;
    }
    get length() { return this.points.length; }
    isOpen() { return this.open; }
    isClosed() { return !this.open; }
    setOpen(open = true) { this.open = open; return this; }
    addPoints(pts) {
        for (const p of pts) {
            this.points.push(newPoint(p.x, p.y, p.z));
        }
        return this;
    }
    minZ() { return Math.min(...this.points.map(p => p.z)); }
    maxZ() { return Math.max(...this.points.map(p => p.z)); }
    avgZ() { return this.points.reduce((sum, p) => sum + p.z, 0) / this.points.length; }
    onZ(targetZ, tol = 1e-4) { return this.points.every(p => Math.abs(p.z - targetZ) <= tol); }
    getBounds3D() {
        return {
            min: {
                x: Math.min(...this.points.map(p => p.x)),
                y: Math.min(...this.points.map(p => p.y)),
                z: this.minZ(),
            },
            max: {
                x: Math.max(...this.points.map(p => p.x)),
                y: Math.max(...this.points.map(p => p.y)),
                z: this.maxZ(),
            },
        };
    }
    setZ(z) { this.points = this.points.map(p => newPoint(p.x, p.y, z)); return this; }
    clone() { return new Poly(this.points, this.open); }
    fromArray(arr) { return new Poly(arr.pts, arr.open); }
    applyRotations() {}
    offset_open() { return [new Poly(this.points, false)]; }
}

const baseMod = await loadModule('../src/geo/base.js', {
    './point.js': { newPoint },
    '../ext/earcut.js': { default: () => [] },
});
const pathsMod = await loadModule('../src/geo/paths.js', {
    './base.js': { base: { util: baseMod.util } },
    './point.js': { newPoint },
    './polygon.js': { newPolygon: () => new Poly() },
    './polygons.js': { polygons: {} },
    './line.js': { newLine: () => ({}) },
    './slope.js': { newSlope: () => ({}) },
});
const polygonsMod = await loadModule('../src/geo/polygons.js', {
    './base.js': { base: baseMod.base, util: baseMod.util, config: baseMod.config },
    './point.js': { newPoint, pointFromClipper: (p, z) => newPoint(p.X, p.Y, z) },
    './polygon.js': { newPolygon: () => new Poly() },
    './slope.js': { newSlope: () => ({}) },
    './paths.js': { paths: pathsMod },
    '../ext/clip2.esm.js': { ClipperLib },
});

// cam-10: calc_normal and pointsToPath handle vertical and duplicate 2-point segments without NaN
{
    const n = pathsMod.calc_normal(newPoint(0, 0, 0), newPoint(0, 0, 10));
    assert.equal(n.len, 0);
    assert.equal(Number.isFinite(n.dx) && Number.isFinite(n.dy), true);
    assert.deepEqual(pathsMod.pointsToPath([newPoint(0, 0, 0), newPoint(0, 0, 10)], 2, true), {});
    assert.deepEqual(pathsMod.pointsToPath([newPoint(5, 5, 10), newPoint(5, 5, 10)], 2, true), {});
}

// cam-10: real polygons.offset() skips degenerate vertical 2-point open paths and honors opts.z = 0
{
    const vertical = new Poly([newPoint(0, 0, 0), newPoint(0, 0, 10)], true);
    const horizontal = new Poly([newPoint(0, 0, 5), newPoint(10, 0, 5)], true);

    const degenerateOnly = polygonsMod.offset([vertical], 1.5, { open: true, z: 0 });
    assert.deepEqual(degenerateOnly, [], 'degenerate vertical open path must not crash or emit empty poly');

    const mixed = polygonsMod.offset([vertical, horizontal], 1.5, { open: true, z: 0 });
    assert.equal(mixed.length, 1, 'only the non-degenerate open segment should be offset');
    assert.equal(mixed[0].isOpen(), true);
    assert.ok(mixed[0].points.length >= 2);
    assert.ok(mixed[0].points.every(p => p.z === 0), 'opts.z = 0 must be applied to offset open polygons');
}

// cam-10 + cam-31: test OpArea trace mode directly
let mockOffsetOuts = [];
let offsetCallCount = 0;
let mockCutTabsFn = (_tabs, outs) => outs;
const { OpArea } = await loadModule('../src/kiri/mode/cam/work/op-area.js', {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    '../core/tool.js': { Tool: class { fluteDiameter() { return 3; } getStepSize() { return 1.5; } } },
    './spiral.js': { spiralizeLoops: loops => loops },
    '../../../core/slice.js': {
        newSlice: (z) => ({ z, output() { return { setLayer() { return this; }, addPolys() { return this; } }; } }),
    },
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygon.js': { newPolygon: () => new Poly() },
    '../../../../geo/polygons.js': {
        polygons: {
            reconnect: p => p,
            nest: p => p,
            union: p => p,
            expand: p => p,
            offset(_p, _d, opts) {
                offsetCallCount++;
                if (opts?.outs) opts.outs.push(...mockOffsetOuts);
                return mockOffsetOuts;
            },
            setZ(polys, z) { for (const p of polys) p.setZ(z); return polys; },
            setWinding() {},
        },
    },
    '../../../../geo/base.js': { base: { config: { precision_merge_sq: 1e-8 } }, util: baseMod.util },
    '../../../../geo/paths.js': { tip2tipJoin: p => p },
    './init-work.js': { CAM: { surface_find: () => [] } },
    './fillet.js': { DropCutter: class {}, generateFilletPaths: () => [] },
    './contour-holes.js': { prunePolysInHoles: p => p },
});

async function runTrace(areaEntries, opOverrides, tabs = []) {
    offsetCallCount = 0;
    const state = {
        addSlices() {},
        axisIndex: 0,
        color: 0,
        cutTabs: (t, o) => mockCutTabsFn(t, o),
        settings: { controller: { devel: false, edgeangle: 5 }, process: { camRoundCorners: false } },
        shadow: { base: [], holes: [] },
        shadowAt: async () => [],
        setToolDiam() {},
        tabs,
        widget: { id: 'w1', getGeoVertices: () => [] },
        workarea: { top_z: 10, bottom_z: 0 },
    };
    const op = new OpArea(state, {
        mode: 'trace',
        shadow: false,
        smooth: 0,
        down: 0,
        thru: false,
        expand: 0,
        over: 0.5,
        tr_type: 'none',
        tr_offz: 0,
        tool: 1,
        areas: { w1: areaEntries },
        surfaces: { w1: [] },
        ...opOverrides,
    });
    await op.slice(() => {});
    return op.areas;
}

// cam-10: degenerate vertical 2-point open trace is filtered when tr_type !== 'none' and kept when tr_type === 'none'
{
    mockOffsetOuts = [new Poly([newPoint(0, 0, 0), newPoint(1, 0, 0)], true)];
    const filteredAreas = await runTrace(
        [{ pts: [newPoint(0, 0, 0), newPoint(0, 0, 10)], open: true }],
        { tr_type: 'outside' },
    );
    assert.deepEqual(filteredAreas, [], 'vertical 2-point open segment must be dropped for offset traces');
    assert.equal(offsetCallCount, 0, 'offset must not be called for filtered vertical segment');

    const keptAreas = await runTrace(
        [{ pts: [newPoint(0, 0, 0), newPoint(0, 0, 10)], open: true }],
        { tr_type: 'none' },
    );
    const slice = keptAreas.flat().find(s => s.camLines);
    assert.ok(slice, 'vertical 2-point open segment must be kept when tr_type is none');
    assert.deepEqual(slice.camLines[0].points.map(p => p.z), [0, 10]);
}

// cam-10: open trace with empty outs under drape:true does not crash; split outs all enter tool_shadow
{
    mockOffsetOuts = [];
    const areas = await runTrace(
        [{ pts: [newPoint(0, 0, 5), newPoint(10, 0, 5)], open: true }],
        { tr_type: 'outside', drape: true },
    );
    assert.deepEqual(areas, [], 'empty drape outs should finish cleanly with no TypeError');
}
{
    const segA = new Poly([newPoint(0, 0, 5), newPoint(4, 0, 5)], true);
    const segB = new Poly([newPoint(6, 0, 5), newPoint(10, 0, 5)], true);
    mockOffsetOuts = [segA, segB];
    const areas = await runTrace(
        [{ pts: [newPoint(0, 0, 5), newPoint(10, 0, 5)], open: true }],
        { tr_type: 'outside' },
    );
    const traceSlice = areas.flat().find(s => s.tool_shadow);
    assert.equal(traceSlice.tool_shadow.length, 2, 'all split open segments must enter tool_shadow');
    assert.deepEqual(
        traceSlice.tool_shadow.map(p => p.points.map(pt => pt.x)),
        [[0, 4], [6, 10]],
        'tool_shadow must contain the geometry of both split open segments',
    );
}

// cam-31: single-pass offset='none', down=0, thru=false, tr_offz=2 shifts Z=10 -> Z=8
{
    const areas = await runTrace(
        [{ pts: [newPoint(0, 0, 10), newPoint(10, 0, 10)], open: true }],
        { tr_type: 'none', down: 0, thru: false, tr_offz: 2 },
    );
    const slice = areas.flat().find(s => s.camLines);
    assert.equal(slice.camLines[0].points[0].z, 8);
}

// cam-31: down=0, thru=true reaches zBottom (0)
{
    const areas = await runTrace(
        [{ pts: [newPoint(0, 0, 5), newPoint(10, 0, 5)], open: true }],
        { tr_type: 'none', down: 0, thru: true, tr_offz: 0 },
    );
    const slice = areas.flat().find(s => s.camLines);
    assert.equal(slice.z, 0);
    assert.equal(slice.camLines[0].points[0].z, 0);
}

// cam-31: sloped 3D trace with tr_offz=0, down=0, thru=false keeps its 3D Z profile
{
    const areas = await runTrace(
        [{ pts: [newPoint(0, 0, 10), newPoint(10, 0, 4)], open: true }],
        { tr_type: 'none', down: 0, thru: false, tr_offz: 0 },
    );
    const slice = areas.flat().find(s => s.camLines);
    assert.deepEqual(slice.camLines[0].points.map(p => p.z), [10, 4]);
}

// cam-66: defaults.js defines independent camTraceRevbone default
{
    assert.equal(conf.defaults.cam.p.camTraceDogbone, false);
    assert.equal(conf.defaults.cam.p.camTraceRevbone, false);
}

// cam-66: cl-ops.js binds trace dogbone and revbone to distinct process keys
{
    const env = {
        popOp: {},
        poppedRec: { mode: 'follow', offset: 'none', type: 'trace' },
        current: {
            device: { spindleMax: 0 },
            process: {
                camTraceDogbone: true,
                camTraceRevbone: false,
            },
        },
        isIndexed: false,
    };
    const noop = () => {};
    const makeControl = (type, opts = {}) => ({
        ...(type ? { type } : {}),
        opts,
        __opt: opts,
        setVisible: noop,
        children: [],
    });
    const uc = {
        toInt: v => parseInt(v, 10),
        toFloat: v => parseFloat(v),
        toFloatArray: v => v,
        bound: (min, max) => ({ min, max }),
        newElement: (tag, attrs) => ({ tag, attrs, children: [] }),
        newSelect: (_label, opts) => makeControl('select', opts),
        newInput: (_label, opts) => makeControl('input', opts),
        newBoolean: (_label, _onChange, opts) => makeControl('boolean', opts),
        newBlank: opts => makeControl(undefined, opts),
        newExpand: (_label, opts) => makeControl(undefined, opts),
        endExpand: () => makeControl(undefined),
        newButton: (_label, fn, opts) => makeControl(undefined, { ...opts, fn }),
        newRow: (items, opts) => makeControl(undefined, { ...opts, items }),
        newGCode: (_label, opts) => makeControl(undefined, opts),
        restore: noop,
    };
    const api = {
        const: { MODES: { CAM: 2 } },
        uc,
        alerts: { show: noop },
        conf: { get: () => ({ controller: { webGPU: false }, process: { camZTop: 0, camZBottom: 0 } }), save: noop },
        language: { current: new Proxy({}, { get: (_t, key) => String(key) }) },
        util: { rec2ui: noop, ui2rec: noop },
        event: { emit: noop },
        dialog: { show: noop, hide: noop },
    };
    const clOpsMod = await loadModule('../src/kiri/mode/cam/app/cl-ops.js', {
        '../../../../moto/webui.js': { $: () => null, h: {} },
        '../../../app/api.js': { api },
        './init-ui.js': { env, opRender: noop, refreshOpStatuses: noop },
        '../core/vars.js': {
            OP_FIELD_META: {},
            analyzeGCodeLines: () => ({ valid: true, usedVars: new Set() }),
            evalOpNumeric: (op, field, _settings, fallback = 0) => Number(op?.[field] ?? fallback) || fallback,
            evaluateFilter: () => ({ valid: true, empty: true, usedVars: new Set() }),
            evaluateOpField: () => ({ isExpr: false, valid: true, usedVars: new Set() }),
            formatNumber: value => String(value),
            getPrecedingToolId: () => null,
            isExpression: () => false,
            parsePlainOpInput: () => undefined,
        },
        '../core/tool.js': { Tool: class { constructor() { this.tool = { type: 'endmill' }; } } },
        './cl-flip.js': { opFlip: noop },
        './cl-hole.js': { selectHoles: noop },
        './cl-helical.js': { selectHelical: noop },
        './cl-thread.js': { selectThread: noop, selectMatchingThreads: noop },
        './cl-surface.js': { surfaceAdd: noop },
        './cl-trace.js': { traceAdd: noop, traceClear: noop, traceLoad: noop },
        '../../../app/face-tool.js': { startFaceUp: noop },
        './cl-stock.js': { showZBottom: noop, showZTop: noop, updateStock: noop },
    });
    clOpsMod.createPopOps();
    const traceOp = env.popOp.trace;
    assert.ok(traceOp, 'createPopOps must register trace popOp');
    const created = traceOp.new();
    assert.equal(created.dogbone, true, 'trace dogbone reads camTraceDogbone');
    assert.equal(created.revbone, false, 'trace revbone reads independent camTraceRevbone');
    assert.notEqual(created.dogbone, created.revbone);

    traceOp.use(created);
    created.dogbone = false;
    created.revbone = true;
    traceOp.bind();
    assert.equal(env.current.process.camTraceDogbone, false);
    assert.equal(env.current.process.camTraceRevbone, true);
}

// cam-66: OpTrace forwards op.dogbone -> dogbones and op.revbone -> revbones independently
{
    let capturedTraceConfig = null;
    const { OpTrace } = await loadModule('../src/kiri/mode/cam/work/op-trace.js', {
        '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
        './op-area.js': {
            OpArea: class {
                constructor(_state, cfg) { capturedTraceConfig = cfg; }
                async slice() {}
                async prepare() {}
            },
        },
    });
    const opTrace = new OpTrace({}, { mode: 'follow', dogbone: false, revbone: true, areas: {} });
    await opTrace.slice(() => {});
    assert.equal(capturedTraceConfig.dogbones, false);
    assert.equal(capturedTraceConfig.revbones, true);
}

console.log('cam-trace-open-offz-revbone: PASS');

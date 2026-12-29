// Run with: node --experimental-vm-modules test/cam-oprough-shadow-outline.mjs
// Verifies OpRough omitthru polarity (cam-11), widget-local stock.center in
// OpRough(all=true) and OpShadow(unsafe) (cam-33), OpOutline outside/inside flags,
// OpArea independent omitouter/omitinner filters, and cl-ops omitvoid visibility (cam-43).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = {
    ClipperLib: {
        ClipType: {},
        PolyType: {},
        PolyFillType: {},
        JoinType: { jtRound: 2 },
    },
};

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

class MockArea {
    constructor(state, op) { this.state = state; this.op = op; }
    async slice() {}
}

let lastRectCenter = null;
const mockPoly = () => ({
    centerRectangle(center, _w, _h) {
        lastRectCenter = { x: center.x, y: center.y, z: center.z };
        return this;
    },
    toArray() { return []; },
    clone() { return mockPoly(); },
});

const { OpRough } = await loadModule('../src/kiri/mode/cam/work/op-rough.js', {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    './op-area.js': { OpArea: MockArea },
    '../../../../geo/polygon.js': { newPolygon: mockPoly },
    '../../../../geo/polygons.js': { polygons: { expand: p => p, flatten: p => p } },
});

// cam-11: cutout pass sets outline = Boolean(op.omitthru) (not inverted)
for (const omitthru of [true, false]) {
    const rough = new OpRough({
        newSlicer: () => ({ zFlat: {} }),
        shadow: { base: [mockPoly()] },
        stock: { center: { x: 50, y: 30, z: 5 }, x: 30, y: 30 },
        tool: { fluteDiameter: () => 3 },
        widget: { id: 'w1', track: { pos: { x: 50, y: 30, z: 0 } } },
    }, {
        down: 1, inside: false, all: false, omitthru, direction: 'climb', step: 0.5, tool: 1,
    });
    await rough.slice(() => {});
    const cutout = rough.ops_list.find(o => o.op.rename === 'cutout');
    assert.ok(cutout, 'expected cutout sub-op');
    assert.equal(cutout.op.outline, omitthru, `omitthru=${omitthru} should pass outline=${omitthru}`);
}

// PR #544: slice.js already converts state.stock.center to widget-local XY before OpRough runs
{
    lastRectCenter = null;
    const rough = new OpRough({
        newSlicer: () => ({ zFlat: {} }),
        shadow: { base: [mockPoly()] },
        stock: { center: { x: 0, y: 0, z: 5 }, x: 30, y: 30 },
        tool: { fluteDiameter: () => 3 },
        widget: { id: 'w1', track: { pos: { x: 50, y: 30, z: 0 } } },
    }, {
        down: 1, inside: false, all: true, omitthru: false, direction: 'climb', step: 0.5, tool: 1,
    });
    await rough.slice(() => {});
    assert.deepEqual(lastRectCenter, { x: 0, y: 0, z: 5 }, 'OpRough(all=true) must use widget-local center directly');
}

// cam-33: OpShadow(skipTerrain/unsafe) subtracts widget.track.pos from settings.stock.center
{
    const { OpShadow } = await loadModule('../src/kiri/mode/cam/work/op-shadow.js', {
        '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
        '../../../core/slice.js': { newSlice: (z) => ({ z }) },
        '../../../../geo/polygon.js': { newPolygon: mockPoly },
        '../../../../geo/polygons.js': { polygons: {} },
        '../../../../geo/base.js': { util: { round: n => n } },
    });
    lastRectCenter = null;
    const state = {
        settings: {
            controller: { devel: false },
            process: { camExpertFast: true, camZAnchor: 'bottom' },
            stock: { center: { x: 50, y: 30, z: 5 }, x: 30, y: 30, z: 10 },
        },
        unsafe: true,
        widget: {
            id: 'w1',
            track: { pos: { x: 50, y: 30, z: 0 } },
            getBoundingBox: () => ({ min: { z: 0 }, max: { z: 10 } }),
        },
        slicer: { zList: {} },
    };
    const shadowOp = new OpShadow(state, { silent: true });
    await shadowOp.slice(() => {});
    assert.deepEqual(lastRectCenter, { x: 0, y: 0, z: 5 }, 'OpShadow(unsafe) must use widget-local center');
}

// cam-43: OpOutline outside-only and inside-only sub-op flags
{
    const { OpOutline } = await loadModule('../src/kiri/mode/cam/work/op-outline.js', {
        '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
        './op-area.js': { OpArea: MockArea },
        '../../../../geo/polygons.js': { polygons: {} },
    });
    const outsideOutline = new OpOutline({
        shadow: { base: [mockPoly()] },
        widget: { id: 'w1' },
    }, {
        outside: true, inside: false, omitvoid: false, omitthru: true, down: 1, step: 0.5, steps: 1,
    });
    await outsideOutline.slice(() => {});
    const outsideSub = outsideOutline.ops_list[0].op;
    assert.equal(outsideSub.omitinner, true, 'outside-only must omit inner holes/pockets by default');
    assert.equal(outsideSub.omitthru, false, 'outside-only must ignore hidden omitthru');

    const insideOutline = new OpOutline({
        shadow: { base: [mockPoly()] },
        widget: { id: 'w1' },
    }, {
        outside: false, inside: true, omitvoid: true, omitthru: true, down: 1, step: 0.5, steps: 1,
    });
    await insideOutline.slice(() => {});
    const insideSub = insideOutline.ops_list[0].op;
    assert.equal(insideSub.omitouter, true, 'inside-only must omit outer boundary');
    assert.equal(insideSub.omitinner, true, 'inside-only must honor omitvoid');
    assert.equal(insideSub.omitthru, true, 'inside-only must forward omitthru');
}

// cam-43: OpArea runs omitouter and omitinner independently in both clear and trace modes
{
    class AreaPoly {
        constructor(label, inner = undefined) {
            this.label = label;
            this.inner = inner;
            this.open = false;
            this.length = 4;
            this.points = [
                { x: 0, y: 0, z: 5 },
                { x: 10, y: 0, z: 5 },
                { x: 10, y: 10, z: 5 },
                { x: 0, y: 10, z: 5 },
            ];
        }
        isOpen() { return false; }
        isClosed() { return true; }
        minZ() { return 5; }
        maxZ() { return 5; }
        getBounds3D() { return { min: { x: 0, y: 0, z: 5 }, max: { x: 10, y: 10, z: 5 } }; }
        setZ() { return this; }
        clone() { return new AreaPoly(this.label, this.inner ? this.inner.map(p => p.clone()) : undefined); }
        fromArray(arr) { return arr.poly; }
        applyRotations() {}
    }

    let emittedOut = [];
    const { OpArea } = await loadModule('../src/kiri/mode/cam/work/op-area.js', {
        '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
        '../core/tool.js': { Tool: class { fluteDiameter() { return 3; } getStepSize() { return 1.5; } } },
        './spiral.js': { spiralizeLoops: loops => loops },
        '../../../core/slice.js': {
            newSlice: (z) => ({ z, output() { return { setLayer() { return this; }, addPolys() { return this; } }; } }),
        },
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../../../geo/polygon.js': { newPolygon: () => new AreaPoly('empty') },
        '../../../../geo/polygons.js': {
            polygons: {
                reconnect: p => p,
                nest: p => p,
                union: p => p,
                expand: p => p,
                subtract(a, _b, out) { if (out) out.push(...a); },
                offset(_p, _d, opts) {
                    // In clear mode, op-area.js already pushes clip into outs before requesting inward stepovers.
                    if (opts?.outs && opts.flat && !opts.open && Array.isArray(_d) && _d[0] < 0) {
                        return opts.outs;
                    }
                    if (opts?.outs) opts.outs.push(...emittedOut);
                    return emittedOut;
                },
                setZ: p => p,
                setWinding() {},
            },
        },
        '../../../../geo/base.js': { base: { config: { precision_merge_sq: 1e-8 } }, util: { lerp: (a, b) => [a, b] } },
        '../../../../geo/paths.js': { tip2tipJoin: p => p },
        './init-work.js': { CAM: { surface_find: () => [] } },
        './fillet.js': { DropCutter: class {}, generateFilletPaths: () => [] },
        './contour-holes.js': { prunePolysInHoles: p => p },
    });

    for (const mode of ['clear', 'trace']) {
        const island = new AreaPoly('island');
        const hole = new AreaPoly('hole', [island]);
        const outer = new AreaPoly('outer', [hole]);
        emittedOut = [outer];
        const state = {
            addSlices() {},
            axisIndex: 0,
            color: 0,
            cutTabs: (_t, o) => o,
            settings: { controller: { devel: false, edgeangle: 5 }, process: { camRoundCorners: false } },
            shadow: { base: [new AreaPoly('base')], holes: [] },
            shadowAt: async () => [],
            setToolDiam() {},
            tabs: [],
            widget: { id: 'w1', getGeoVertices: () => [] },
            workarea: { top_z: 10, bottom_z: 0 },
        };
        const areaOp = new OpArea(state, {
            mode,
            clearing: 'offset',
            tr_type: 'outside',
            shadow: false,
            smooth: 0,
            down: 0,
            thru: false,
            expand: 0,
            over: 0.5,
            omitouter: true,
            omitinner: true,
            tool: 1,
            areas: { w1: [{ poly: new AreaPoly('input') }] },
            surfaces: { w1: [] },
        });
        await areaOp.slice(() => {});
        const slice = areaOp.areas.flat().find(s => s.camLines);
        assert.ok(slice, `expected slice for mode=${mode}`);
        assert.equal(slice.camLines.length, 1, `omitouter must leave hole in mode=${mode}`);
        assert.equal(slice.camLines[0].label, 'hole', `omitouter must strip outer in mode=${mode}`);
        assert.equal(slice.camLines[0].inner, undefined, `omitinner must still clear nested inner in mode=${mode}`);
    }
}

// cam-43: cl-ops.js shows outline omitvoid only when outside is unchecked
{
    const env = {
        popOp: {},
        poppedRec: { mode: 'follow', offset: 'none', type: 'outline' },
        current: { device: { spindleMax: 0 }, process: {} },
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
    const omitvoidOpts = env.popOp.outline.inputs.omitvoid.opts;
    assert.equal(typeof omitvoidOpts.show, 'function', 'omitvoid must use show (not xshow)');
    assert.equal(omitvoidOpts.xshow, undefined, 'omitvoid must not keep xshow');
    assert.equal(omitvoidOpts.show({ inputs: { outside: { checked: true } } }), false);
    assert.equal(omitvoidOpts.show({ inputs: { outside: { checked: false } } }), true);
}

console.log('cam-oprough-shadow-outline: PASS');

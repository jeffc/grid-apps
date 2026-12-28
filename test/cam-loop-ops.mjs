// Run with: node --experimental-vm-modules test/cam-loop-ops.mjs
// Verifies loop op expansion bounds, | divider truncation, and happy-path expansion in slice.js (cam-22),
// and executes opRender() in init-ui.js to confirm stale rec._numloop metadata is deleted (cam-69).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

function createSyntheticModule(exportsByName) {
    return new vm.SyntheticModule(Object.keys(exportsByName), function () {
        for (const [name, value] of Object.entries(exportsByName)) {
            this.setExport(name, value);
        }
    });
}

let executedOps = [];

class RecordingCamOp {
    constructor(state, op) {
        this.state = state;
        this.op = op;
    }
    weight() {
        return 1;
    }
    async slice() {
        if (this.op.type !== 'shadow') {
            executedOps.push(this.op.tag || this.op.type);
        }
    }
}

const sliceSource = await readFile(new URL('../src/kiri/mode/cam/work/slice.js', import.meta.url), 'utf8');
const sliceModule = new vm.SourceTextModule(sliceSource);
await sliceModule.link(specifier => {
    const mocks = {
        './init-work.js': { CAM: {} },
        '../../../../geo/line.js': { newLine: () => ({}) },
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../../../geo/polygon.js': { newPolygon: () => ({}) },
        '../core/ops.js': {
            ops: {
                shadow: RecordingCamOp,
                rough: RecordingCamOp,
                outline: RecordingCamOp,
                drill: RecordingCamOp,
            },
        },
        '../../../../geo/polygons.js': { polygons: { expand: () => [] } },
        '../../../core/slice.js': { setSliceTracker: (value) => value || {} },
        './slicer-cam.js': { Slicer: class {} },
        '../core/tool.js': { Tool: class {} },
        '../core/vars.js': {
            resolveOpsForRun: settings => ({
                ok: true,
                resolvedOps: (settings?.process?.ops || []).filter(op => op && !op.disabled),
                errors: [],
                warnings: [],
            }),
        },
        '../../../../geo/base.js': { util: { round: (value) => value } },
    };
    const exportsByName = mocks[specifier];
    assert.ok(exportsByName, `unexpected slice.js import ${specifier}`);
    return createSyntheticModule(exportsByName);
});
await sliceModule.evaluate();
const { cam_slice, cam_slice_pre } = sliceModule.namespace;

async function runSlice(ops) {
    executedOps = [];
    const settings = {
        controller: { dark: false, units: 'mm' },
        process: {
            camStockIndexed: false,
            camStockOffset: true,
            camStockX: 10, camStockY: 10, camStockZ: 10,
            camZTop: 0, camZBottom: 0,
            ops,
        },
    };
    const widget = {
        id: 'w1', group: [], anno: {},
        track: { pos: { x: 0, y: 0, z: 0 }, top: 10, box: { w: 10, h: 10, d: 10 } },
        getBoundingBox: () => ({ min: { x: -5, y: -5, z: 0 }, max: { x: 5, y: 5, z: 10 }, dim: { x: 10, y: 10, z: 10 } }),
        setAxisIndex() {},
        shadowAt: () => [],
    };
    cam_slice_pre(settings);
    let sliceError;
    await cam_slice(settings, widget, () => {}, (err) => { sliceError = err; });
    return { error: sliceError, ops: [...executedOps] };
}

// 1. Short tail: loop(count=3, repeat=2) followed by 1 rough -> clean error "only 1 available"
assert.equal(
    (await runSlice([{ type: 'loop', count: 3, repeat: 2 }, { type: 'rough' }])).error,
    'Loop operation requires 3 following operation(s), but only 1 available',
);

// 2. Empty tail: loop(count=3, repeat=2) last -> clean error "only 0 available"
assert.equal(
    (await runSlice([{ type: 'loop', count: 3, repeat: 2 }])).error,
    'Loop operation requires 3 following operation(s), but only 0 available',
);

// 3. Divider truncation: loop(count=2, repeat=2), rough, |, outline -> stops at | and reports "only 1 available"
assert.equal(
    (await runSlice([{ type: 'loop', count: 2, repeat: 2 }, { type: 'rough' }, { type: '|' }, { type: 'outline' }])).error,
    'Loop operation requires 2 following operation(s), but only 1 available',
);

// 4. Valid loop with divider: loop(count=1, repeat=3), rough, |, outline -> runs rough 3 times and excludes outline
const singleOpLoopResult = await runSlice([
    { type: 'loop', count: 1, repeat: 3 },
    { type: 'rough', tag: 'rough-1' },
    { type: '|' },
    { type: 'outline', tag: 'after-divider' },
]);
assert.equal(singleOpLoopResult.error, undefined);
assert.deepEqual(singleOpLoopResult.ops, ['rough-1', 'rough-1', 'rough-1']);

// 5. Valid multi-op loop with divider: loop(count=2, repeat=2), rough, outline, |, drill preserves exact order
const multiOpLoopResult = await runSlice([
    { type: 'loop', count: 2, repeat: 2 },
    { type: 'rough', tag: 'rough-1' },
    { type: 'outline', tag: 'outline-1' },
    { type: '|' },
    { type: 'drill', tag: 'after-divider' },
]);
assert.equal(multiOpLoopResult.error, undefined);
assert.deepEqual(multiOpLoopResult.ops, ['rough-1', 'outline-1', 'rough-1', 'outline-1']);

// cam-69: execute real opRender() from init-ui.js to confirm stale rec._numloop is deleted
function createMockElement() {
    return {
        innerHTML: '',
        childNodes: [],
        querySelectorAll: () => [],
        onmousedown: null,
        onmouseenter: null,
        onmouseleave: null,
        classList: {
            classes: new Set(),
            add(name) { this.classes.add(name); },
            remove(name) { this.classes.delete(name); },
            contains(name) { return this.classes.has(name); },
        },
    };
}

const domElements = new Map();
const getMockElement = (id) => {
    const key = String(id);
    if (!domElements.has(key)) {
        domElements.set(key, createMockElement());
    }
    return domElements.get(key);
};

const noop = () => {};
const mockApi = {
    const: { VIEWS: { ANIMATE: 4 }, STACKS: {} },
    noop,
    ui: {},
    uc: {},
    widgets: { setAxisIndex: noop },
};
const initUiMocks = {
    '../../../../moto/webui.js': { $: getMockElement },
    '../../../app/api.js': { api: mockApi },
    './anim-2d.js': { animate: noop, animate_clear: noop },
    './anim-3d.js': { animate2: noop, animate_clear2: noop },
    './cl-ops.js': { createPopOps: noop, refreshActivePopOp: noop },
    './cl-vars.js': { initVars: noop, refreshVarStates: noop, varsRender: noop },
    '../core/vars.js': {
        evalOpNumeric: (op, field, _settings, fallback = 0) => Number(op?.[field] ?? fallback) || fallback,
        getPrecedingToolId: () => null,
        validateOp: () => ({ errors: [], warnings: [] }),
    },
    './cl-helical.js': { helicalOn: noop, helicalDone: noop },
    './cl-thread.js': { threadOn: false, threadDone: noop, clearThreadRec: noop },
    './cl-hole.js': { holeSelOn: noop, selectHolesDone: noop, clearHolesRec: noop },
    '../../../../load/file.js': { load: noop },
    '../../../app/layers.js': { Layers: class {} },
    './cl-origin.js': { originSelectDone: noop },
    './cl-tab.js': {
        recreateTabs: noop, tabAdd: noop, tabDone: noop, tabClear: noop,
        restoreTabs: noop, rotateTabs: noop, updateTabs: noop, clearTabs: noop, mirrorTabs: noop,
    },
    './cl-stock.js': { showZTop: noop, showZBottom: noop, updateStock: noop },
    '../../../../moto/space.js': { space: { info: { mob: false } } },
    '../../../app/stack.js': { Stack: class {} },
    './cl-surface.js': { surfaceOn: false, surfaceDone: noop },
    './cl-trace.js': { traceOn: false, traceDone: noop, unselectTraces: noop },
    '../../../app/widget.js': { Widget: class {}, newWidget: noop },
    './cl-zplane.js': { zPlaneStart: noop, zPlaneDone: noop, zPlaneSelecting: () => false },
};

const previousThree = globalThis.THREE;
globalThis.THREE = { BufferGeometryUtils: {} };
let initUiNamespace;
try {
    const initUiSource = await readFile(new URL('../src/kiri/mode/cam/app/init-ui.js', import.meta.url), 'utf8');
    const initUiModule = new vm.SourceTextModule(initUiSource);
    await initUiModule.link(specifier => {
        const exportsByName = initUiMocks[specifier];
        assert.ok(exportsByName, `unexpected init-ui.js import ${specifier}`);
        return createSyntheticModule(exportsByName);
    });
    await initUiModule.evaluate();
    initUiNamespace = initUiModule.namespace;
} finally {
    if (previousThree === undefined) {
        delete globalThis.THREE;
    } else {
        globalThis.THREE = previousThree;
    }
}

const { env, opRender } = initUiNamespace;
env.isCamMode = true;
env.isIndexed = true;
env.lastMode = 0;
env.popOp = { loop: {}, rough: {}, outline: {}, '|': {}, index: {} };

// (a) Loop op itself carrying stale _numloop = 3
// (b) Op after a deleted loop (no loop op remains in list)
domElements.clear();
const deletedLoopOp = { type: 'rough', _numloop: 3 };
env.current = { process: { ops: [deletedLoopOp] } };
opRender();
assert.equal(deletedLoopOp._numloop, undefined, 'op after deleted loop must clear stale _numloop');
assert.equal(Object.hasOwn(deletedLoopOp, '_numloop'), false);

// (c) Loop op itself, op inside shrunk count, and op outside shrunk count
domElements.clear();
const loopOp = { type: 'loop', count: 1, repeat: 2, _numloop: 3 };
const insideLoopOp = { type: 'rough', _numloop: 3 };
const outsideShrunkLoopOp = { type: 'outline', _numloop: 3 };
env.current = { process: { ops: [loopOp, insideLoopOp, outsideShrunkLoopOp] } };
opRender();
assert.equal(loopOp._numloop, undefined, 'loop op itself must clear stale _numloop');
assert.equal(Object.hasOwn(loopOp, '_numloop'), false);
assert.equal(insideLoopOp._numloop, 2, 'op still inside loop count must keep repeat multiplier');
assert.equal(outsideShrunkLoopOp._numloop, undefined, 'op outside shrunk loop count must clear stale _numloop');
assert.equal(Object.hasOwn(outsideShrunkLoopOp, '_numloop'), false);

// (d) Divider and op after divider carrying stale _numloop = 3
domElements.clear();
const dividerOp = { type: '|', _numloop: 3 };
const afterDividerOp = { type: 'outline', _numloop: 3 };
env.current = {
    process: {
        ops: [
            { type: 'loop', count: 1, repeat: 2 },
            { type: 'rough' },
            dividerOp,
            afterDividerOp,
        ],
    },
};
opRender();
assert.equal(dividerOp._numloop, undefined, 'divider op must clear stale _numloop');
assert.equal(Object.hasOwn(dividerOp, '_numloop'), false);
assert.equal(afterDividerOp._numloop, undefined, 'op after | divider must clear stale _numloop');
assert.equal(Object.hasOwn(afterDividerOp, '_numloop'), false);

console.log('cam-loop-ops: PASS');

// Run with: node --experimental-vm-modules test/cam-units-zplane.mjs
// Verify imperial unit metadata/scaling (cam-67) and Z-plane picker stale/NaN guards (cam-70).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

async function loadWithMocks(relPath, mocks, contextObj) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const context = contextObj ? vm.createContext(contextObj) : undefined;
    const mod = new vm.SourceTextModule(source, context ? { context } : undefined);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [k, v] of Object.entries(values)) this.setExport(k, v);
        }, context ? { context } : undefined);
    });
    await mod.evaluate();
    return mod.namespace;
}

// --- cam-67: execute createPopOps() and inspect units metadata on contour/lathe inputs ---
const langProxy = new Proxy({}, { get: (_, key) => String(key) });
const ucProxy = new Proxy({
    toInt: value => parseInt(value, 10),
    toFloat: value => parseFloat(value),
    bound: (min, max) => ({ min, max }),
    newInput(label, opts) {
        return { type: 'input', label, opts };
    },
    newElement(tag, attrs) {
        return { tag, attrs, appendChild() {} };
    },
}, {
    get(target, prop) {
        if (prop in target) return target[prop];
        return (...args) => ({ type: String(prop), args });
    },
});
const opsEnv = { popOp: {}, poppedRec: {}, isIndexed: false, current: { device: { spindleMax: 10000 }, process: {} } };
const clOpsMod = await loadWithMocks('../src/kiri/mode/cam/app/cl-ops.js', {
    '../../../../moto/webui.js': { $: () => null, h: new Proxy({}, { get: () => () => '' }) },
    '../../../app/api.js': {
        api: {
            const: { MODES: { CAM: 1 } },
            uc: ucProxy,
            alerts: { show() {} },
            conf: { get: () => ({ controller: { webGPU: false }, process: { camZTop: 10, camZBottom: 0 } }), save() {} },
            language: { current: langProxy },
            dialog: { show() {}, hide() {} },
            event: { emit() {} },
            util: { rec2ui() {}, ui2rec() {} },
        },
    },
    './init-ui.js': { env: opsEnv, opRender() {}, refreshOpStatuses() {} },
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
    '../core/tool.js': { Tool: class {} },
    './cl-flip.js': { opFlip() {} },
    './cl-hole.js': { selectHoles() {} },
    './cl-helical.js': { selectHelical() {} },
    './cl-thread.js': { selectThread() {}, selectMatchingThreads() {} },
    './cl-surface.js': { surfaceAdd() {} },
    './cl-trace.js': { traceAdd() {}, traceClear() {}, traceLoad() {} },
    '../../../app/face-tool.js': { startFaceUp() {} },
    './cl-stock.js': { showZBottom() {}, showZTop() {}, updateStock() {} },
});
clOpsMod.createPopOps();
assert.equal(opsEnv.popOp.contour.inputs.leave.opts.units, true, 'contour.leave must carry units: true');
assert.equal(opsEnv.popOp.lathe.inputs.leave.opts.units, true, 'lathe.leave must carry units: true');
assert.equal(opsEnv.popOp.lathe.inputs.offStart.opts.units, true, 'lathe.offStart must carry units: true');
assert.equal(opsEnv.popOp.lathe.inputs.offEnd.opts.units, true, 'lathe.offEnd must carry units: true');

// --- cam-67: execute Topo.slice() and Topo.sliceGPU() with units=25.4 and raw mm offsets ---
let capturedGpuBounds = null;
const topoContext = vm.createContext({
    THREE: {
        Box3: class {
            expandByPoint() { return this; }
        },
    },
    self: {
        kiri_worker: { minions: { running: 0 } },
        async get_raster_gpu() {
            return {
                async loadTool() {},
                async loadTerrain({ boundsOverride }) { capturedGpuBounds = boundsOverride; },
                async generateToolpaths() { return { numStrips: 0, strips: [] }; },
                terminate() {},
            };
        },
    },
});
// Install src/add/array.js prototype helpers onto the VM realm's intrinsic Array/Float32Array prototypes
const realmArrayProto = vm.runInContext('Array.prototype', topoContext);
const realmFloat32Proto = vm.runInContext('Float32Array.prototype', topoContext);
realmArrayProto.appendAll = Array.prototype.appendAll;
realmArrayProto.toFloat32 = Array.prototype.toFloat32;
realmFloat32Proto.toShared = Float32Array.prototype.toShared;

const topoMod = await loadWithMocks('../src/kiri/mode/cam/work/topo4.js', {
    '../../../core/codec.js': { codec: { encodePointArray: () => [] } },
    '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z, setA() { return this; }, clone() { return this; } }) },
    '../../../../geo/polygon.js': { newPolygon: () => ({ setOpen() { return this; } }) },
    '../../../../geo/slicer.js': { sliceConnect: () => [] },
    '../../../core/slice.js': { newSlice: z => ({ z, addTops() {}, output() { return { setLayer() { return this; }, addPoly() {} }; } }) },
    '../core/tool.js': { Tool: class {} },
    './slicer-topo.js': {
        Slicer: class {
            setFromArray() { return this; }
            slice() { return []; }
        },
    },
}, topoContext);

const topo = new topoMod.Topo();
topo.vertices = [10, 0, 0, 50, 0, 0];
topo.tabverts = [];
topo.resolution = 1;
topo.zoff = 0;
topo.offStart = 2;
topo.offEnd = 3;
topo.units = 25.4;
topo.gpu = false;
await topo.slice(() => {});
assert.equal(topo.range.min, 12, 'Topo.slice must trim range.min by raw mm offStart without scaling by units');
assert.equal(topo.range.max, 49, 'Topo.slice must trim range.max by raw mm offEnd plus resolution*2 without scaling by units');

topo.gpu = true;
topo.tool = [];
topo.diam = 2;
topo.step = 1;
topo.angle = 90;
topo.leave = 0;
topo.linear = true;
topo.down = 0;
topo.expand = 0;
topo.zBottom = 0;
topo.bounds = { clone() { return { min: { x: 10 }, max: { x: 50 } }; } };
await topo.sliceGPU(() => {});
assert.equal(capturedGpuBounds.min.x, 12, 'Topo.sliceGPU must trim boundsOverride.min.x by raw mm offStart');
assert.equal(capturedGpuBounds.max.x, 47, 'Topo.sliceGPU must trim boundsOverride.max.x by raw mm offEnd');

// --- cam-67: execute zPlaneShow() with unit_scale()=25.4 and assert mm output ---
const zTopCalls = [];
const zBottomCalls = [];
const initUiMod = await loadWithMocks('../src/kiri/mode/cam/app/init-ui.js', {
    '../../../../moto/webui.js': { $: () => null },
    '../../../app/api.js': {
        api: {
            const: { VIEWS: {}, STACKS: {} },
            noop() {},
            ui: {},
            uc: {},
            widgets: {},
            view: { unit_scale: () => 25.4 },
        },
    },
    './anim-2d.js': { animate() {}, animate_clear() {} },
    './anim-3d.js': { animate2() {}, animate_clear2() {} },
    './cl-ops.js': { createPopOps() {}, refreshActivePopOp() {} },
    './cl-vars.js': { initVars() {}, refreshVarStates() {}, varsRender() {} },
    '../core/vars.js': {
        evalOpNumeric: (op, field, _settings, fallback = 0) => Number(op?.[field] ?? fallback) || fallback,
        getPrecedingToolId: () => null,
        validateOp: () => ({ errors: [], warnings: [] }),
    },
    './cl-helical.js': { helicalOn: false, helicalDone() {} },
    './cl-thread.js': { threadOn: false, threadDone() {}, clearThreadRec() {} },
    './cl-hole.js': { holeSelOn: false, selectHolesDone() {}, clearHolesRec() {} },
    '../../../../load/file.js': { load() {} },
    '../../../app/layers.js': { Layers: class {} },
    './cl-origin.js': { originSelectDone() {} },
    './cl-tab.js': { recreateTabs() {}, tabAdd() {}, tabDone() {}, tabClear() {}, restoreTabs() {}, rotateTabs() {}, updateTabs() {}, clearTabs() {}, mirrorTabs() {} },
    './cl-stock.js': { showZTop: val => zTopCalls.push(val), showZBottom: val => zBottomCalls.push(val), updateStock() {} },
    '../../../../moto/space.js': { space: {} },
    '../../../app/stack.js': { Stack: class {} },
    './cl-surface.js': { surfaceOn: false, surfaceDone() {} },
    './cl-trace.js': { traceOn: false, traceDone() {}, unselectTraces() {} },
    '../../../app/widget.js': { Widget: class {}, newWidget() {} },
    './cl-zplane.js': { zPlaneStart() {}, zPlaneDone() {}, zPlaneSelecting() {} },
}, { THREE: { BufferGeometryUtils: {} } });

initUiMod.zPlaneShow({ which: 'top', value: 2 });
initUiMod.zPlaneShow({ which: 'bottom', value: 1.5 });
initUiMod.zPlaneShow({ which: 'top', value: 0 });
assert.deepEqual(zTopCalls, [2 * 25.4], 'zPlaneShow(top) must scale display value by unit_scale()');
assert.deepEqual(zBottomCalls, [1.5 * 25.4], 'zPlaneShow(bottom) must scale display value by unit_scale()');

// --- cam-70: zPlaneStart and zPlaneDone reset lastY, onHoverUp reads int.point.y ---
let hoverFn, hoverUpFn;
const zMod = await loadWithMocks('../src/kiri/mode/cam/app/cl-zplane.js', {
    '../../../app/api.js': { api: { show: { alert: () => ({}) }, hide: { alert() {} } } },
    './init-ui.js': { clearPops() {}, hoverStart(h, u) { hoverFn = h; hoverUpFn = u; } },
    './cl-stock.js': { showZTop() {}, showZBottom() {}, updateStock() {} },
});
const { zPlaneStart, zPlaneDone } = zMod;

const picked = [];
zPlaneStart('top', y => picked.push(y));
hoverFn({ int: {}, point: { y: 12.5 } });
hoverUpFn({ point: { y: 12.5 } });
assert.deepEqual(picked, [12.5]);

// New pick without hover and without int.point must no-op (not reuse stale 12.5 or emit undefined)
zPlaneStart('top', y => picked.push(y));
hoverUpFn({});
assert.deepEqual(picked, [12.5], 'click without hover or int.point must not reuse stale lastY or write NaN');

// Direct click with int.point.y and no prior hover picks int.point.y
hoverUpFn({ point: { y: 7.25 } });
assert.deepEqual(picked, [12.5, 7.25], 'direct click must read int.point.y');

// zPlaneDone() itself must clear lastY so a subsequent click without int.point ignores stale hover
zPlaneStart('top', y => picked.push(y));
hoverFn({ int: {}, point: { y: 9.5 } });
zPlaneDone();
hoverUpFn({});
assert.deepEqual(picked, [12.5, 7.25], 'zPlaneDone must clear lastY');

// Empty space click (null) is ignored
zPlaneStart('top', y => picked.push(y));
hoverUpFn(null);
zPlaneDone();
assert.deepEqual(picked, [12.5, 7.25]);

console.log('cam-units-zplane: all assertions passed');

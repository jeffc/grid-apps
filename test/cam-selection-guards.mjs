// Run with: node --experimental-vm-modules test/cam-selection-guards.mjs
// Verify cam_surfaces preserves 0-deg indexing and refreshes widget.tool (cam-29),
// and surface/helical/trace selection ignore tab boxes and non-trace meshes (cam-71).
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

// --- cam-29: Widget.setIndexed and Widget.setAxisIndex clear cached widget.tool ---
const widgetMod = await loadWithMocks('../src/kiri/core/widget.js', {
    '../core/codec.js': { decode() {} },
    '../../mesh/util.js': { util: {} },
    '../../mesh/tool.js': { tool: class {} },
    '../../geo/points.js': { verticesToPoints() {} },
    '../../geo/point.js': { newPoint() {} },
    '../../geo/polygon.js': { newPolygon() {} },
    '../../geo/polygons.js': { polygons: {} },
    '../../geo/slicer.js': { checkOverUnderOn() {}, intersectPoints() {} },
}, { self: { kiri_api: null } });

const realWidget = widgetMod.newWidget('w-real');
realWidget.center = () => {};
realWidget._updateMeshPosition = () => {};
realWidget.setModified = () => {};

// Unchanged indexing mode preserves cached tool; toggling indexed clears it
const toolSentinel = { cached: true };
realWidget.tool = toolSentinel;
realWidget.setIndexed(false);
assert.equal(realWidget.tool, toolSentinel, 'setIndexed(false) must keep widget.tool when unchanged');
realWidget.setIndexed(true);
assert.equal(realWidget.tool, undefined, 'setIndexed(true) must clear cached widget.tool when changed');

// Unchanged axis angle preserves cached tool; rotating axis clears it
realWidget.tool = toolSentinel;
realWidget.setAxisIndex(0);
assert.equal(realWidget.tool, toolSentinel, 'setAxisIndex(0) must keep widget.tool when unchanged');
realWidget.setAxisIndex(90);
assert.equal(realWidget.tool, undefined, 'setAxisIndex(90) must clear cached widget.tool when changed');

// --- cam-29: dispatch.cam_surfaces and surface_prep ---
const indexCalls = [];
const camWork = await loadWithMocks('../src/kiri/mode/cam/work/init-work.js', {
    '../../../core/codec.js': { codec: {} },
    './slice.js': { cam_slice_pre() {}, cam_slice() {}, holes() {}, traces() {}, cylinder_poly_find() {}, cylinder_find_matching() {} },
    './prepare.js': { cam_prepare() {} },
    './export.js': { cam_export() {} },
    '../../../../mesh/tool.js': {
        tool: class {
            index(arg) { indexCalls.push(arg); }
            findConnectedSurface() { return []; }
        },
    },
    './anim-2d.js': { init() {} },
    './anim-3d.js': { init() {} },
});

const indexedCalls = [];
const axisCalls = [];
const widget = {
    track: { indexed: false, indexRad: 0 },
    geomVersion: 1,
    setIndexed(v) { indexedCalls.push(v); this.track.indexed = v; },
    setAxisIndex(deg) { axisCalls.push(deg); this.track.indexRad = deg * Math.PI / 180; },
    getGeoVertices(opts) { return { ...opts, indexRad: this.track.indexRad, geomVersion: this.geomVersion }; },
};
const dispatch = {};
camWork.CAM.init({ dispatch, cache: { w1: widget } });

// Opening surfaces at 0 deg with camStockIndexed: true keeps indexing on and translate=true
dispatch.cam_surfaces({ settings: { process: { camStockIndexed: true } }, index: 0 }, { done() {} });
assert.equal(indexedCalls.at(-1), true, 'cam_surfaces at 0 deg must keep indexed=true');
assert.ok(Object.is(axisCalls.at(-1), 0), 'cam_surfaces at 0 deg must pass +0 (not -0) to setAxisIndex');
assert.equal(indexCalls.length, 1);
assert.equal(indexCalls[0].translate, true);

// Rotating to 90 deg rebuilds widget.tool with rotated angle
dispatch.cam_surfaces({ settings: { process: { camStockIndexed: true } }, index: 90 }, { done() {} });
assert.equal(indexCalls.length, 2, 'surface_prep must rebuild widget.tool when indexRad changes');
assert.ok(Math.abs(indexCalls[1].indexRad + Math.PI / 2) < 1e-6);

// Turning camStockIndexed off with a non-zero index clears indexing and resets axis to 0
dispatch.cam_surfaces({ settings: { process: { camStockIndexed: false } }, index: 90 }, { done() {} });
assert.equal(indexedCalls.at(-1), false, 'camStockIndexed: false must disable indexing even when index is non-zero');
assert.ok(Object.is(axisCalls.at(-1), 0), 'camStockIndexed: false must reset axis angle to 0');
assert.equal(indexCalls.length, 3, 'surface_prep must rebuild widget.tool when switching to unindexed');
assert.equal(indexCalls[2].translate, false);
assert.equal(indexCalls[2].indexRad, 0);

// Bumping geomVersion with unchanged indexing state must invalidate _toolKey and rebuild tool
widget.geomVersion = 2;
dispatch.cam_surfaces({ settings: { process: { camStockIndexed: false } }, index: 0 }, { done() {} });
assert.equal(indexCalls.length, 4, 'surface_prep must rebuild widget.tool when geomVersion bumps');
assert.equal(indexCalls[3].geomVersion, 2);

// surface_find before cam_surfaces uses current widget.track.indexed
const widget2 = {
    track: { indexed: true, indexRad: 0 },
    geomVersion: 1,
    getGeoVertices(opts) { return { ...opts, indexRad: this.track.indexRad }; },
};
camWork.CAM.surface_find(widget2, [0], 0.5);
assert.equal(indexCalls.at(-1).translate, true, 'surface_find on indexed widget must pass translate=true');

// --- cam-71: surface, helical, and trace selection ignore tab boxes and handle real meshes ---
const surfaceToggleCalls = [];
const cylinderToggleCalls = [];
let confSaveCalls = 0;
const mockApi = {
    conf: {
        get: () => ({ controller: { edgeangle: 45 } }),
        save: () => { confSaveCalls++; },
    },
    show: { alert: () => [] },
    hide: { alert() {} },
    widgets: { forid: () => null },
    feature: {},
};
const mockEnv = {
    poppedRec: { surfaces: {}, cylinders: {}, areas: {} },
    hoveredOp: { classList: { add() {}, remove() {} } },
    currentIndex: 0,
};
const mockCamDispatch = {
    surface_prep() {},
    surface_toggle(targetWidget, faceid, radians, callback) {
        surfaceToggleCalls.push({ targetWidget, faceid, radians });
        callback([faceid]);
    },
    cylinderToggle(targetWidget, faceid, callback) {
        cylinderToggleCalls.push({ targetWidget, faceid });
        callback({ faces: [faceid] });
    },
};

const surfMod = await loadWithMocks('../src/kiri/mode/cam/app/cl-surface.js', {
    '../../../app/api.js': { api: mockApi },
    './init-ui.js': { env: mockEnv, clearPops() {} },
    './dispatch.js': { CAM: mockCamDispatch },
});
surfMod.surfaceAdd();
apiCallMouseUp(mockApi);
assert.equal(surfaceToggleCalls.length, 0, 'surface selection must ignore tab box without widget');

// Positive surface click on a real widget mesh forwards faceid and stores returned face ids
const surfWidget = { id: 'w-surf' };
mockApi.feature.on_mouse_up({ face: { a: 3, b: 4, c: 5 }, object: { widget: surfWidget } }, {});
assert.equal(surfaceToggleCalls.length, 1, 'surface selection must toggle face on widget mesh');
assert.equal(surfaceToggleCalls[0].targetWidget, surfWidget);
assert.equal(surfaceToggleCalls[0].faceid, 1);
assert.ok(Math.abs(surfaceToggleCalls[0].radians - (45 * Math.PI / 180)) < 1e-6);
assert.deepEqual(mockEnv.poppedRec.surfaces['w-surf'], [1]);

const helMod = await loadWithMocks('../src/kiri/mode/cam/app/cl-helical.js', {
    '../../../app/api.js': { api: mockApi },
    './init-ui.js': { env: mockEnv, clearPops() {} },
    './dispatch.js': { CAM: mockCamDispatch },
});
helMod.selectHelical();
apiCallMouseUp(mockApi);
assert.equal(cylinderToggleCalls.length, 0, 'helical selection must ignore tab box without widget');

// Positive helical click on a real widget mesh forwards faceid and stores returned cylinder faces
const helWidget = { id: 'w-hel' };
mockApi.feature.on_mouse_up({ face: { a: 6, b: 7, c: 8 }, object: { widget: helWidget } }, {});
assert.equal(cylinderToggleCalls.length, 1, 'helical selection must toggle face on widget mesh');
assert.equal(cylinderToggleCalls[0].targetWidget, helWidget);
assert.equal(cylinderToggleCalls[0].faceid, 2);
assert.deepEqual(mockEnv.poppedRec.cylinders['w-hel'], [2]);

const traceMod = await loadWithMocks('../src/kiri/mode/cam/app/cl-trace.js', {
    '../../../app/api.js': { api: mockApi },
    './init-ui.js': { env: mockEnv, clearPops() {}, isDark: () => false },
    '../../../../load/svg.js': { parse: () => [] },
    './dispatch.js': { CAM: mockCamDispatch },
    '../../../app/layers.js': { Layers: class {} },
    '../../../app/stack.js': { Stack: class {} },
    '../../../../geo/polygon.js': { newPolygon: () => ({}) },
});
const nonTraceTab = { tab: {}, material: {} };
assert.doesNotThrow(() => traceMod.traceHoverUp({ object: nonTraceTab }, { ctrlKey: false }));
assert.doesNotThrow(() => traceMod.traceHoverUp({ object: nonTraceTab }, { ctrlKey: true }));
assert.doesNotThrow(() => traceMod.traceHoverUp({}, { ctrlKey: false }));
assert.equal(nonTraceTab.selected, undefined, 'traceHoverUp must not mutate selection on non-trace mesh');
assert.equal(confSaveCalls, 0, 'traceHoverUp must not call api.conf.save on non-trace mesh');

// Positive trace click toggles the mesh and saves configuration
function makeColor() {
    return {
        r: 0, g: 0, b: 0,
        setHex(hex) {
            this.r = ((hex >> 16) & 255) / 255;
            this.g = ((hex >> 8) & 255) / 255;
            this.b = (hex & 255) / 255;
        },
        clone() {
            const copy = makeColor();
            copy.r = this.r; copy.g = this.g; copy.b = this.b;
            return copy;
        },
    };
}
const traceWidget = { id: 'w-trace', adds: [] };
const traceMesh = {
    selected: false,
    material: { color: makeColor() },
    trace: { widget: traceWidget, poly: { _trace: 't1', avgZ: () => 5, onZ: () => false } },
};
traceMod.traceHoverUp({ object: traceMesh }, { ctrlKey: false });
assert.equal(traceMesh.selected, true, 'traceHoverUp must toggle selection on trace mesh');
assert.equal(confSaveCalls, 1, 'traceHoverUp must save config once when toggling a trace mesh');
assert.deepEqual(mockEnv.poppedRec.areas['w-trace'], ['t1']);

function apiCallMouseUp(apiObj) {
    assert.doesNotThrow(() => apiObj.feature.on_mouse_up({ face: { a: 0, b: 1, c: 2 }, object: { tab: {} } }, {}));
}

console.log('cam-selection-guards: all assertions passed');

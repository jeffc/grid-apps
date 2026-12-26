// Run with: node --experimental-vm-modules test/cam-anim-2d-ui.mjs
// Verify CAM 2D animation gcode-op crash & retract key (cam-54) and animation
// stock/path/model preference persistence, defaults, and imperial XYZ readouts (cam-68).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as THREE from 'three';
import '../src/add/array.js';
import { Tool as RealTool } from '../src/kiri/mode/cam/core/tool.js';

globalThis.self = globalThis;
await import('../src/add/class.js');
globalThis.THREE = THREE;

async function loadWithMocks(relPath, mocks) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) {
                this.setExport(key, value);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

function makeFakeElement() {
    return {
        value: '',
        onclick: null,
        style: { display: '' },
        classList: { add() {}, remove() {} },
    };
}

function makeEventBus() {
    const handlers = new Map();
    return {
        on(event, fn) {
            if (!handlers.has(event)) handlers.set(event, []);
            handlers.get(event).push(fn);
        },
        emit(event, payload) {
            for (const fn of handlers.get(event) || []) {
                fn(payload);
            }
        },
    };
}

// --- cam-54: leading gcode op, mid-job gcode op, and real tool-change retract key ---
const createdTools = [];
class SpyTool extends RealTool {
    constructor(settings, id, number) {
        super(settings, id, number);
        createdTools.push(this.getID());
    }
}

const anim2dWork = await loadWithMocks('../src/kiri/mode/cam/work/anim-2d.js', {
    '../../../../geo/csg.js': { CSG: { ready: Promise.resolve(null) } },
    './anim-thread.js': { ThreadPatchManager: class {}, buildToolManifold: () => null },
    '../core/tool.js': { Tool: SpyTool },
});

const dispatch = {};
const mockWorker = { dispatch, current: { print: { output: [] }, settings: null } };
anim2dWork.init(mockWorker);

async function run2d(path) {
    createdTools.length = 0;
    const sent = [];
    const settings = {
        tools: [
            { id: 1, type: 'endmill', metric: true, flute_diam: 2, shaft_diam: 2, taper_tip: 2, flute_len: 10, shaft_len: 20 },
            { id: 2, type: 'endmill', metric: true, flute_diam: 4, shaft_diam: 4, taper_tip: 4, flute_len: 10, shaft_len: 20 },
        ],
        stock: { x: 10, y: 10, z: 5, center: { x: 0, y: 0, z: 2.5 } },
        controller: { units: 'mm', animesh: 1 },
        process: { camOriginCenter: true, camOriginTop: true },
    };
    mockWorker.current.settings = settings;
    mockWorker.current.print.output = [path];
    await new Promise(resolve => {
        dispatch.animate_setup({ settings }, { data: msg => sent.push(msg), done: resolve });
    });
    // Reset after animate_setup's needsThreadPatches scan so only tools selected during playback are asserted.
    createdTools.length = 0;
    await new Promise(resolve => {
        dispatch.animate({ speed: 1, steps: 20 }, { data: msg => sent.push(msg), done: resolve });
    });
    return { sent, tools: createdTools.slice() };
}

// Leading gcode op before tool 2 must not throw, and mid-job gcode op must not switch to tool 1.
const gcodeRes = await run2d([
    { gcode: 'M8' },
    { tool: 2, point: { x: 0, y: 0, z: 2 }, speed: 1000 },
    { gcode: 'M0' },
    { tool: 2, point: { x: 1, y: 0, z: 2 }, speed: 1000 },
]);
assert.deepEqual(gcodeRes.tools, [2], 'leading/mid-job gcode ops must keep Tool 2 and never fall back to Tool 1');

// Real Tool 2 -> Tool 1 swap sends mesh_move.id (not mesh_move.toolID) with z = stock.z.
const swapRes = await run2d([
    { tool: 2, point: { x: 0, y: 0, z: 1 }, speed: 1000 },
    { tool: 1, point: { x: 0, y: 0, z: 1 }, speed: 1000 },
]);
const retract = swapRes.sent.find(msg => msg.mesh_move && msg.mesh_move.pos.z === 5);
assert.ok(retract, 'tool change must emit safe-Z retract');
assert.ok('id' in retract.mesh_move && !('toolID' in retract.mesh_move), 'mesh_move must use `id`, not `toolID`');

// --- cam-68: defaults.js seeds cam.anim.stock to true matching visible initial stock ---
const defaultsMod = await loadWithMocks('../src/kiri/app/conf/defaults.js', {});
assert.equal(
    defaultsMod.conf.template.local['cam.anim.stock'],
    true,
    'defaults.js must seed cam.anim.stock as true to match visible initial stock'
);

// --- cam-68: local.js getBoolean/toggle semantics ---
const mockConf = { local: { 'cam.anim.model': false, 'cam.anim.stock': 'false', 'cam.anim.path': true } };
const mockSdb = { 'cam.anim.model': true, 'cam.anim.stock': true };
globalThis.self = { kiri_api: { conf: { get: () => mockConf }, sdb: mockSdb } };
const localMod = await loadWithMocks('../src/kiri/app/local.js', {});
const { local } = localMod;

assert.equal(local.getBoolean('cam.anim.model', false), false, 'saved false stays false when def is false');
assert.equal(local.getBoolean('cam.anim.model', true), false, 'saved false overrides def=true and sdb=true');
assert.equal(local.getBoolean('cam.anim.stock', false), false, 'saved "false" stays false when def is false');
assert.equal(local.getBoolean('cam.anim.path', false), true, 'saved boolean true stays true');
assert.equal(local.getBoolean('cam.anim.missing', false), false, 'missing key falls back to def=false');
assert.equal(local.getBoolean('cam.anim.missing', true), true, 'missing key falls back to def=true');
assert.equal(local.getBoolean('cam.anim.missing'), false, 'missing key defaults to false when def is omitted');
assert.equal(local.toggle('cam.anim.unsetTrue', undefined, true), false, 'toggle forwards def=true and flips to false');
assert.equal(local.toggle('cam.anim.unsetFalse', undefined, false), true, 'toggle forwards def=false and flips to true');

// --- cam-68: cl-stock.js updateStock toggles env.camStock.visible during non-indexed animation ---
const mockEnv = { isAnimate: true, isIndexed: false, isCamMode: true, showStock: false, camStock: { visible: true } };
let spaceUpdates = 0;
const stockMod = await loadWithMocks('../src/kiri/mode/cam/app/cl-stock.js', {
    '../../../app/api.js': {
        api: {
            conf: { get: () => ({ stock: { x: 10, y: 10, z: 5, center: { x: 0, y: 0, z: 2.5 } }, process: {} }) },
            const: { SETUP: {} },
            platform: { update_bounds() {} },
            ui: { func: { animate: makeFakeElement() } },
            widgets: { all: () => [] },
        },
    },
    '../../../../moto/space.js': { space: { world: { add() {}, remove() {} }, update() { spaceUpdates++; } } },
    './init-ui.js': { env: mockEnv, isDark: () => false },
});
stockMod.updateStock();
assert.equal(mockEnv.camStock.visible, false, 'updateStock hides stock box when showStock is false during animation');
mockEnv.showStock = true;
stockMod.updateStock();
assert.equal(mockEnv.camStock.visible, true, 'updateStock shows stock box when showStock is true during animation');
assert.equal(spaceUpdates, 2);

// --- cam-68: app/anim-2d.js execution: unitScale XYZ, startup pref restore, toggleModel, toggleStock ---
const anim2dConf = {
    controller: { dark: false, units: 'in', manifold: false },
    origin: { x: 25.4, y: 25.4, z: 25.4 },
    local: { 'cam.anim.model': true, 'cam.anim.stock': true, 'cam.anim.trans': true },
};
const anim2dSdb = {};
const anim2dEvents = makeEventBus();
const anim2dWidgetsVisibility = [];
const anim2dWidget = { toggleVisibility(val) { anim2dWidgetsVisibility.push(val); } };
const anim2dUi = {
    anim: {
        replay: makeFakeElement(),
        play: makeFakeElement(),
        step: makeFakeElement(),
        pause: makeFakeElement(),
        speed: makeFakeElement(),
        trans: makeFakeElement(),
        model: makeFakeElement(),
        shade: makeFakeElement(),
        progress: makeFakeElement(),
        labspd: makeFakeElement(),
        valx: makeFakeElement(),
        valy: makeFakeElement(),
        valz: makeFakeElement(),
        laba: makeFakeElement(),
        vala: makeFakeElement(),
    },
};
let anim2dCallback = null;
const anim2dApi = {
    client: {
        send(name, data, ondone) {
            if (name === 'animate_setup') {
                anim2dCallback = ondone;
                // Emit initial mesh_add so animate() finishes binding buttons and restoring prefs.
                ondone({ mesh_add: { id: 0, ind: [], pos: new Float32Array([0, 0, 0]) } });
            } else {
                ondone?.(undefined);
            }
        },
    },
    show: { busy() {} },
    conf: { get: () => anim2dConf },
    sdb: anim2dSdb,
    local,
    const: { SETUP: {} },
    ui: anim2dUi,
    event: anim2dEvents,
    widgets: { all: () => [anim2dWidget] },
    uc: { setVisible() {} },
};
// Load a fresh local.js bound directly to anim2dApi so _api isn't cached from earlier tests.
globalThis.self = { kiri_api: anim2dApi };
anim2dApi.local = (await loadWithMocks('../src/kiri/app/local.js', {})).local;
// Match init-ui.js cam.stock.toggle listener wiring end-to-end.
anim2dEvents.on('cam.stock.toggle', bool => {
    mockEnv.showStock = bool ?? !mockEnv.showStock;
    stockMod.updateStock();
});

const anim2dSpace = {
    world: { add() {}, remove() {} },
    platform: { showGridBelow() {} },
    refresh() {},
    update() {},
};
const anim2dApp = await loadWithMocks('../src/kiri/mode/cam/app/anim-2d.js', {
    '../../../app/api.js': { api: anim2dApi },
    '../../../../moto/space.js': { space: anim2dSpace },
});

const origSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = () => 0;
try {
    anim2dApp.animate(anim2dApi, 0);
} finally {
    globalThis.setTimeout = origSetTimeout;
}

// Verify startup pref restoration passed saved booleans to widgets and stock.
assert.equal(anim2dWidgetsVisibility.at(-1), true, 'anim-2d startup restores cam.anim.model=true');
assert.equal(mockEnv.showStock, true, 'anim-2d startup restores cam.anim.stock=true');
assert.equal(mockEnv.camStock.visible, true, 'anim-2d startup leaves stock box visible');

// Verify imperial unit scaling on X, Y, and Z readouts using tool mesh id 1 (id 0 is stock).
anim2dCallback({ mesh_move: { id: 1, pos: { x: 50.8, y: 25.4, z: 76.2 } } });
assert.equal(anim2dUi.anim.valx.value, '1.00', 'anim-2d scales X readout to inches');
assert.equal(anim2dUi.anim.valy.value, '2.00', 'anim-2d scales Y readout to inches');
assert.equal(anim2dUi.anim.valz.value, '2.00', 'anim-2d scales Z readout to inches');

// Verify toggleModel assigns local.toggle return value instead of forwarding undefined.
anim2dUi.anim.model.onclick({});
assert.equal(anim2dConf.local['cam.anim.model'], false, 'anim-2d toggleModel flips pref to false');
assert.equal(anim2dWidgetsVisibility.at(-1), false, 'anim-2d toggleModel passes false (not undefined) to widget');
anim2dUi.anim.model.onclick({});
assert.equal(anim2dConf.local['cam.anim.model'], true, 'anim-2d toggleModel flips pref back to true');
assert.equal(anim2dWidgetsVisibility.at(-1), true, 'anim-2d toggleModel passes true to widget');

// Verify first click on 2D stock toggle hides stock and animate_clear restores visibility without clobbering pref.
anim2dUi.anim.shade.onclick({});
assert.equal(anim2dConf.local['cam.anim.stock'], false, 'anim-2d first stock click persists false');
assert.equal(mockEnv.showStock, false, 'anim-2d first stock click sets env.showStock to false');
assert.equal(mockEnv.camStock.visible, false, 'anim-2d first stock click hides stock box');
anim2dApp.animate_clear(anim2dApi);
assert.equal(mockEnv.showStock, true, 'anim-2d animate_clear restores stock box visibility');
assert.equal(anim2dConf.local['cam.anim.stock'], false, 'anim-2d animate_clear preserves saved cam.anim.stock=false');

// Verify toggleStock re-syncs env.showStock if env drifted from saved cam.anim.stock.
mockEnv.showStock = true;
anim2dUi.anim.shade.onclick({});
assert.equal(anim2dConf.local['cam.anim.stock'], true, 'anim-2d stock click flips saved false to true');
assert.equal(mockEnv.showStock, true, 'anim-2d stock click re-syncs env.showStock to saved true');

// --- cam-68: app/anim-3d.js execution: boolean true path reload, first-click hide, toggleModel, imperial XYZ ---
async function runAnim3dSession(initialLocal) {
    const worldObjects = [];
    const widgetVis = [];
    const widget = { toggleVisibility(val) { widgetVis.push(val); } };
    const conf = {
        controller: { dark: false, units: 'in', manifold: true },
        origin: { x: 25.4, y: 25.4, z: 25.4 },
        local: { ...initialLocal },
    };
    const ui = {
        anim: {
            replay: makeFakeElement(),
            play: makeFakeElement(),
            step: makeFakeElement(),
            pause: makeFakeElement(),
            speed: makeFakeElement(),
            trans: makeFakeElement(),
            model: makeFakeElement(),
            shade: makeFakeElement(),
            path: makeFakeElement(),
            progress: makeFakeElement(),
            labspd: makeFakeElement(),
            valx: makeFakeElement(),
            valy: makeFakeElement(),
            valz: makeFakeElement(),
            laba: makeFakeElement(),
            vala: makeFakeElement(),
        },
    };
    let onUpdate = null;
    const api3d = {
        client: {
            send(name, data, ondone) {
                if (name === 'animate_setup2') {
                    onUpdate = ondone;
                    ondone(undefined);
                } else {
                    ondone?.(undefined);
                }
            },
        },
        show: { busy() {} },
        conf: { get: () => conf },
        sdb: {},
        local,
        const: { SETUP: {} },
        ui,
        event: makeEventBus(),
        widgets: {
            all: () => [widget],
            setColor() {},
            setOpacity() {},
            setAxisIndex() {},
        },
        uc: { setVisible() {} },
    };
    // Build a fresh local.js module bound directly to this session's api3d.
    globalThis.self = { kiri_api: api3d };
    const sessionLocal = (await loadWithMocks('../src/kiri/app/local.js', {})).local;
    api3d.local = sessionLocal;

    const mod3d = await loadWithMocks('../src/kiri/mode/cam/app/anim-3d.js', {
        '../../../app/api.js': { api: api3d },
        '../../../../moto/space.js': {
            space: {
                world: { add(obj) { worldObjects.push(obj); }, remove() {} },
                refresh() {},
                update() {},
            },
        },
    });
    const origTimeout = globalThis.setTimeout;
    globalThis.setTimeout = () => 0;
    try {
        mod3d.animate2(api3d, 0);
    } finally {
        globalThis.setTimeout = origTimeout;
    }
    return { conf, ui, worldObjects, widgetVis, onUpdate };
}

// Session 1: boolean true cam.anim.path reload stays ON; unset cam.anim.stock starts visible.
const s1 = await runAnim3dSession({ 'cam.anim.path': true });
const lineMesh1 = s1.worldObjects.find(obj => obj instanceof THREE.LineSegments);
assert.ok(lineMesh1, 'anim-3d creates path LineSegments');
assert.equal(lineMesh1.visible, true, 'saved boolean true cam.anim.path must keep path visible on reload');

// Add a stock slice (id = 1) and a tool mesh (id = -2); stock starts visible from default true.
s1.onUpdate({
    mesh_add: {
        id: 1,
        ind: new Uint32Array([0, 1, 2]),
        pos: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    },
});
const stockMesh1 = s1.worldObjects.find(obj => obj instanceof THREE.Mesh);
assert.equal(stockMesh1.visible, true, '3D stock mesh starts visible when cam.anim.stock is unset');

// First click on Stock toggle immediately hides stock.
s1.ui.anim.shade.onclick({});
assert.equal(stockMesh1.visible, false, 'first click on 3D Stock toggle must hide stock immediately');
assert.equal(s1.conf.local['cam.anim.stock'], false, 'first click on 3D Stock persists false');

// First click on Path toggle immediately hides path.
s1.ui.anim.path.onclick({});
assert.equal(lineMesh1.visible, false, 'first click on 3D Path toggle must hide path immediately');
assert.equal(s1.conf.local['cam.anim.path'], false, 'first click on 3D Path persists false');

// toggleModel assigns toggled boolean and keeps pref and widget visibility synced.
s1.ui.anim.model.onclick({});
assert.equal(s1.conf.local['cam.anim.model'], true, '3D toggleModel flips unset pref to true');
assert.equal(s1.widgetVis.at(-1), true, '3D toggleModel passes true (not undefined) to widget');
s1.ui.anim.model.onclick({});
assert.equal(s1.conf.local['cam.anim.model'], false, '3D toggleModel flips pref back to false');
assert.equal(s1.widgetVis.at(-1), false, '3D toggleModel passes false to widget');

// Imperial unit scaling on X, Y, and Z readouts in 3D animation.
s1.onUpdate({ mesh_move: { id: 1, pos: { x: 50.8, y: 25.4, z: 76.2 } } });
assert.equal(s1.ui.anim.valx.value, '1.00', 'anim-3d scales X readout to inches');
assert.equal(s1.ui.anim.valy.value, '2.00', 'anim-3d scales Y readout to inches');
assert.equal(s1.ui.anim.valz.value, '2.00', 'anim-3d scales Z readout to inches');

// Session 2: unset cam.anim.path starts visible and first click hides it; saved cam.anim.stock=false hides new stock.
const s2 = await runAnim3dSession({ 'cam.anim.stock': false });
const lineMesh2 = s2.worldObjects.find(obj => obj instanceof THREE.LineSegments);
assert.equal(lineMesh2.visible, true, 'unset cam.anim.path starts visible');
s2.ui.anim.path.onclick({});
assert.equal(lineMesh2.visible, false, 'first click hides initially visible unset cam.anim.path');
s2.onUpdate({
    mesh_add: {
        id: 1,
        ind: new Uint32Array([0, 1, 2]),
        pos: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    },
});
const stockMesh2 = s2.worldObjects.find(obj => obj instanceof THREE.Mesh);
assert.equal(stockMesh2.visible, false, 'saved cam.anim.stock=false initializes new 3D stock mesh hidden');

console.log('cam-anim-2d-ui: all assertions passed');

// Run with: node --experimental-vm-modules test/load-platform-autoscale.mjs
// Covers load-28 (Widget.loadVertices autoscale & cache invalidation),
// load-29 (platform.js grouping leak & cancel paths), and
// load-30 (load_verts default autoscale=false with OBJ opt-in).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class FakeBufferAttribute {
    constructor(array, itemSize) {
        this.array = array;
        this.itemSize = itemSize;
        this.needsUpdate = false;
    }
}
class FakeBufferGeometry {
    constructor() {
        this.attributes = {};
        this.boundingSphere = { r: 1 };
    }
    setAttribute(name, attr) {
        this.attributes[name] = attr;
    }
    computeBoundingBox() {}
}

globalThis.THREE = {
    BufferAttribute: FakeBufferAttribute,
    BufferGeometry: FakeBufferGeometry,
    Vector3: class {},
    Matrix4: class {}
};
globalThis.self = globalThis;

// Helper to load an ES module into an isolated VM context with explicit mocks.
async function loadModule(relPath, mocks, contextGlobals = {}) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const context = vm.createContext(contextGlobals);
    const mod = new vm.SourceTextModule(source, { context, identifier: relPath });
    await mod.link(specifier => {
        const exportsObj = mocks[specifier];
        assert.ok(exportsObj !== undefined, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(exportsObj), function () {
            for (const [exportName, exportValue] of Object.entries(exportsObj)) {
                this.setExport(exportName, exportValue);
            }
        }, { context });
    });
    await mod.evaluate();
    return { namespace: mod.namespace, context };
}

// 1. Test Widget.loadVertices via vm.SourceTextModule (load-28).
const { namespace: widgetNs } = await loadModule('../src/kiri/core/widget.js', {
    '../core/codec.js': { decode: () => {} },
    '../../mesh/util.js': { util: {} },
    '../../mesh/tool.js': { tool: class {} },
    '../../geo/points.js': { verticesToPoints: () => [] },
    '../../geo/point.js': { newPoint: () => ({}) },
    '../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../geo/polygons.js': { polygons: {} },
    '../../geo/slicer.js': { checkOverUnderOn: () => {}, intersectPoints: () => {} }
}, {
    THREE: globalThis.THREE,
    self: globalThis,
    console,
    Math,
    Float32Array,
    ArrayBuffer,
    Object
});
const { Widget } = widgetNs;

const widget = new Widget('test-id');
widget.mesh = { geometry: new FakeBufferGeometry() };
widget.bounds = { min: { x: 0 }, max: { x: 1 } };
widget.cache = { geo: 'sentinel', shadows: { a: 1 }, shadow: 's' };
widget.boundingBoxNeedsUpdate = false;
widget.geomVersion = 0;

// options = { autoscale: true } scales 0.02 m -> 20 mm and invalidates all caches.
const vertsOptTrue = new Float32Array([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]);
widget.loadVertices(vertsOptTrue, { autoscale: true });
assert.equal(Math.max(...vertsOptTrue), 20);
assert.equal(widget.bounds, null);
assert.equal(widget.mesh.geometry.boundingSphere, null);
assert.equal(widget.cache.shadow, undefined);
assert.equal(widget.cache.geo, undefined);
assert.ok(!widget.cache.shadows || Object.keys(widget.cache.shadows).length === 0);
assert.equal(widget.boundingBoxNeedsUpdate, true);
assert.equal(widget.geomVersion, 1);

// options = { autoscale: false } leaves 0.02 untouched.
const vertsOptFalse = new Float32Array([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]);
widget.loadVertices(vertsOptFalse, { autoscale: false });
assert.ok(Math.abs(Math.max(...vertsOptFalse) - 0.02) < 1e-6);

// Boolean options = true scales; options = false leaves untouched.
const vertsBoolTrue = new Float32Array([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]);
widget.loadVertices(vertsBoolTrue, true);
assert.equal(Math.max(...vertsBoolTrue), 20);

const vertsBoolFalse = new Float32Array([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]);
widget.loadVertices(vertsBoolFalse, false);
assert.ok(Math.abs(Math.max(...vertsBoolFalse) - 0.02) < 1e-6);

// options = null does not throw and leaves vertices untouched.
const vertsNull = new Float32Array([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]);
assert.doesNotThrow(() => widget.loadVertices(vertsNull, null));
assert.ok(Math.abs(Math.max(...vertsNull) - 0.02) < 1e-6);

// 2. Test src/kiri/app/platform.js at runtime via vm.SourceTextModule (load-29 & load-30).
const domElements = new Map();
function getEl(id) {
    if (!domElements.has(id)) {
        domElements.set(id, {
            id,
            innerHTML: '',
            value: '5',
            checked: true,
            focus() {},
            onclick: null,
            onkeypress: null
        });
    }
    return domElements.get(id);
}

const flushMicrotasks = () => new Promise(resolve => setImmediate(resolve));

// Wrap raw payload so data.textDecode() works like the app's ArrayBuffer prototype extension.
function makePayload(content) {
    return {
        content,
        textDecode() {
            return typeof content === 'string' ? content : String(content);
        }
    };
}

// Wrap a Float32Array so vertices.toFloat32() returns it directly.
function makeVerts(values, name) {
    const arr = new Float32Array(values);
    arr.name = name;
    arr.toFloat32 = () => arr;
    return arr;
}

let groupDoneCount = 0;
let widgetCalls = [];
let alerts = [];
let hiddenAlerts = [];
let emittedEvents = [];
let modalCalls = [];
let importCalls = [];
let gcodeParses = [];
let scheduledTimers = [];
let confirmImpl = async () => false;
let urlLoadImpl = async () => [];
let gerber2MeshImpl = null;
let tmfParseImpl = async () => [];
let stlParseImpl = () => makeVerts([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]);
let objParseImpl = () => [makeVerts([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0], 'part')];
let svgParseImpl = () => [makeVerts([0, 0, 0, 1, 0, 0, 0, 1, 0])];
let dxfParseImpl = () => [makeVerts([0, 0, 0, 1, 0, 0, 0, 1, 0])];
let progressCalls = [];
let confState = { controller: { devel: false, autoLayout: true } };
let pendingReaders = [];
let autoCompleteReaders = true;

class MockFileReader {
    constructor() {
        this.file = null;
        this.onloadend = null;
    }
    readAsArrayBuffer(file) {
        const trigger = () => {
            this.onloadend({ target: { result: file.payload } });
        };
        if (autoCompleteReaders) {
            trigger();
        } else {
            pendingReaders.push({ file, trigger });
        }
    }
}

class MockWidget {}
MockWidget.Groups = {
    loadDone() {
        groupDoneCount++;
    }
};

function createTrackedWidget(_id, group) {
    const record = {
        group,
        autoscale: undefined,
        vertices: null,
        meta: {},
        anno: {},
        mesh: { id: widgetCalls.length },
        loadVertices(vertices, autoscale) {
            record.vertices = vertices;
            record.autoscale = autoscale;
            return record;
        },
        saveToCatalog(filename) {
            record.catalogName = filename;
        }
    };
    widgetCalls.push(record);
    return record;
}

const mockApi = {
    mode: {
        get_id: () => 1,
        is_cam: () => false
    },
    space: {
        is_dark: () => false,
        auto_save() {},
        clear() {},
        save() {}
    },
    conf: {
        get: () => confState
    },
    feature: {
        drop_layout: false,
        on_load: null,
        on_add_stl: null
    },
    widgets: {
        add() {},
        each() {},
        all: () => []
    },
    view: {
        unit_scale: () => 1
    },
    visuals: {
        apply_visual_state() {}
    },
    event: {
        emit(name, payload) {
            emittedEvents.push({ name, payload });
        }
    },
    show: {
        alert(msg) {
            const id = `alert-${alerts.length}`;
            alerts.push({ id, msg });
            return id;
        },
        progress(pct, label) {
            progressCalls.push({ pct, label });
        }
    },
    hide: {
        alert(id) {
            hiddenAlerts.push(id);
        }
    },
    modal: {
        show(name) { modalCalls.push(['show', name]); },
        hide() { modalCalls.push(['hide']); }
    },
    uc: {
        confirm: (...args) => confirmImpl(...args)
    },
    client: {
        gerber2mesh(text, onProgress, onDone) {
            gerber2MeshImpl(text, onProgress, onDone);
        }
    },
    function: {
        parse(data, kind) {
            gcodeParses.push({ data, kind });
        }
    },
    settings: {
        import_zip(data, flag) { importCalls.push(['kmz', data, flag]); },
        import(text, flag) { importCalls.push(['set', text, flag]); },
        import_prusa(text) { importCalls.push(['ini', text]); }
    },
    image: {
        dialog(data, name) { importCalls.push(['png', data, name]); },
        convert(data, name) { importCalls.push(['jpg', data, name]); }
    },
    selection: {
        merge() {}
    }
};

const { namespace: platformNs } = await loadModule('../src/kiri/app/platform.js', {
    '../../moto/webui.js': { $: getEl, h: { bind() {} } },
    '../core/utils.js': { ajax: () => {}, js2o: () => ({}) },
    './api.js': { api: mockApi },
    './consts.js': { MODES: { FDM: 1 } },
    './color/schemes.js': { colorSchemeRegistry: { getScheme: () => ({}) } },
    '../../load/file.js': {
        load: {
            STL: class { parse(data, scale) { return stlParseImpl(data, scale); } },
            OBJ: { parse: text => objParseImpl(text) },
            TMF: { parseAsync: data => tmfParseImpl(data) },
            SVG: { parse: (text, opt) => svgParseImpl(text, opt) },
            DXF: { parse: (text, opt) => dxfParseImpl(text, opt) }
        }
    },
    '../../load/url.js': {
        load_url: (url, opts) => urlLoadImpl(url, opts)
    },
    '../../geo/bounds.js': { newBounds: () => ({}) },
    './pack.js': { Packer: class {} },
    '../../moto/space.js': {
        space: {
            world: { add() {} },
            platform: {
                update() {},
                setFont() {},
                showAxes() {},
                showVolume() {},
                setSize() {}
            }
        }
    },
    '../../ext/three.js': {
        THREE: {
            Vector3: class { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } }
        }
    },
    './widget.js': {
        Widget: MockWidget,
        newWidget: createTrackedWidget,
        clearPendingSaveTimer: () => {}
    }
}, {
    FileReader: MockFileReader,
    Date,
    Object,
    Array,
    Math,
    Float32Array,
    JSON: {
        parse(raw) {
            const arr = JSON.parse(raw);
            arr.toFloat32 = () => new Float32Array(arr);
            return arr;
        }
    },
    parseFloat,
    parseInt,
    setTimeout(fn) {
        scheduledTimers.push(fn);
        return scheduledTimers.length;
    },
    clearTimeout() {}
});

const { platform } = platformNs;
// Stub internal callbacks called by add() that are outside the load paths.
platform.select = () => {};
platform.update_bounds = () => {};
platform.layout = () => { emittedEvents.push({ name: 'layout' }); };

function resetState() {
    groupDoneCount = 0;
    widgetCalls = [];
    alerts = [];
    hiddenAlerts = [];
    emittedEvents = [];
    modalCalls = [];
    importCalls = [];
    gcodeParses = [];
    progressCalls = [];
    scheduledTimers = [];
    pendingReaders = [];
    autoCompleteReaders = true;
    confState = { controller: { devel: false, autoLayout: true } };
    confirmImpl = async () => false;
    mockApi.feature.drop_layout = false;
}

// 2a. load_url rejection calls platform.group_done() and alerts error.
resetState();
urlLoadImpl = async () => { throw new Error('network down'); };
platform.load_url('https://example.com/model.stl');
await flushMicrotasks();
assert.equal(groupDoneCount, 1, 'load_url reject must call group_done()');
assert.equal(alerts.length, 1);
assert.match(alerts[0].msg.message, /network down/);

// 2b. load_verts defaults autoscale to false and forwards explicit true.
resetState();
const smallVerts = makeVerts([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]);
platform.load_verts(undefined, smallVerts, 'tiny.stl');
assert.equal(widgetCalls[0].autoscale, false, 'load_verts must default autoscale to false');
platform.load_verts(undefined, smallVerts, 'tiny.obj', true);
assert.equal(widgetCalls[1].autoscale, true, 'load_verts must forward explicit autoscale=true');

// 2c. Empty/null files return early without entering grouping mode.
resetState();
platform.load_files([]);
platform.load_files(null);
assert.equal(groupDoneCount, 0);
// Confirm grouping flag stayed false: adding a widget directly calls group_done() immediately.
platform.add(createTrackedWidget());
assert.equal(groupDoneCount, 1, 'empty load_files must not leave grouping active');

// 2d. Raw file uses autoscale=false and closes grouping.
resetState();
platform.load_files([{ name: 'part.raw', payload: '[0,0,0,0.02,0,0,0,0.02,0]' }]);
assert.equal(widgetCalls.length, 1);
assert.equal(widgetCalls[0].autoscale, false);
assert.equal(groupDoneCount, 1);

// 2e. STL file uses autoscale=false and closes grouping.
resetState();
platform.load_files([{ name: 'part.stl', payload: makePayload('stl') }]);
assert.equal(widgetCalls.length, 1);
assert.equal(widgetCalls[0].autoscale, false);
assert.equal(groupDoneCount, 1);

// 2f. OBJ file explicitly passes autoscale=true and closes grouping.
resetState();
platform.load_files([{ name: 'part.obj', payload: makePayload('obj') }]);
assert.equal(widgetCalls.length, 1);
assert.equal(widgetCalls[0].autoscale, true, 'OBJ import must pass autoscale=true');
assert.equal(groupDoneCount, 1);

// 2g. Gerber devel branch emits event and calls load_dec().
resetState();
confState.controller.devel = true;
platform.load_files([{ name: 'board.gbr', payload: makePayload('G04*') }]);
assert.ok(emittedEvents.some(e => e.name === 'cam.parse.gerber'));
assert.equal(groupDoneCount, 1, 'gerber devel branch must call load_dec()');

// 2h. Gerber worker branch calls gerber2mesh, uses autoscale=false, and calls load_dec().
resetState();
confState.controller.devel = false;
let finishGerber = null;
gerber2MeshImpl = (_text, onProgress, onDone) => {
    onProgress(0.5);
    finishGerber = onDone;
};
platform.load_files([{ name: 'board.gbr', payload: makePayload('G04*') }]);
assert.equal(groupDoneCount, 0, 'grouping must wait for gerber2mesh completion');
finishGerber(makeVerts([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]));
assert.equal(widgetCalls.length, 1);
assert.equal(widgetCalls[0].autoscale, false);
assert.equal(groupDoneCount, 1, 'gerber worker branch must call load_dec()');

// 2i. 3MF rejection hides alert, shows error, and calls load_dec().
resetState();
tmfParseImpl = async () => { throw new Error('bad 3mf'); };
platform.load_files([{ name: 'broken.3mf', payload: makePayload('3mf') }]);
await flushMicrotasks();
assert.equal(hiddenAlerts.length, 1);
assert.equal(alerts.length, 2);
assert.match(alerts[1].msg.message, /bad 3mf/);
assert.equal(groupDoneCount, 1, '3mf reject must call load_dec()');

// 2j. Non-mesh formats (kmz, settings, png, jpg, ini, unsupported, gcode) all call load_dec().
const simpleBranches = [
    ['cfg.kmz', 'kmz'],
    ['cfg.km', 'set'],
    ['img.png', 'png'],
    ['img.jpg', 'jpg'],
    ['prusa.ini', 'ini']
];
for (const [filename, expectedKind] of simpleBranches) {
    resetState();
    platform.load_files([{ name: filename, payload: makePayload(filename) }]);
    assert.equal(importCalls.length, 1, `${filename} must call its importer`);
    assert.equal(importCalls[0][0], expectedKind);
    assert.equal(groupDoneCount, 1, `${filename} must call load_dec()`);
}

resetState();
platform.load_files([{ name: 'mystery.xyz', payload: makePayload('?') }]);
assert.equal(alerts.length, 1);
assert.match(alerts[0].msg, /Unsupported file: mystery\.xyz/);
assert.equal(groupDoneCount, 1, 'unsupported file must call load_dec()');

resetState();
mockApi.feature.drop_layout = true;
platform.load_files([{ name: 'job.gcode', payload: makePayload('G0 X0') }]);
assert.equal(gcodeParses.length, 1);
assert.equal(groupDoneCount, 1);
assert.equal(emittedEvents.some(e => e.name === 'layout'), false, 'gcode must skip layout');

// 2k. Cancelled SVG dialog calls load_dec().
resetState();
confirmImpl = async () => false;
platform.load_files([{ name: 'shape.svg', payload: makePayload('<svg/>') }]);
await flushMicrotasks();
assert.equal(widgetCalls.length, 0);
assert.equal(groupDoneCount, 1, 'cancelled SVG dialog must call load_dec()');

// 2l. Cancelled DXF dialog invokes cancelBtn.onclick -> modal.hide() + load_dec().
resetState();
platform.load_files([{ name: 'shape.dxf', payload: makePayload('0\nEOF') }]);
assert.deepEqual(modalCalls, [['show', 'any']]);
const dxfCancelEntry = [...domElements.entries()].find(([id]) => id.startsWith('dxf-convert-cancel-'));
assert.ok(dxfCancelEntry, 'DXF dialog must create cancel button');
dxfCancelEntry[1].onclick();
assert.deepEqual(modalCalls, [['show', 'any'], ['hide']]);
assert.equal(widgetCalls.length, 0);
assert.equal(groupDoneCount, 1, 'cancelled DXF dialog must call load_dec()');

// 2m. Multi-file fileGroup isolation: confirming OBJ grouping does not leak to sibling STL.
resetState();
autoCompleteReaders = false;
objParseImpl = () => [
    makeVerts([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0], 'a'),
    makeVerts([0, 0, 0, 0.03, 0, 0, 0, 0.03, 0], 'b')
];
confirmImpl = async () => true;
platform.load_files([
    { name: 'multi.obj', payload: makePayload('obj') },
    { name: 'sibling.stl', payload: makePayload('stl') }
]);
// Finish multi.obj first so its confirm sets fileGroup = [] before sibling.stl runs.
pendingReaders[0].trigger();
await flushMicrotasks();
assert.equal(widgetCalls.length, 2);
assert.ok(Array.isArray(widgetCalls[0].group), 'OBJ widgets should receive local group array');
assert.equal(widgetCalls[0].group, widgetCalls[1].group);
assert.equal(widgetCalls[0].autoscale, true);
assert.equal(widgetCalls[1].autoscale, true);
assert.equal(groupDoneCount, 0, 'grouping must stay open until sibling finishes');

pendingReaders[1].trigger();
assert.equal(widgetCalls.length, 3);
assert.equal(widgetCalls[2].group, undefined, 'OBJ grouping must not leak into sibling STL');
assert.equal(widgetCalls[2].autoscale, false);
assert.equal(groupDoneCount, 1, 'group_done must fire once after both files finish');

// 2n. Multi-object 3MF grouping also stays local to fileGroup and leaves autoscale=false.
resetState();
autoCompleteReaders = false;
tmfParseImpl = async () => [
    { name: 'm1', faces: makeVerts([0, 0, 0, 0.02, 0, 0, 0, 0.02, 0]) },
    { name: 'm2', faces: makeVerts([0, 0, 0, 0.03, 0, 0, 0, 0.03, 0]) }
];
confirmImpl = async () => true;
platform.load_files([
    { name: 'multi.3mf', payload: makePayload('3mf') },
    { name: 'after.stl', payload: makePayload('stl') }
]);
pendingReaders[0].trigger();
await flushMicrotasks();
assert.equal(widgetCalls.length, 2);
assert.ok(Array.isArray(widgetCalls[0].group));
assert.equal(widgetCalls[0].autoscale, false);
assert.equal(widgetCalls[1].autoscale, false);
pendingReaders[1].trigger();
assert.equal(widgetCalls.length, 3);
assert.equal(widgetCalls[2].group, undefined, '3MF grouping must not leak into sibling STL');
assert.equal(groupDoneCount, 1);

console.log('load-platform-autoscale tests passed');

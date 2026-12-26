// Run with: node --experimental-vm-modules test/run-2d-prepare-and-export.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

function makeLinker(context, mocks) {
    return async specifier => {
        const exportsMap = mocks[specifier];
        assert.ok(exportsMap, `unexpected import: ${specifier}`);
        return new vm.SyntheticModule(Object.keys(exportsMap), function () {
            for (const [exportName, exportValue] of Object.entries(exportsMap)) {
                this.setExport(exportName, exportValue);
            }
        }, { context });
    };
}

function createFakeBounds() {
    return {
        minx: Infinity,
        miny: Infinity,
        maxx: -Infinity,
        maxy: -Infinity,
        update(point) {
            this.minx = Math.min(this.minx, point.x);
            this.maxx = Math.max(this.maxx, point.x);
            this.miny = Math.min(this.miny, point.y);
            this.maxy = Math.max(this.maxy, point.y);
            return this;
        },
        merge(other) {
            this.minx = Math.min(this.minx, other.minx);
            this.maxx = Math.max(this.maxx, other.maxx);
            this.miny = Math.min(this.miny, other.miny);
            this.maxy = Math.max(this.maxy, other.maxy);
            return this;
        },
        width() {
            return this.maxx - this.minx;
        },
        height() {
            return this.maxy - this.miny;
        },
    };
}

// --- Test 1: WEDM.prepare filters widgets, awaits LASER.prepare, and propagates settlement ---
const wedmSource = await readFile(new URL('../src/kiri/mode/wedm/init-work.js', import.meta.url), 'utf8');
let rejectInner;
let seenWidgets = null;
const innerPromise = new Promise((_, reject) => {
    rejectInner = reject;
});
const wedmContext = vm.createContext({ console, Math, Object, Promise });
const wedmModule = new vm.SourceTextModule(wedmSource, { context: wedmContext });
await wedmModule.link(makeLinker(wedmContext, {
    '../laser/init-work.js': {
        TYPE: { WEDM: 3 },
        LASER: {
            prepare: (widgets) => {
                seenWidgets = widgets;
                return innerPromise;
            },
            export: () => {},
        },
    },
}));
await wedmModule.evaluate();
const { WEDM } = wedmModule.namespace;

const activeWidget = { id: 'active', track: { ignore: false }, meta: { disabled: false } };
const ignoredWidget = { id: 'ignored', track: { ignore: true }, meta: { disabled: false } };
const disabledWidget = { id: 'disabled', track: { ignore: false }, meta: { disabled: true } };

let wedmState = 'pending';
const wedmPromise = WEDM.prepare([activeWidget, ignoredWidget, disabledWidget], {}, () => {}).then(
    value => {
        wedmState = `resolved:${value}`;
    },
    error => {
        wedmState = `rejected:${error}`;
    }
);
await Promise.resolve();
assert.equal(seenWidgets.length, 1, 'WEDM.prepare filters out ignored and disabled widgets');
assert.equal(seenWidgets[0].id, 'active');
assert.equal(wedmState, 'pending', 'WEDM.prepare must wait for LASER.prepare to settle');
rejectInner('no closest found');
await wedmPromise;
assert.equal(wedmState, 'rejected:no closest found', 'WEDM.prepare propagates inner rejection');

// --- Test 2: Real worker.js dispatch.prepare forwards rejections as send.done({ error }) ---
const workerSource = await readFile(new URL('../src/kiri/run/worker.js', import.meta.url), 'utf8');
const postedMessages = [];
const workerSelf = {
    debug: false,
    navigator: { hardwareConcurrency: 0 },
    postMessage(message) {
        postedMessages.push(message);
    },
};
let mockDriverPrepare = null;
const makeStubDriver = name => ({
    name,
    init() {},
    prepare: (...args) => mockDriverPrepare(...args),
});
const workerContext = vm.createContext({
    self: workerSelf,
    console: { log() {}, trace() {} },
    Date,
    Math,
    Object,
    Array,
    String,
    Promise,
    Set,
    Map,
    Error,
    Uint8Array,
    Float32Array,
    structuredClone,
});
const workerModule = new vm.SourceTextModule(workerSource, { context: workerContext });
await workerModule.link(makeLinker(workerContext, {
    '../../add/array.js': {},
    '../../add/class.js': {},
    '../../add/three.js': {},
    '../../geo/base.js': { base: {}, util: { time: () => Date.now() } },
    '../core/codec.js': { codec: {} },
    '../../ext/jszip-esm.js': { JSZip: class {} },
    '../../ext/pngjs.esm.js': { PNG: class {} },
    '../../load/png.js': { load: {} },
    '../../geo/point.js': { newPoint: () => ({}) },
    '../core/print.js': { newPrint: () => ({}) },
    '../../geo/polygons.js': { polygons: {} },
    '../../gpu/raster.js': { RasterPath: class {} },
    '../core/render.js': { render: {} },
    '../../moto/license.js': { version: 'test' },
    '../../geo/wasm.js': { wasm_ctrl: {} },
    '../core/widget.js': { Widget: class {}, newWidget: () => ({}) },
    '../../load/gbr.js': { toMesh: () => ({}) },
    '../mode/cam/work/init-work.js': { CAM: makeStubDriver('CAM') },
    '../mode/drag/init-work.js': { DRAG: makeStubDriver('DRAG') },
    '../mode/fdm/work/init-work.js': { FDM: makeStubDriver('FDM') },
    '../mode/laser/init-work.js': { LASER: makeStubDriver('LASER') },
    '../mode/sla/work/init-work.js': { SLA: makeStubDriver('SLA') },
    '../mode/wedm/init-work.js': { WEDM: makeStubDriver('WEDM') },
    '../mode/wjet/init-work.js': { WJET: makeStubDriver('WJET') },
}));
await workerModule.evaluate();

const unhandledRejections = [];
const onUnhandled = reason => unhandledRejections.push(reason);
process.on('unhandledRejection', onUnhandled);
try {
    // Rejecting prepare must forward { error: String(error) } via send.done
    mockDriverPrepare = () => Promise.reject(new Error('no closest found'));
    await workerSelf.onmessage({
        data: {
            seq: 1,
            task: 'prepare',
            time: Date.now(),
            data: { settings: { mode: 'WEDM', controller: {} } },
        },
    });
    // Drain promise chain microtasks so .catch() runs before assertions
    await new Promise(resolve => setImmediate(resolve));

    const errorDoneMsg = postedMessages.find(msg => msg.seq === 1 && msg.done === true);
    assert.ok(errorDoneMsg, 'worker dispatch.prepare sends done message on rejection');
    assert.equal(errorDoneMsg.data.error, 'Error: no closest found');
    assert.equal(unhandledRejections.length, 0, 'prepare rejection must not escape unhandled');

    // Successful prepare still sends done: true with scaled minSpeed/maxSpeed
    workerSelf.kiri_worker.current.print = {
        minSpeed: 25.4,
        maxSpeed: 50.8,
        disposeSafeEval() {},
    };
    mockDriverPrepare = () => Promise.resolve();
    await workerSelf.onmessage({
        data: {
            seq: 2,
            task: 'prepare',
            time: Date.now(),
            data: { settings: { mode: 'WEDM', controller: { units: 'in' } } },
        },
    });
    await new Promise(resolve => setImmediate(resolve));

    const okDoneMsg = postedMessages.find(msg => msg.seq === 2 && msg.done === true);
    assert.ok(okDoneMsg, 'worker dispatch.prepare sends done message on success');
    assert.equal(okDoneMsg.data.done, true);
    assert.ok(Math.abs(okDoneMsg.data.minSpeed - 1) < 1e-12, 'minSpeed converted to in/s');
    assert.ok(Math.abs(okDoneMsg.data.maxSpeed - 2) < 1e-12, 'maxSpeed converted to in/s');
} finally {
    process.off('unhandledRejection', onUnhandled);
}

// --- Test 3: Real Engine + real LASER.exportGCode integration and error propagation ---
const engineSource = await readFile(new URL('../src/kiri/run/engine.js', import.meta.url), 'utf8');
const laserSource = await readFile(new URL('../src/kiri/mode/laser/init-work.js', import.meta.url), 'utf8');

// Ensure Array.prototype.appendAll exists inside the VM context used by laser/init-work.js.
if (!Array.prototype.appendAll) {
    await import('../src/add/array.js');
}
const sharedContext = vm.createContext({
    self: {},
    console,
    Date,
    Math,
    Object,
    Array,
    Promise,
    structuredClone,
});
vm.runInContext(`if (![].appendAll) { Object.defineProperty(Object.getPrototypeOf([]), 'appendAll', { value(arr) { for (const v of arr) this.push(v); return this; } }); }`, sharedContext);

// Load real laser/init-work.js so Engine.export executes real exportGCode formatting
const laserModule = new vm.SourceTextModule(laserSource, { context: sharedContext });
await laserModule.link(makeLinker(sharedContext, {
    '../../../geo/base.js': { base: { util: { round: (v, d = 0) => Number(v.toFixed(d)) } } },
    '../../app/pack.js': { Packer: class {} },
    '../../../geo/bounds.js': { newBounds: createFakeBounds },
    '../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../../core/print.js': { newPrint: () => ({}) },
    '../../../geo/polygons.js': { polygons: {} },
    '../../core/render.js': { render: {} },
    '../../../geo/slicer.js': { slicer: {} },
    '../../core/slice.js': { newSlice: () => ({}) },
    '../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../../load/obj.js': { encode: () => '' },
}));
await laserModule.evaluate();

let mockClientExport = null;
let mockClientPrepare = null;
const engineModule = new vm.SourceTextModule(engineSource, { context: sharedContext });
await engineModule.link(async specifier => {
    if (specifier === '../mode/laser/init-work.js') {
        return laserModule;
    }
    return makeLinker(sharedContext, {
        '../../add/array.js': {},
        '../../add/class.js': {},
        '../../add/three.js': {},
        '../app/api.js': { api: {} },
        '../app/conf/defaults.js': { conf: { defaults: { fdm: { d: {}, p: {} } } } },
        '../app/workers.js': {
            client: {
                setWorkPath() {},
                setPoolPath() {},
                restart() {},
                pool: { start() {} },
                prepare: (settings, update, done) => mockClientPrepare(settings, update, done),
                export: (settings, online, ondone) => mockClientExport(settings, online, ondone),
            },
        },
        '../../load/file.js': { load: {} },
        '../app/widget.js': { newWidget: () => ({ id: 'w1' }) },
    })(specifier);
});
await engineModule.evaluate();

const { newEngine } = engineModule.namespace;
const engine = newEngine();

for (const mode of ['LASER', 'DRAG', 'WJET', 'WEDM']) {
    engine.settings.mode = mode;
    engine.settings.device = {
        bedWidth: 200,
        bedDepth: 100,
        gcodeSpace: true,
        laserMaxPower: 255,
        gcodePre: ['G21', 'G90'],
        gcodeLaserOn: ['M3 S{power}'],
        gcodeLaserOff: ['M5'],
        gcodeWaterOn: ['M8'],
        gcodeWaterOff: ['M9'],
        gcodeKnifeDn: ['G1 Z-1'],
        gcodeKnifeUp: ['G0 Z2'],
        gcodePost: ['M2'],
    };
    engine.settings.process = {
        ctOutPower: 50,
        ctOutSpeed: 600,
        ctOutKnifePasses: 1,
        ctOutKnifeDepth: 1,
        ctOriginBounds: true,
    };
    // Fresh layer points per mode because exportElements shifts coordinates in place
    const layerOutput = [[
        { emit: 0, point: { x: 0, y: 0, z: 0 } },
        { emit: 1, point: { x: 10, y: 0, z: 0 } },
        { emit: 1, point: { x: 10, y: 5, z: 0 } },
    ]];
    mockClientExport = (_settings, _online, ondone) => ondone(layerOutput);
    const gcode = await engine.export();
    // PR-DEV-01 selects mode-specific macros and PR-LASER-01 derives isKnife from mode === 'DRAG'.
    const expected = mode === 'DRAG'
        ? [
            'G21',
            'G90',
            '; start new poly id=0 len=3',
            '; drag-knife lift',
            'G0 Z5',
            'G0 X0.000 Y0.000',
            '; drag-knife down',
            'G0 Z-1',
            'G1 Z-1',
            'G1 X10.000 Y0.000 F600',
            'G1 X10.000 Y5.000',
            'G0 Z2',
            'G0 Z5',
            'M2',
        ].join('\n')
        : mode === 'WJET'
            ? [
                'G21',
                'G90',
                'G0 X0.000 Y0.000',
                'M8',
                'G1 X10.000 Y0.000 F600',
                'G1 X10.000 Y5.000',
                'M9',
                'M2',
            ].join('\n')
            : [
                'G21',
                'G90',
                'G0 X0.000 Y0.000',
                'M3 S127.500',
                'G1 X10.000 Y0.000 F600',
                'G1 X10.000 Y5.000',
                'M5',
                'M2',
            ].join('\n');
    assert.equal(gcode, expected, `Engine.export formats real G-code for ${mode}`);
}

// Streaming mode (e.g. FDM) joins streamed lines with CRLF
engine.settings.mode = 'FDM';
mockClientExport = (_settings, online, ondone) => {
    online('G28');
    online('G1 X1');
    ondone({});
};
assert.equal(await engine.export(), 'G28\r\nG1 X1');

// Export error callback argument rejects Engine.export()
mockClientExport = (_settings, _online, ondone) => ondone(null, 'export failed');
await assert.rejects(() => engine.export(), error => error === 'export failed');

// Prepare error propagates as rejection; clean done resolves to engine
mockClientPrepare = (_settings, _update, done) => done({ error: 'boom' });
await assert.rejects(() => engine.prepare(), /boom/);

mockClientPrepare = (_settings, _update, done) => done({ done: true });
assert.equal(await engine.prepare(), engine);

console.log('run-2d-prepare-and-export: PASS');

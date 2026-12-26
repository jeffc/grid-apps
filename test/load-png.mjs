// Run with: node --experimental-vm-modules test/load-png.mjs
// Covers load-06 (types.png resolves array) and load-25 (pngjs errors propagate
// across load/png.js, load/file.js, run/worker.js, app/workers.js, and app/image.js).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const { load: pngLoad } = await import('../src/load/png.js');

// Helper to load an ES module file into an isolated VM context with explicit mocks.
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

// Load src/load/file.js with stubbed sibling parsers to avoid manifold-3d WASM startup in Node.
const { namespace: fileNs } = await loadModule('../src/load/file.js', {
    './stl.js': { STL: class {} },
    './obj.js': {},
    './3mf.js': {},
    './svg.js': {},
    './dxf.js': {},
    './gbr.js': {},
    './png.js': { load: pngLoad }
});
const { load_data } = fileNs;

// Minimal valid 2x2 RGB PNG encoded inline so the test is self-contained.
const validPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC',
    'base64'
);
const invalidPng = Buffer.from('not a png');

// 1. types.png resolves an array [{ mesh, file }] (load-06).
const loaded = await load_data(validPng, 'heightmap.png', 'png');
assert.ok(Array.isArray(loaded), 'load_data(png) must resolve an array');
assert.equal(loaded.length, 1);
assert.equal(loaded[0].file, 'heightmap.png');
assert.ok(loaded[0].mesh instanceof Float32Array && loaded[0].mesh.length > 0);

// 2. Corrupt PNG invokes opt.error without throwing (load-25).
const cbErr = await new Promise((resolve, reject) => {
    pngLoad.PNG.parse(invalidPng, {
        done: () => reject(new Error('done should not be called on corrupt PNG')),
        error: err => resolve(err)
    });
});
assert.ok(cbErr instanceof Error, 'opt.error must receive Error');

// 3. parseAsync rejects cleanly on corrupt PNG (load-25).
await assert.rejects(() => pngLoad.PNG.parseAsync(invalidPng, {}), Error);

// 4. load_data rejects cleanly on corrupt PNG (load-06 & load-25).
await assert.rejects(() => load_data(invalidPng, 'bad.png', 'png'), Error);

// 5. Stub pngjs to invoke callback with (null, null) and verify the !output fallback.
class NullOutputPNG {
    parse(_bin, callback) {
        callback(null, null);
    }
}
const { namespace: nullPngNs, context: nullPngCtx } = await loadModule('../src/load/png.js', {
    '../ext/pngjs.esm.js': { PNG: NullOutputPNG }
});
const nullOutputErr = await new Promise((resolve, reject) => {
    nullPngNs.load.PNG.parse(validPng, {
        done: () => reject(new Error('done should not be called when pngjs returns null output')),
        error: err => resolve(err)
    });
});
const RealmError = vm.runInContext('Error', nullPngCtx);
assert.ok(nullOutputErr instanceof RealmError, 'null output guard must supply an Error');
assert.match(nullOutputErr.message, /Invalid PNG output/);
await assert.rejects(
    () => nullPngNs.load.PNG.parseAsync(validPng, {}),
    /Invalid PNG output/
);

// 6. Verify src/kiri/run/worker.js dispatch.image2mesh forwards errors via send.done({ error }).
const workerPosted = [];
const workerSelf = {
    navigator: {},
    debug: false,
    postMessage(msg, transfer) {
        workerPosted.push({ msg, transfer });
    }
};
let mockPngParseImpl = (bin, opt) => pngLoad.PNG.parse(bin, opt);
const stubDriver = { init() {} };
const { context: workerCtx } = await loadModule('../src/kiri/run/worker.js', {
    '../../add/array.js': {},
    '../../add/class.js': {},
    '../../add/three.js': {},
    '../../geo/base.js': { base: {}, util: { time: () => Date.now() } },
    '../core/codec.js': { codec: {} },
    '../../ext/jszip-esm.js': { JSZip: class {} },
    '../../ext/pngjs.esm.js': { PNG: class {} },
    '../../load/png.js': { load: { PNG: { parse: (bin, opt) => mockPngParseImpl(bin, opt) } } },
    '../../geo/point.js': { newPoint: () => ({}) },
    '../core/print.js': { newPrint: () => ({}) },
    '../../geo/polygons.js': { polygons: {} },
    '../../gpu/raster.js': { RasterPath: class {} },
    '../core/render.js': { render: {} },
    '../../moto/license.js': { version: 'test' },
    '../../geo/wasm.js': { wasm_ctrl: {} },
    '../core/widget.js': { Widget: class {}, newWidget: () => ({}) },
    '../../load/gbr.js': { toMesh: () => new Float32Array() },
    '../mode/cam/work/init-work.js': { CAM: stubDriver },
    '../mode/drag/init-work.js': { DRAG: stubDriver },
    '../mode/fdm/work/init-work.js': { FDM: stubDriver },
    '../mode/laser/init-work.js': { LASER: stubDriver },
    '../mode/sla/work/init-work.js': { SLA: stubDriver },
    '../mode/wedm/init-work.js': { WEDM: stubDriver },
    '../mode/wjet/init-work.js': { WJET: stubDriver }
}, {
    self: workerSelf,
    console,
    Date,
    Object,
    String,
    Error,
    Float32Array,
    Uint8Array,
    Array,
    Math
});

const workerDispatch = workerSelf.kiri_worker.dispatch;
const workerErrReplies = [];
const workerDataReplies = [];
await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker image2mesh did not call send.done on error')), 2000);
    workerDispatch.image2mesh({
        png: invalidPng,
        settings: { device: { bedDepth: 100, bedWidth: 100 } }
    }, {
        data(payload, transfer) { workerDataReplies.push({ payload, transfer }); },
        done(payload, transfer) {
            clearTimeout(timer);
            workerErrReplies.push({ payload, transfer });
            resolve();
        }
    });
});
assert.equal(workerErrReplies.length, 1);
assert.equal(workerErrReplies[0].payload.vertices, undefined);
assert.equal(typeof workerErrReplies[0].payload.error, 'string');
assert.ok(workerErrReplies[0].payload.error.length > 0, 'worker error message must be non-empty');

// Also exercise non-Error string rejection fallback (String(err)) in worker.js.
mockPngParseImpl = (_bin, opt) => opt.error('plain string failure');
const workerStringErrReplies = [];
workerDispatch.image2mesh({
    png: invalidPng,
    settings: { device: { bedDepth: 100, bedWidth: 100 } }
}, {
    data() {},
    done(payload) { workerStringErrReplies.push(payload); }
});
assert.equal(workerStringErrReplies.length, 1);
assert.equal(workerStringErrReplies[0].error, 'plain string failure');
assert.ok(workerCtx.self === workerSelf);

// Also verify successful image2mesh sends progress and transferable vertices.
mockPngParseImpl = (bin, opt) => pngLoad.PNG.parse(bin, opt);
const workerOkProgress = [];
const workerOkDone = [];
await new Promise(resolve => {
    workerDispatch.image2mesh({
        png: validPng,
        settings: { device: { bedDepth: 100, bedWidth: 100 } }
    }, {
        data(payload) { workerOkProgress.push(payload); },
        done(payload, transfer) { workerOkDone.push({ payload, transfer }); resolve(); }
    });
});
assert.ok(workerOkProgress.some(entry => entry.progress !== undefined));
assert.equal(workerOkDone.length, 1);
assert.ok(workerOkDone[0].payload.vertices instanceof Float32Array);
assert.equal(workerOkDone[0].transfer[0], workerOkDone[0].payload.vertices.buffer);

// 7. Verify src/kiri/app/workers.js client.image2mesh invokes onerror on reply.error
//    and clears running tasks so client.isBusy() returns false.
const clientSent = [];
let fakeWorkerInstance = null;
const clientSelf = {
    debug: false,
    createWorker() {
        fakeWorkerInstance = {
            terminated: false,
            onmessage: null,
            terminate() { this.terminated = true; },
            postMessage(msg, transfer) { clientSent.push({ msg, transfer }); }
        };
        return fakeWorkerInstance;
    }
};
const { namespace: workersNs } = await loadModule('../src/kiri/app/workers.js', {
    './api.js': { api: { widgets: { all: () => [] } } },
    '../core/utils.js': { noop: () => {} },
    '../core/codec.js': { codec: {} },
    './widget.js': { Widget: class {} },
    '../core/print.js': { newPrint: () => ({}) }
}, {
    self: clientSelf,
    console,
    Date,
    Object,
    Promise
});

const { client } = workersNs;
client.start();
const fakePngBuf = new ArrayBuffer(4);
const progressEvents = [];
const outputEvents = [];
const errorEvents = [];

client.image2mesh(
    { png: fakePngBuf },
    pct => progressEvents.push(pct),
    verts => outputEvents.push(verts),
    err => errorEvents.push(err)
);
assert.equal(clientSent.length, 1);
assert.equal(clientSent[0].msg.task, 'image2mesh');
assert.equal(clientSent[0].transfer.length, 1);
assert.equal(clientSent[0].transfer[0], fakePngBuf);
assert.equal(client.isBusy(), true);

// Feed worker error reply (from step 6) into client.onmessage.
const firstSeq = clientSent[0].msg.seq;
fakeWorkerInstance.onmessage({
    data: { seq: firstSeq, task: 'image2mesh', done: true, time_recv: Date.now(), data: workerErrReplies[0].payload }
});
assert.deepEqual(errorEvents, [workerErrReplies[0].payload.error]);
assert.equal(outputEvents.length, 0, 'output must not fire when reply.error is present');
assert.equal(client.isBusy(), false, 'completed error reply must clear busy state');

// Error reply with both error and vertices still routes to onerror, never output.
client.image2mesh(
    { png: fakePngBuf },
    () => {},
    verts => outputEvents.push(verts),
    err => errorEvents.push(err)
);
const secondSeq = clientSent[1].msg.seq;
fakeWorkerInstance.onmessage({
    data: { seq: secondSeq, task: 'image2mesh', done: true, time_recv: Date.now(), data: { error: 'bad img', vertices: new Float32Array([1]) } }
});
assert.equal(errorEvents.length, 2);
assert.equal(outputEvents.length, 0);

// Missing onerror callback does not throw when reply.error arrives.
client.image2mesh({ png: fakePngBuf }, () => {}, () => {});
const thirdSeq = clientSent[2].msg.seq;
assert.doesNotThrow(() => {
    fakeWorkerInstance.onmessage({
        data: { seq: thirdSeq, task: 'image2mesh', done: true, time_recv: Date.now(), data: { error: 'ignored' } }
    });
});

// Progress and vertices route properly on success.
client.image2mesh(
    { png: fakePngBuf },
    pct => progressEvents.push(pct),
    verts => outputEvents.push(verts),
    err => errorEvents.push(err)
);
const fourthSeq = clientSent[3].msg.seq;
fakeWorkerInstance.onmessage({
    data: { seq: fourthSeq, task: 'image2mesh', done: false, time_recv: Date.now(), data: { progress: 0.5 } }
});
const okVerts = new Float32Array([1, 2, 3]);
fakeWorkerInstance.onmessage({
    data: { seq: fourthSeq, task: 'image2mesh', done: true, time_recv: Date.now(), data: { vertices: okVerts } }
});
assert.deepEqual(progressEvents, [0.5]);
assert.equal(outputEvents.length, 1);
assert.equal(outputEvents[0], okVerts);

// 8. Verify src/kiri/app/image.js loadImage error callback clears busy spinner and alerts user.
const domElements = new Map();
function getEl(id) {
    if (!domElements.has(id)) {
        domElements.set(id, { id, innerHTML: '', value: '0', checked: false, focus() {}, onclick: null, onkeypress: null });
    }
    return domElements.get(id);
}
const busyCalls = [];
const alertCalls = [];
const addedWidgets = [];
const modalCalls = [];
let capturedImage2MeshArgs = null;
const scheduledTimers = [];

const { namespace: imageNs } = await loadModule('../src/kiri/app/image.js', {
    '../../moto/webui.js': { $: getEl },
    './api.js': {
        api: {
            client: {
                image2mesh(info, onProgress, onOutput, onError) {
                    capturedImage2MeshArgs = { info, onProgress, onOutput, onError };
                }
            },
            show: {
                busy(val) { busyCalls.push(val); },
                alert(msg) { alertCalls.push(msg); }
            },
            modal: {
                show(name) { modalCalls.push(['show', name]); },
                hide() { modalCalls.push(['hide']); }
            },
            uc: {
                confirm: async () => true
            }
        }
    },
    './widget.js': {
        newWidget() {
            return {
                meta: {},
                loadedVertices: null,
                loadVertices(vertices) { this.loadedVertices = vertices; return this; }
            };
        }
    },
    './platform.js': {
        platform: {
            add(widget) { addedWidgets.push(widget); }
        }
    },
    './conf/manager.js': {
        settings: {
            get: () => ({ device: { bedWidth: 200, bedDepth: 200 } })
        }
    }
}, {
    Date,
    Object,
    parseInt,
    setTimeout(fn) {
        scheduledTimers.push(fn);
        return scheduledTimers.length;
    }
});

imageNs.image.dialog(new ArrayBuffer(8), 'heightmap.png');
assert.deepEqual(modalCalls, [['show', 'any']]);
const okButtonEntry = [...domElements.entries()].find(([id]) => id.startsWith('img-convert-ok-'));
assert.ok(okButtonEntry, 'dialog must create convert button');
okButtonEntry[1].onclick();
while (scheduledTimers.length) {
    scheduledTimers.shift()();
}
assert.ok(capturedImage2MeshArgs, 'convert button must invoke api.client.image2mesh');
assert.equal(typeof capturedImage2MeshArgs.onError, 'function', 'loadImage must pass an error handler');

// Progress sets busy text; error hides busy overlay and alerts error message.
capturedImage2MeshArgs.onProgress();
assert.deepEqual(busyCalls, ['converting']);
capturedImage2MeshArgs.onError('Corrupt PNG payload');
assert.deepEqual(busyCalls, ['converting', false]);
assert.deepEqual(alertCalls, ['Corrupt PNG payload']);
assert.equal(addedWidgets.length, 0);

// Output hides busy overlay, loads vertices, preserves filename, and adds widget.
const meshVerts = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
capturedImage2MeshArgs.onOutput(meshVerts);
assert.deepEqual(busyCalls, ['converting', false, false]);
assert.equal(addedWidgets.length, 1);
assert.equal(addedWidgets[0].meta.file, 'heightmap.png');
assert.equal(addedWidgets[0].loadedVertices, meshVerts);

console.log('load-png tests passed');

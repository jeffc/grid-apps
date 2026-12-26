// Run with: node --experimental-vm-modules test/worker-dispatch.mjs
// Covers run-15: gerber2mesh send.done, dispatch.png PNG import/transfer/error paths,
// invalid slice/prepare drivers calling send.done({ error }), setPrint null/disposeSafeEval guards,
// and belt rotate exact-0 miny preservation.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const validPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC';

const { PNG } = await import('../src/ext/pngjs.esm.js');
globalThis.self = { navigator: { hardwareConcurrency: 1 }, postMessage() {} };
globalThis.atob = value => Buffer.from(value, 'base64').toString('binary');

const source = await readFile(new URL('../src/kiri/run/worker.js', import.meta.url), 'utf8');
const workerModule = new vm.SourceTextModule(source);

function createFakeWidget(id, group) {
    const widget = {
        id,
        group,
        moved: [],
        rotated: null,
        setInWorker() { return this; },
        loadVertices(vertices) { this.vertices = vertices; return this; },
        moveMesh(dx, dy, dz) { this.moved.push([dx, dy, dz]); },
        rotate(rx, ry, rz, first, second) { this.rotated = [rx, ry, rz, first, second]; }
    };
    group.push(widget);
    return widget;
}

const mocks = {
    '../../add/array.js': {},
    '../../add/class.js': {},
    '../../add/three.js': {},
    '../../geo/base.js': { base: { config: {} }, util: { time: () => 0 } },
    '../core/codec.js': { codec: {} },
    '../../ext/jszip-esm.js': { JSZip: class {} },
    '../../load/png.js': { load: {} },
    '../../ext/pngjs.esm.js': { PNG },
    '../../geo/point.js': { newPoint: () => ({}) },
    '../core/print.js': { newPrint: () => ({}) },
    '../../geo/polygons.js': { polygons: {} },
    '../../gpu/raster.js': { RasterPath: class {} },
    '../core/render.js': { render: () => {} },
    '../../moto/license.js': { version: 'test' },
    '../../geo/wasm.js': { wasm_ctrl: {} },
    '../core/widget.js': { Widget: { Groups: { clear() {} } }, newWidget: createFakeWidget },
    '../../load/gbr.js': { toMesh: () => new Float32Array([1, 2, 3]) },
    '../mode/cam/work/init-work.js': { CAM: { init() {} } },
    '../mode/drag/init-work.js': { DRAG: { init() {} } },
    '../mode/fdm/work/init-work.js': { FDM: { init() {} } },
    '../mode/laser/init-work.js': { LASER: { init() {} } },
    '../mode/sla/work/init-work.js': { SLA: { init() {} } },
    '../mode/wedm/init-work.js': { WEDM: { init() {} } },
    '../mode/wjet/init-work.js': { WJET: { init() {} } }
};
await workerModule.link(specifier => {
    const exportsMap = mocks[specifier];
    assert.ok(exportsMap, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(exportsMap), function () {
        for (const [key, value] of Object.entries(exportsMap)) {
            this.setExport(key, value);
        }
    });
});
await workerModule.evaluate();
const workerApi = globalThis.self.kiri_worker;
const dispatch = workerApi.dispatch;

// 1. gerber2mesh calls send.done (not send.data) with vertices and transfers ArrayBuffer.
{
    const dataReplies = [];
    let doneReply = null;
    dispatch.gerber2mesh('', {
        data(payload) { dataReplies.push(payload); },
        done(payload, transfer) { doneReply = { payload, transfer }; }
    });
    assert.ok(doneReply, 'gerber2mesh must call send.done');
    assert.ok(doneReply.payload.vertices instanceof Float32Array);
    assert.ok(doneReply.transfer[0] instanceof ArrayBuffer);
    assert.ok(
        !dataReplies.some(payload => payload && 'vertices' in payload),
        'gerber2mesh must not emit vertices through send.data'
    );
}

// 2. Invalid slice and prepare drivers call send.done({ error }), including a driver with prepare but no slice.
{
    for (const task of ['slice', 'prepare']) {
        let doneReply = null;
        dispatch[task]({ id: 'w', settings: { mode: 'BOGUS' } }, {
            data() {},
            done(payload) { doneReply = payload; }
        });
        assert.ok(doneReply && doneReply.error, `${task} must reply with done({ error }) for unknown mode`);
    }

    workerApi.drivers.PREP_ONLY = { prepare: () => Promise.resolve() };
    let sliceDone = null;
    dispatch.slice({ id: 'w', settings: { mode: 'PREP_ONLY' } }, {
        data() {},
        done(payload) { sliceDone = payload; }
    });
    assert.deepEqual(sliceDone, { error: 'invalid print driver: PREP_ONLY' });
    delete workerApi.drivers.PREP_ONLY;
}

// 3. dispatch.png handles missing snapshot, corrupt PNG bytes, and valid PNG buffer transfer.
{
    dispatch.snap(null, { data() {}, done() {} });
    let missingSnapReply = null;
    dispatch.png({}, {
        data() {},
        done(payload) { missingSnapReply = payload; }
    });
    assert.deepEqual(missingSnapReply, { error: 'missing snapshot' });

    const corruptB64 = Buffer.from('not-a-valid-png').toString('base64');
    dispatch.snap({ url: `data:image/png;base64,${corruptB64}` }, { data() {}, done() {} });
    const corruptReply = await new Promise(resolve => {
        dispatch.png({}, {
            data() {},
            done(payload) { resolve(payload); }
        });
    });
    assert.ok(corruptReply && typeof corruptReply.error === 'string' && corruptReply.error.length > 0);
    assert.equal('png' in corruptReply, false);

    dispatch.snap({ url: `data:image/png;base64,${validPngB64}` }, { data() {}, done() {} });
    const pngReply = await new Promise(resolve => {
        dispatch.png({}, {
            data() {},
            done(payload, transfer) { resolve({ payload, transfer }); }
        });
    });
    assert.ok(pngReply.payload.png instanceof Uint8Array);
    assert.ok(pngReply.transfer[0] instanceof ArrayBuffer, 'must transfer ArrayBuffer, not Uint8Array');
}

// 4. dispatch.prepare handles null current.print and setPrint handles objects lacking disposeSafeEval.
{
    workerApi.drivers.TEST_PREP = { prepare: () => Promise.resolve() };

    workerApi.current.print = null;
    const nullPrintReply = await new Promise(resolve => {
        dispatch.prepare({ settings: { mode: 'TEST_PREP', controller: { units: 'mm' } } }, {
            data() {},
            done(payload) { resolve(payload); }
        });
    });
    assert.deepEqual(nullPrintReply, { done: true, minSpeed: 0, maxSpeed: 0 });
    assert.equal(workerApi.current.print, null, 'prepare must not replace null print with {}');

    workerApi.current.print = { minSpeed: 25.4, maxSpeed: 50.8 };
    const unitScaledReply = await new Promise(resolve => {
        dispatch.prepare({ settings: { mode: 'TEST_PREP', controller: { units: 'in' } } }, {
            data() {},
            done(payload) { resolve(payload); }
        });
    });
    assert.equal(unitScaledReply.done, true);
    assert.ok(Math.abs(unitScaledReply.minSpeed - 1) < 1e-6);
    assert.ok(Math.abs(unitScaledReply.maxSpeed - 2) < 1e-6);

    // clear() calls setPrint(null), which must not throw when disposeSafeEval is missing.
    assert.doesNotThrow(() => dispatch.clear({}, { data() {}, done() {} }));
    assert.equal(workerApi.current.print, null);

    // When disposeSafeEval exists, setPrint(null) invokes it.
    let disposed = 0;
    workerApi.current.print = { disposeSafeEval() { disposed++; } };
    dispatch.clear({}, { data() {}, done() {} });
    assert.equal(disposed, 1);

    delete workerApi.drivers.TEST_PREP;
}

// 5. Belt rotate preserves exact 0 miny across multiple widgets in the same group.
{
    dispatch.clear({}, { data() {}, done() {} });
    dispatch.sync({
        id: 'w1',
        group: 'belt-g',
        vertices: new Float32Array([0, 0, 0, 1, 0, 0]),
        meta: {},
        anno: {},
        track: { pos: { x: 10, y: 5 } }
    }, { data() {}, done() {} });
    dispatch.sync({
        id: 'w2',
        group: 'belt-g',
        vertices: new Float32Array([0, 5, 0, 1, 10, 0]),
        meta: {},
        anno: {},
        track: { pos: { x: 10, y: 5 } }
    }, { data() {}, done() {} });

    const emittedData = [];
    let rotateDone = null;
    dispatch.rotate({
        settings: {
            device: { bedBelt: true, bedDepth: 100 },
            process: { sliceAngle: 45, beltAnchor: 2 }
        }
    }, {
        data(payload) { emittedData.push(payload); },
        done(payload) { rotateDone = payload; }
    });

    assert.deepEqual(rotateDone, {});
    assert.equal(emittedData.length, 1);
    const belt = emittedData[0].belt;
    assert.equal(belt.dy, -2, 'miny=0 must be preserved so dy = -0 - beltAnchor');
    assert.equal(belt.ypos, 57, 'ypos = bedDepth/2 + track.pos.y + miny + yoff');
    assert.deepEqual(workerApi.cache.w1.moved, [[0, 0, 0]]);
    assert.deepEqual(workerApi.cache.w2.moved, [[0, 0, 0]]);
}

console.log('worker-dispatch tests passed');

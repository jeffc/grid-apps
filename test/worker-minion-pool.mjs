// Run with: node --experimental-vm-modules test/worker-minion-pool.mjs
// Covers run-13 (broadcast/stop/start on busy minions), run-14 (minion errors reply and reject),
// and run-17 (fill output when concurrent < 2, clip/sliceZ return after reject without queuing).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const spawnedWorkers = [];
class FakeWorker {
    constructor() {
        this.messages = [];
        this.terminated = false;
        this.onmessage = null;
        spawnedWorkers.push(this);
    }
    postMessage(message, transferList) {
        this.messages.push({ message, transferList });
    }
    terminate() {
        this.terminated = true;
    }
}

async function loadWorker(hardwareConcurrency, { polygonPointsCount = 0 } = {}) {
    spawnedWorkers.length = 0;
    globalThis.Worker = FakeWorker;
    globalThis.self = {
        navigator: { hardwareConcurrency },
        Worker: FakeWorker,
        postMessage() {}
    };
    const source = await readFile(new URL('../src/kiri/run/worker.js', import.meta.url), 'utf8');
    const workerModule = new vm.SourceTextModule(source);
    const mocks = {
        '../../add/array.js': {},
        '../../add/class.js': {},
        '../../add/three.js': {},
        '../../geo/base.js': { base: { config: {} }, util: { time: () => 0 } },
        '../core/codec.js': {
            codec: {
                encode: value => value,
                decode: value => value,
                encodePointArray2D: value => value,
                toCodable: value => value
            }
        },
        '../../ext/jszip-esm.js': { JSZip: class {} },
        '../../load/png.js': { load: {} },
        '../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../core/print.js': { newPrint: () => ({}) },
        '../../geo/polygons.js': {
            polygons: {
                fillArea(_polys, _angle, _spacing, output) {
                    output.push('seg1', 'seg2');
                    return output;
                },
                flatten: value => value,
                points: () => polygonPointsCount
            }
        },
        '../../gpu/raster.js': { RasterPath: class {} },
        '../core/render.js': { render: () => {} },
        '../../moto/license.js': { version: 'test' },
        '../../geo/wasm.js': { wasm_ctrl: { enable() {}, disable() {} } },
        '../core/widget.js': { Widget: { Groups: { clear() {} } }, newWidget: () => ({}) },
        '../../load/gbr.js': { toMesh: () => ({}) },
        '../mode/cam/work/init-work.js': { CAM: { init() {} } },
        '../mode/drag/init-work.js': { DRAG: { init() {} } },
        '../mode/fdm/work/init-work.js': { FDM: { init() {} } },
        '../mode/laser/init-work.js': { LASER: { init() {} } },
        '../mode/sla/work/init-work.js': { SLA: { init() {} } },
        '../mode/wedm/init-work.js': { WEDM: { init() {} } },
        '../mode/wjet/init-work.js': { WJET: { init() {} } },
        '../../ext/pngjs.esm.js': { PNG: class {} }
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
    return globalThis.self.kiri_worker;
}

async function loadMinion({
    sliceZHandler,
    camSliceHandler,
    unionHandler
}) {
    const postedReplies = [];
    globalThis.self = {
        ClipperLib: {
            ClipType: {},
            PolyType: {},
            PolyFillType: {}
        },
        postMessage(message, transferList) {
            postedReplies.push({ message, transferList });
        }
    };
    class FakeCamSlicer {
        sliceBucket(bucket, opt, onSlice) {
            return camSliceHandler(bucket, opt, onSlice);
        }
    }
    const source = await readFile(new URL('../src/kiri/run/minion.js', import.meta.url), 'utf8');
    const minionModule = new vm.SourceTextModule(source);
    const mocks = {
        '../../ext/clip2.js': {},
        '../../ext/earcut.js': {},
        '../../add/array.js': {},
        '../../add/class.js': {},
        '../../add/three.js': {},
        '../../geo/base.js': { base: { config: { clipper: 1000 } } },
        '../core/codec.js': {
            codec: {
                encode: value => value,
                decode: value => value,
                encodePointArray: value => value,
                decodePointArray2D: value => value
            },
            encode: value => value,
            encodePointArray: value => value
        },
        '../mode/fdm/work/post.js': { layerProcessTop: () => {} },
        '../../geo/point.js': {
            newPoint: (x, y, z) => ({
                x, y, z,
                round() { return this; }
            })
        },
        '../core/widget.js': { newWidget: () => ({ computeShadowAtZ: () => [] }) },
        '../../geo/polygons.js': {
            polygons: {
                subtract: () => {},
                union: unionHandler || (polys => polys),
                fillArea: () => [],
                fromClipperNode: () => []
            }
        },
        '../../geo/slicer.js': {
            sliceZ: sliceZHandler || (async () => {}),
            sliceConnect: () => []
        },
        '../mode/cam/work/slicer-cam.js': { Slicer: FakeCamSlicer },
        '../mode/cam/work/slicer-topo.js': { Slicer: class {} },
        '../mode/cam/work/topo3.js': { Probe: class {}, Trace: class {}, raster_slice: () => {} },
        '../mode/cam/work/topo4.js': { Topo: class {}, rotatePoints: () => {} },
        '../../geo/wasm.js': { wasm_ctrl: { enable() {}, disable() {} } }
    };
    await minionModule.link(specifier => {
        const exportsMap = mocks[specifier];
        assert.ok(exportsMap, `unexpected import ${specifier}`);
        return new vm.SyntheticModule(Object.keys(exportsMap), function () {
            for (const [key, value] of Object.entries(exportsMap)) {
                this.setExport(key, value);
            }
        });
    });
    await minionModule.evaluate();
    return {
        onmessage: globalThis.self.onmessage,
        postedReplies
    };
}

function findDispatchedMessage(cmd) {
    return spawnedWorkers
        .flatMap(worker => worker.messages.map(entry => ({ worker, ...entry })))
        .findLast(entry => entry.message.cmd === cmd);
}

// 1. Multi-worker pool: broadcast/config reach busy workers, start() ignores duplicate calls
// when all workers are busy, error replies recycle workers, and stop() cleans busy and idle workers.
{
    const workerApi = await loadWorker(4, { polygonPointsCount: 1000 });
    const minwork = workerApi.minions;
    minwork.start('./minion.js');
    assert.equal(spawnedWorkers.length, 4);

    // Put all 4 workers in flight so the idle `minions` array is empty.
    const inflight = [
        minwork.queueAsync({ cmd: 'clip' }),
        minwork.queueAsync({ cmd: 'clip' }),
        minwork.queueAsync({ cmd: 'clip' }),
        minwork.queueAsync({ cmd: 'clip' })
    ];
    assert.equal(minwork.running, 0, 'all spawned workers should currently be busy');

    // Calling start() while all workers are busy must not spawn a duplicate pool.
    minwork.start('./minion.js');
    assert.equal(spawnedWorkers.length, 4, 'start() must check allMinions, not only idle minions');

    // Direct broadcast must reach every busy worker.
    minwork.broadcast('cam_shadow_stack', { key: 'probe' });
    for (const worker of spawnedWorkers) {
        assert.ok(
            worker.messages.some(entry => entry.message.cmd === 'cam_shadow_stack' && entry.message.key === 'probe'),
            'broadcast() must reach busy workers'
        );
    }

    // dispatch.config must also broadcast to busy workers.
    let configDone = false;
    workerApi.dispatch.config({ base: { testSetting: 42 } }, { done: () => { configDone = true; } });
    assert.equal(configDone, true);
    for (const worker of spawnedWorkers) {
        assert.ok(
            worker.messages.some(entry => entry.message.cmd === 'config' && entry.message.base?.testSetting === 42),
            'dispatch.config must broadcast config updates to busy workers'
        );
    }

    // Error reply must reject the caller and return worker #0 to the idle pool.
    const firstBusyMsg = spawnedWorkers[0].messages.find(entry => entry.message.cmd === 'clip').message;
    spawnedWorkers[0].onmessage({ data: { seq: firstBusyMsg.seq, error: 'bad polys' } });
    await assert.rejects(() => inflight[0], /bad polys/);
    assert.equal(minwork.running, 1, 'error reply must return worker to idle pool');

    // Error reply on a task without onerror logs instead of throwing and still returns the worker.
    const loggedErrors = [];
    const originalConsoleError = console.error;
    console.error = entry => loggedErrors.push(entry);
    try {
        minwork.queue({ cmd: 'no_onerror_task' }, () => {
            assert.fail('ondone must not run on error reply');
        });
        const noOnerrorEntry = findDispatchedMessage('no_onerror_task');
        assert.ok(noOnerrorEntry);
        noOnerrorEntry.worker.onmessage({ data: { seq: noOnerrorEntry.message.seq, error: 'unhandled failure' } });
        assert.equal(loggedErrors.length, 1);
        assert.equal(loggedErrors[0].error, 'unhandled failure');
        assert.equal(minwork.running, 1, 'worker must return to idle pool even without onerror');
    } finally {
        console.error = originalConsoleError;
    }

    // Queue extra items beyond pool size, then stop() to verify all workers terminate,
    // idle count resets to 0, and both in-flight and queued tasks reject.
    const extraPromises = [1, 2, 3, 4, 5].map(() => minwork.queueAsync({ cmd: 'fill' }));
    minwork.stop();
    assert.ok(spawnedWorkers.every(worker => worker.terminated), 'stop() must terminate busy and idle minions');
    assert.equal(minwork.running, 0, 'stop() must not return terminated workers to idle list');
    for (const pendingPromise of inflight.slice(1)) {
        await assert.rejects(() => pendingPromise, /stopped/);
    }
    for (const extraPromise of extraPromises) {
        await assert.rejects(() => extraPromise, /stopped/);
    }
}

// 1b. Error propagation through subtract, union, fill, clip, and sliceZ on clean pools.
{
    const methodCases = [
        {
            name: 'subtract',
            cmd: 'subtract',
            invoke: minwork => minwork.subtract({
                a: [1, 2, 3, 4],
                b: [5, 6, 7, 8],
                outA: [],
                outB: [],
                z: 0,
                area: 1,
                wasm: false
            })
        },
        {
            name: 'union',
            cmd: 'union',
            invoke: minwork => minwork.union([1, 2, 3, 4, 5, 6, 7, 8], 0.1)
        },
        {
            name: 'fill',
            cmd: 'fill',
            invoke: minwork => minwork.fill([], 45, 0.4, [])
        },
        {
            name: 'clip',
            cmd: 'clip',
            invoke: minwork => minwork.clip({ z: 0, tops: [] }, [], [])
        },
        {
            name: 'sliceZ',
            cmd: 'sliceZ',
            invoke: minwork => minwork.sliceZ(1.0, [{ x: 0, y: 0, z: 1 }], {})
        }
    ];
    for (const testCase of methodCases) {
        const workerApi = await loadWorker(4, { polygonPointsCount: 1000 });
        const minwork = workerApi.minions;
        minwork.start('./minion.js');
        const taskPromise = testCase.invoke(minwork);
        const dispatched = findDispatchedMessage(testCase.cmd);
        assert.ok(dispatched, `${testCase.name} should dispatch '${testCase.cmd}'`);
        dispatched.worker.onmessage({
            data: { seq: dispatched.message.seq, error: `${testCase.name} boom` }
        });
        await assert.rejects(() => taskPromise, new RegExp(`${testCase.name} boom`));
    }
}

// 2. Single-threaded fallback (concurrent < 2): fill mutates output;
// clip/sliceZ reject with exact message and return before calling queue() (run-17).
{
    const workerApi = await loadWorker(1);
    const minwork = workerApi.minions;
    const output = [];
    const fillResult = await minwork.fill([], 45, 0.4, output);
    assert.equal(fillResult, output);
    assert.deepEqual(output, ['seg1', 'seg2']);

    let queueCalls = 0;
    const originalQueue = minwork.queue;
    minwork.queue = (...args) => {
        queueCalls++;
        return originalQueue.apply(minwork, args);
    };
    try {
        await assert.rejects(
            () => minwork.clip({ z: 0, tops: [] }, [], []),
            /^concurrent clip unavailable$/
        );
        await assert.rejects(
            () => minwork.sliceZ(0, [], {}),
            /^concurrent slice unavailable$/
        );
        assert.equal(queueCalls, 0, 'clip and sliceZ must return after reject() without queuing');
    } finally {
        minwork.queue = originalQueue;
    }
}

// 3. Execute src/kiri/run/minion.js directly to verify sync dispatch throws,
// sliceZ state.zeros transfer array + async rejection, and cam_slice async rejection (run-14).
{
    const minion = await loadMinion({
        unionHandler() {
            throw new Error('sync union failure');
        },
        sliceZHandler(z, _points, options) {
            if (z < 0) {
                return Promise.reject(new Error('async sliceZ failure'));
            }
            options.each({ z, lines: ['drop'] });
            return Promise.resolve();
        },
        camSliceHandler() {
            return Promise.reject(new Error('async cam_slice failure'));
        }
    });

    // Synchronous throw during dispatch with a seq must reply with { seq, error }.
    minion.onmessage({ data: { cmd: 'union', seq: 11, polys: [{ id: 1 }] } });
    assert.deepEqual(minion.postedReplies.at(-1), {
        message: { seq: 11, error: 'Error: sync union failure' },
        transferList: undefined
    });

    // Synchronous throw without a seq must not post an undefined-seq reply.
    const countBeforeNoSeq = minion.postedReplies.length;
    minion.onmessage({ data: { cmd: 'union', polys: [{ id: 1 }] } });
    assert.equal(minion.postedReplies.length, countBeforeNoSeq);

    // sliceZ success must pass state.zeros array (not undefined) as the transfer list.
    minion.onmessage({ data: { cmd: 'sliceZ', seq: 12, z: 1.5, points: [0, 0, 1], options: {} } });
    await new Promise(resolve => setImmediate(resolve));
    const sliceSuccessReply = minion.postedReplies.find(entry => entry.message.seq === 12);
    assert.ok(sliceSuccessReply, 'sliceZ success must reply');
    assert.ok(Array.isArray(sliceSuccessReply.transferList), 'sliceZ must pass state.zeros array to reply()');
    assert.equal('lines' in sliceSuccessReply.message.output[0], false, 'sliceZ must strip lines before reply');

    // sliceZ async rejection must reply with { seq, error }.
    minion.onmessage({ data: { cmd: 'sliceZ', seq: 13, z: -1, points: [0, 0, 1], options: {} } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(minion.postedReplies.find(entry => entry.message.seq === 13), {
        message: { seq: 13, error: 'Error: async sliceZ failure' },
        transferList: undefined
    });

    // cam_slice async rejection must reply with { seq, error }.
    minion.onmessage({ data: { cmd: 'cam_slice_init' } });
    minion.onmessage({ data: { cmd: 'cam_slice', seq: 14, bucket: {}, opt: {} } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(minion.postedReplies.find(entry => entry.message.seq === 14), {
        message: { seq: 14, error: 'Error: async cam_slice failure' },
        transferList: undefined
    });
}

console.log('worker-minion-pool tests passed');

// Run with: node --experimental-vm-modules test/cam-shadow-stack-pool.mjs
// Verifies Widget.computeShadowStack falls back locally when no minion workers exist,
// skips empty zlist cleanly, and keeps dispatching to busy/active pools (cam-17).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = {};
globalThis.THREE = {
    Vector3: class {
        constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    },
    computeFaceNormal: () => ({ x: 0, y: 0, z: 1 }),
};

const widgetSource = await readFile(new URL('../src/kiri/core/widget.js', import.meta.url), 'utf8');
const widgetMod = new vm.SourceTextModule(widgetSource);
const imports = [...new Set([...widgetSource.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]))];
const mocks = {
    '../core/codec.js': { decode: v => v },
    '../../mesh/util.js': { util: {} },
    '../../mesh/tool.js': { tool: {} },
    '../../geo/points.js': { verticesToPoints: () => [] },
    '../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../geo/polygons.js': { polygons: { union: () => [], unionFaces: () => [], offset: p => p, subtract: () => [] } },
    '../../geo/slicer.js': { checkOverUnderOn: () => {}, intersectPoints: () => [] },
};
await widgetMod.link(specifier => {
    const values = mocks[specifier];
    if (values) {
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        });
    }
    assert.fail(`unexpected import ${specifier} in widget.js: ${imports.join(', ')}`);
});
await widgetMod.evaluate();
const { Widget } = widgetMod.namespace;

function makeWidget() {
    const w = new Widget();
    w.cache = { shadow: { 0: [], 1: [], 2: [] } };
    w.getGeoVertices = () => new Float32Array();
    w.getBoundingBox = () => ({ min: { z: 0 }, max: { z: 2 } });
    return w;
}

// 1. Empty pool (poolSize=0, running=0) completes locally instead of hanging
{
    self.kiri_worker = {
        minions: {
            poolSize: 0,
            running: 0,
            broadcast() { throw new Error('must not broadcast when pool is empty'); },
            queueAsync() { return new Promise(() => {}); }, // would hang forever
        },
    };
    const w = makeWidget();
    const progressVals = [];
    await w.computeShadowStack([1, 2], p => progressVals.push(p));
    assert.ok(Array.isArray(w.cache.shadow_stack[1 - 0.005]));
    assert.ok(Array.isArray(w.cache.shadow_stack[2 - 0.005]));
    assert.equal(progressVals.at(-1), 1);
}

// 2. Missing self.kiri_worker completes locally
{
    delete self.kiri_worker;
    const w = makeWidget();
    await w.computeShadowStack([1], () => {});
    assert.ok(Array.isArray(w.cache.shadow_stack[1 - 0.005]));
}

// 3. Empty zlist returns immediately without touching minions
{
    let touched = false;
    self.kiri_worker = {
        minions: {
            poolSize: 4,
            running: 4,
            broadcast() { touched = true; },
            queueAsync() { touched = true; return Promise.resolve({ data: [] }); },
        },
    };
    const w = makeWidget();
    await w.computeShadowStack([], () => {});
    assert.equal(touched, false);
}

// 4. Busy pool (poolSize=4, running=0) still dispatches to minions
{
    const queued = [];
    const broadcasts = [];
    self.kiri_worker = {
        minions: {
            poolSize: 4,
            running: 0,
            broadcast(cmd, data) { broadcasts.push({ cmd, clear: Boolean(data?.clear) }); },
            queueAsync(work) { queued.push(work); return Promise.resolve({ data: ['ok'] }); },
        },
    };
    const w = makeWidget();
    await w.computeShadowStack([1, 2], () => {});
    assert.equal(queued.length, 2, 'busy pool should still use minion queue');
    assert.equal(broadcasts.length, 2);
    assert.deepEqual(w.cache.shadow_stack[1 - 0.005], ['ok']);
}

// 5. Fallback when minion stub omits poolSize (running: 0 falls back locally, running: 1 dispatches)
{
    self.kiri_worker = {
        minions: {
            running: 0,
            broadcast() { throw new Error('must not broadcast when running=0 and poolSize is omitted'); },
            queueAsync() { return new Promise(() => {}); },
        },
    };
    const wLocal = makeWidget();
    await wLocal.computeShadowStack([1], () => {});
    assert.ok(Array.isArray(wLocal.cache.shadow_stack[1 - 0.005]));

    const queued = [];
    const broadcasts = [];
    self.kiri_worker = {
        minions: {
            running: 1,
            broadcast(cmd, data) { broadcasts.push({ cmd, clear: Boolean(data?.clear) }); },
            queueAsync(work) { queued.push(work); return Promise.resolve({ data: ['via-running'] }); },
        },
    };
    const wRemote = makeWidget();
    await wRemote.computeShadowStack([1], () => {});
    assert.equal(queued.length, 1, 'stub with running=1 and no poolSize should dispatch to minion queue');
    assert.equal(broadcasts.length, 2);
    assert.deepEqual(wRemote.cache.shadow_stack[1 - 0.005], ['via-running']);
}

// 6. Execute worker.js minwork with a mock Worker class to verify poolSize transitions
{
    const spawnedWorkers = [];
    class MockWorker {
        constructor(url, opts) {
            this.url = url;
            this.opts = opts;
            this.posted = [];
            this.terminated = false;
            spawnedWorkers.push(this);
        }
        postMessage(msg) { this.posted.push(msg); }
        terminate() { this.terminated = true; }
    }
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const prevWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: { hardwareConcurrency: 4 },
    });
    Object.defineProperty(globalThis, 'Worker', {
        configurable: true,
        writable: true,
        value: MockWorker,
    });
    self.navigator = globalThis.navigator;
    self.Worker = MockWorker;
    delete self.kiri_worker;

    try {
        const noop = () => {};
        const mockDriver = { init: noop };
        const workerMocks = {
            '../../add/array.js': {},
            '../../add/class.js': {},
            '../../add/three.js': {},
            '../../geo/base.js': { base: {}, util: { time: () => 0 } },
            '../core/codec.js': { codec: {} },
            '../../ext/jszip-esm.js': { JSZip: class {} },
            '../../load/png.js': { load: noop },
            '../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
            '../core/print.js': { newPrint: noop },
            '../../geo/polygons.js': { polygons: {} },
            '../../gpu/raster.js': { RasterPath: class {} },
            '../core/render.js': { render: noop },
            '../../moto/license.js': { version: 'test' },
            '../../geo/wasm.js': { wasm_ctrl: {} },
            '../core/widget.js': { Widget, newWidget: () => new Widget() },
            '../../load/gbr.js': { toMesh: noop },
            '../mode/cam/work/init-work.js': { CAM: mockDriver },
            '../mode/drag/init-work.js': { DRAG: mockDriver },
            '../mode/fdm/work/init-work.js': { FDM: mockDriver },
            '../mode/laser/init-work.js': { LASER: mockDriver },
            '../mode/sla/work/init-work.js': { SLA: mockDriver },
            '../mode/wedm/init-work.js': { WEDM: mockDriver },
            '../mode/wjet/init-work.js': { WJET: mockDriver },
            '../../ext/pngjs.esm.js': { PNG: class {} },
        };
        const workerSource = await readFile(new URL('../src/kiri/run/worker.js', import.meta.url), 'utf8');
        const workerMod = new vm.SourceTextModule(workerSource);
        await workerMod.link(specifier => {
            const values = workerMocks[specifier];
            assert.ok(values, `unexpected import ${specifier} in worker.js`);
            return new vm.SyntheticModule(Object.keys(values), function () {
                for (const [key, value] of Object.entries(values)) this.setExport(key, value);
            });
        });
        await workerMod.evaluate();

        const { minions } = self.kiri_worker;
        assert.equal(minions.concurrent, 4);
        assert.equal(minions.running, 0);
        assert.equal(minions.poolSize, 0, 'poolSize must start at 0 before start()');

        minions.start('./mock-minion.js');
        assert.equal(spawnedWorkers.length, 4);
        assert.equal(minions.running, 4);
        assert.equal(minions.poolSize, 4, 'start() must set poolSize to spawned worker count');

        // Dispatch 4 concurrent jobs so every worker is busy (running === 0) while poolSize stays 4
        const doneSeqs = [];
        for (let i = 0; i < 4; i++) {
            minions.queue({ cmd: 'cam_shadow_z', id: i }, data => doneSeqs.push(data.seq));
        }
        assert.equal(minions.running, 0, 'all workers should be shifted out while busy');
        assert.equal(minions.poolSize, 4, 'poolSize must remain 4 while all workers are busy');

        // Complete all 4 jobs so workers return to the idle pool before stop()
        for (const worker of spawnedWorkers) {
            const workMsg = worker.posted.find(m => m.cmd === 'cam_shadow_z');
            assert.ok(workMsg, 'each busy worker should receive a queued message');
            worker.onmessage({ data: { seq: workMsg.seq } });
        }
        assert.equal(doneSeqs.length, 4);
        assert.equal(minions.running, 4);
        assert.equal(minions.poolSize, 4);

        minions.stop();
        assert.ok(spawnedWorkers.every(worker => worker.terminated), 'stop() must terminate every worker');
        assert.equal(minions.running, 0);
        assert.equal(minions.poolSize, 0, 'stop() must reset poolSize to 0');
    } finally {
        if (prevNavigator) {
            Object.defineProperty(globalThis, 'navigator', prevNavigator);
        } else {
            delete globalThis.navigator;
        }
        if (prevWorker) {
            Object.defineProperty(globalThis, 'Worker', prevWorker);
        } else {
            delete globalThis.Worker;
        }
    }
}

console.log('cam-shadow-stack-pool: PASS');

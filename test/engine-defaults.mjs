// Run with: node --experimental-vm-modules test/engine-defaults.mjs
// Covers run-12: cloned real conf.defaults, setMode preserving settings,
// slice()->slicePost() ordering, and cli.js calling setMode before overrides.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

await import('../src/add/array.js');
const { conf } = await import('../src/kiri/app/conf/defaults.js');
const realDefaults = conf.defaults;
const originalFdmBedWidth = realDefaults.fdm.d.bedWidth;
const originalFdmSliceHeight = realDefaults.fdm.p.sliceHeight;
const originalCamBedWidth = realDefaults.cam.d.bedWidth;

let events = [];
let sliceBehavior = null;
const mockClient = {
    setWorkPath() {},
    setPoolPath() {},
    restart() {},
    pool: { start() {}, stop() {} },
    clear() {},
    sync() {},
    rotate() {},
    slicePre(_s, cb) { cb(); },
    slice(_s, _w, cb) { sliceBehavior(cb); },
    slicePost(_s, cb) {
        events.push('slicePost.start');
        setTimeout(() => {
            events.push('slicePost.done');
            cb();
        }, 10);
    },
    prepare(_s, _u, cb) { cb({ done: true }); },
    export(_s, cb) { cb({ line: 'G1 X0' }); }
};

const engineSrc = await readFile(new URL('../src/kiri/run/engine.js', import.meta.url), 'utf8');
const engineMod = new vm.SourceTextModule(engineSrc);
const mocks = {
    '../../add/array.js': {},
    '../../add/class.js': {},
    '../../add/three.js': {},
    '../app/api.js': { api: {} },
    '../app/conf/defaults.js': { conf },
    '../app/workers.js': { client: mockClient },
    '../../load/file.js': { load: {} },
    '../app/widget.js': { newWidget: () => ({ id: 'w1' }) },
    '../mode/laser/init-work.js': { LASER: {} },
};
await engineMod.link(specifier => {
    const vals = mocks[specifier];
    assert.ok(vals, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    });
});
await engineMod.evaluate();
const { Engine } = engineMod.namespace;

// 1. Mutating device/process on Engine A does not pollute real conf.defaults or Engine B.
const engineA = new Engine();
engineA.setDevice({ bedWidth: 999 }).setProcess({ sliceHeight: 0.4 });
const engineB = new Engine();
assert.equal(realDefaults.fdm.d.bedWidth, originalFdmBedWidth);
assert.equal(engineB.settings.device.bedWidth, originalFdmBedWidth);
assert.equal(engineB.settings.process.sliceHeight, originalFdmSliceHeight);

// 2. setMode('FDM') preserves configured device/render/controller/filter.
const engineC = new Engine();
engineC.setDevice({ bedWidth: 777 }).setRender(true).setController({ threaded: false }).setMode('FDM');
assert.equal(engineC.settings.device.bedWidth, 777);
assert.equal(engineC.settings.render, true);
assert.equal(engineC.settings.controller.threaded, false);
assert.equal(engineC.settings.filter.FDM, 'internal');

// Switching to CAM loads fresh cloned CAM defaults without wiping render/controller.
engineC.setMode('CAM');
assert.equal(engineC.settings.device.bedWidth, originalCamBedWidth);
assert.equal(engineC.settings.render, true);
assert.equal(engineC.settings.controller.threaded, false);
engineC.setDevice({ bedWidth: 555 });
assert.equal(realDefaults.cam.d.bedWidth, originalCamBedWidth);

// 3. slice() resolves only after slicePost completes.
events = [];
sliceBehavior = cb => cb({ done: true });
await engineA.slice().then(() => events.push('slice.resolved'));
assert.deepEqual(events, ['slicePost.start', 'slicePost.done', 'slice.resolved']);

// 4. slice() error skips slicePost even if worker follows error with done.
events = [];
sliceBehavior = cb => {
    cb({ error: 'boom' });
    cb({ done: true });
};
await assert.rejects(() => engineA.slice(), /boom/);
assert.deepEqual(events, []);

// 5. Execute src/kiri/run/cli.js and verify setMode(device.mode) runs before
//    setDevice/setProcess/setTools so CAM JSON overrides are preserved.
const cliSrc = await readFile(new URL('../src/kiri/run/cli.js', import.meta.url), 'utf8');
const cliCallOrder = [];
const cliEngine = new Engine();
cliEngine.parse = async () => cliEngine;
const origSetMode = cliEngine.setMode.bind(cliEngine);
const origSetDevice = cliEngine.setDevice.bind(cliEngine);
const origSetProcess = cliEngine.setProcess.bind(cliEngine);
const origSetTools = cliEngine.setTools.bind(cliEngine);
cliEngine.setMode = mode => { cliCallOrder.push('setMode'); return origSetMode(mode); };
cliEngine.setDevice = dev => { cliCallOrder.push('setDevice'); return origSetDevice(dev); };
cliEngine.setProcess = proc => { cliCallOrder.push('setProcess'); return origSetProcess(proc); };
cliEngine.setTools = tools => { cliCallOrder.push('setTools'); return origSetTools(tools); };
cliEngine.slice = async () => { cliCallOrder.push('slice'); return cliEngine; };
cliEngine.prepare = async () => { cliCallOrder.push('prepare'); return cliEngine; };

let resolveCliDone = null;
let rejectCliDone = null;
const cliDone = new Promise((resolve, reject) => {
    resolveCliDone = resolve;
    rejectCliDone = reject;
});
cliEngine.export = async () => {
    cliCallOrder.push('export');
    resolveCliDone();
    return 'G1 X0';
};

const cliDevice = { mode: 'CAM', bedWidth: 612, bedDepth: 488 };
const cliProcess = { camZBottom: -5 };
const cliTools = [{ id: 1, name: 'endmill' }];
const virtualFiles = {
    'src/cli/kiri-source.json': JSON.stringify(['stub']),
    'src/cli/kiri-cam-tools.json': JSON.stringify(cliTools),
    'src/cli/kiri-fdm-device.json': JSON.stringify(cliDevice),
    'src/cli/kiri-fdm-process.json': JSON.stringify(cliProcess),
    'src/cli/kiri-controller.json': JSON.stringify({}),
    'src/stub.js': 'self.kiri = globalThis.__cliKiriStub;',
    'web/obj/cube.stl': Buffer.from([1, 2, 3])
};
const cliErrors = [];
const cliProcessObj = {
    argv: ['node', 'cli.js', '--dir=/virtual'],
    cwd: () => '/virtual',
    on() {},
    exit() {},
    stdout: { write() {} },
    stderr: { write(msg) { cliErrors.push(String(msg)); rejectCliDone(new Error(String(msg))); } },
};
const cliCtx = vm.createContext({
    Buffer,
    Uint8Array,
    Promise,
    Object,
    Array,
    Math,
    Date,
    parseFloat,
    setImmediate,
    setTimeout,
    process: cliProcessObj,
    URL,
    Proxy,
    console: {
        log(entry) {
            if (entry && entry.error) {
                cliErrors.push(entry.error);
                rejectCliDone(entry.error);
            }
        },
        trace() {}
    }
});
const cliFs = {
    readFileSync(filePath) {
        const match = Object.entries(virtualFiles).find(([suffix]) => filePath.endsWith(suffix));
        assert.ok(match, `unexpected cli readFileSync path: ${filePath}`);
        const content = match[1];
        return Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    },
    existsSync(filePath) {
        return Object.keys(virtualFiles).some(suffix => filePath.endsWith(suffix));
    },
    writeFileSync() {}
};
const cliPath = await import('node:path');
const cliMod = new vm.SourceTextModule(cliSrc, {
    context: cliCtx,
    identifier: 'src/kiri/run/cli.js',
    initializeImportMeta(meta) {
        meta.dirname = '/virtual/src/kiri/run';
    },
    async importModuleDynamically(specifier) {
        if (specifier.endsWith('/kiri-work.js')) {
            const mod = new vm.SyntheticModule([], function () {}, { context: cliCtx });
            await mod.link(() => {});
            await mod.evaluate();
            return mod;
        }
        if (specifier.endsWith('/kiri-eng.js')) {
            const mod = new vm.SyntheticModule(['newEngine'], function () {
                this.setExport('newEngine', () => cliEngine);
            }, { context: cliCtx });
            await mod.link(() => {});
            await mod.evaluate();
            return mod;
        }
        throw new Error(`unexpected dynamic import in cli.js: ${specifier}`);
    }
});
await cliMod.link(specifier => {
    if (specifier === 'fs') {
        return new vm.SyntheticModule(['default'], function () { this.setExport('default', cliFs); }, { context: cliCtx });
    }
    if (specifier === 'path') {
        return new vm.SyntheticModule(['default'], function () { this.setExport('default', cliPath.default); }, { context: cliCtx });
    }
    throw new Error(`unexpected import in cli.js: ${specifier}`);
});
await cliMod.evaluate();
await cliDone;
assert.deepEqual(cliErrors, []);
assert.deepEqual(
    cliCallOrder,
    ['setMode', 'setDevice', 'setProcess', 'setTools', 'slice', 'prepare', 'export']
);
assert.equal(cliEngine.settings.mode, 'CAM');
assert.equal(cliEngine.settings.device.bedWidth, 612, 'CAM device override must survive setMode');
assert.equal(cliEngine.settings.process.camZBottom, -5, 'CAM process override must survive setMode');
assert.equal(cliEngine.settings.tools.length, 1);
assert.equal(cliEngine.settings.tools[0].id, 1);
assert.equal(cliEngine.settings.tools[0].name, 'endmill');
assert.equal(realDefaults.cam.d.bedWidth, originalCamBedWidth);

console.log('engine-defaults tests passed');

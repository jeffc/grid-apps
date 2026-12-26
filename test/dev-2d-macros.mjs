// Run with: node --experimental-vm-modules test/dev-2d-macros.mjs
// Verify 2D mode macro selection (dev-02) and gcodePre {power} expansion (dev-03).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = {};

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

const { LASER } = await loadWithMocks('../src/kiri/mode/laser/init-work.js', {
    '../../../geo/base.js': { base: { util: { round: (n, d) => Number(n.toFixed(d)) } } },
    '../../app/pack.js': { Packer: class {} },
    '../../../geo/bounds.js': { newBounds: () => ({ update() {} }) },
    '../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../../core/print.js': { newPrint: () => ({}) },
    '../../../geo/polygons.js': { polygons: {} },
    '../../core/render.js': { render: {} },
    '../../../geo/slicer.js': { slicer: {} },
    '../../core/slice.js': { newSlice: () => ({}) },
    '../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../../load/obj.js': { encode: () => '' },
});

const { conf } = await loadWithMocks('../src/kiri/app/conf/defaults.js', {});

async function loadJson(relPath) {
    return JSON.parse(await readFile(new URL(relPath, import.meta.url), 'utf8'));
}

function makeOutput() {
    return [
        [
            { point: { x: 0, y: 0, z: 0 }, emit: 0, thick: 1 },
            { point: { x: 10, y: 0, z: 0 }, emit: 1, thick: 1 },
            { point: { x: 10, y: 10, z: 0 }, emit: 1, thick: 1 },
        ],
    ];
}

function makeSettings(mode, device, processOverrides = {}) {
    return {
        mode,
        device,
        process: {
            ctOutPower: 80,
            ctOutSpeed: 1000,
            ctOriginCenter: true,
            ctOriginBounds: false,
            outputInvertX: false,
            outputInvertY: false,
            ctOutKnifeDepth: 1,
            ctOutKnifePasses: 1,
            ...processOverrides,
        },
    };
}

// --- dev-02: raw profile JSON keys, mode-specific cut macros, and device_from_code ---
const dragJson = await loadJson('../src/kiri/dev/drag/Any.Generic.DragKnife.json');
assert.deepEqual(dragJson['knife-dn'], [';; Z down'], 'DragKnife JSON must define knife-dn');
assert.deepEqual(dragJson['knife-up'], [';; Z up'], 'DragKnife JSON must define knife-up');
assert.equal('laser-on' in dragJson, false, 'DragKnife JSON must not define laser-on');
assert.equal('laser-off' in dragJson, false, 'DragKnife JSON must not define laser-off');

const dragDev = conf.device_from_code(dragJson, 'DRAG');
assert.deepEqual(dragDev.gcodeKnifeDn, [';; Z down']);
assert.deepEqual(dragDev.gcodeKnifeUp, [';; Z up']);
assert.equal(dragDev.gcodeLaserOn, undefined);
assert.equal(dragDev.gcodeLaserOff, undefined);

const wjetJson = await loadJson('../src/kiri/dev/wjet/Any.Generic.WaterJet.json');
assert.deepEqual(wjetJson['water-on'], ['M106 S{power}'], 'WaterJet JSON must define water-on');
assert.deepEqual(wjetJson['water-off'], ['M107'], 'WaterJet JSON must define water-off');
assert.equal('laser-on' in wjetJson, false, 'WaterJet JSON must not define laser-on');
assert.equal('laser-off' in wjetJson, false, 'WaterJet JSON must not define laser-off');

const wjetDev = conf.device_from_code(wjetJson, 'WJET');
assert.deepEqual(wjetDev.gcodeWaterOn, ['M106 S{power}']);
assert.deepEqual(wjetDev.gcodeWaterOff, ['M107']);
assert.equal(wjetDev.gcodeLaserOn, undefined);
assert.equal(wjetDev.gcodeLaserOff, undefined);

const hydroDev = await loadJson('../src/kiri/dev/wjet/HydroBLADE.json');
assert.deepEqual(hydroDev.gcodeWaterOn, ['M106 S{power}']);
assert.deepEqual(hydroDev.gcodeWaterOff, ['M107']);
assert.equal(hydroDev.gcodeLaserOn, undefined);
assert.equal(hydroDev.gcodeLaserOff, undefined);

// Pass converted stock devices straight into exportGCode without overriding macros
const dragStockGcode = LASER.exportGCode(makeSettings('DRAG', dragDev), makeOutput());
assert.ok(dragStockGcode.includes(';; Z down'), 'DRAG stock profile emits knife-dn');
assert.ok(dragStockGcode.includes(';; Z up'), 'DRAG stock profile emits knife-up');

const wjetStockGcode = LASER.exportGCode(makeSettings('WJET', wjetDev), makeOutput());
assert.ok(wjetStockGcode.includes('M106 S204.000'), 'WJET stock profile emits water-on with power');
assert.ok(wjetStockGcode.includes('M107'), 'WJET stock profile emits water-off');

const hydroStockGcode = LASER.exportGCode(makeSettings('WJET', hydroDev), makeOutput());
assert.ok(hydroStockGcode.includes('M106 S204.000'), 'HydroBLADE profile emits water-on with power');
assert.ok(hydroStockGcode.includes('M107'), 'HydroBLADE profile emits water-off');

const dragGcode = LASER.exportGCode(
    makeSettings('DRAG', {
        ...dragDev,
        gcodeLaserOn: ['M106 S{power}'],
        gcodeLaserOff: ['M107'],
        gcodeKnifeDn: [';; KNIFE_DOWN_CUSTOM'],
        gcodeKnifeUp: [';; KNIFE_UP_CUSTOM'],
    }),
    makeOutput(),
);
assert.ok(dragGcode.includes(';; KNIFE_DOWN_CUSTOM'), 'DRAG uses gcodeKnifeDn even when gcodeLaserOn is populated');
assert.ok(dragGcode.includes(';; KNIFE_UP_CUSTOM'), 'DRAG uses gcodeKnifeUp even when gcodeLaserOff is populated');
assert.ok(!dragGcode.includes('M106'), 'DRAG must not emit gcodeLaserOn');

const wjetGcode = LASER.exportGCode(
    makeSettings('WJET', {
        ...hydroDev,
        gcodeLaserOn: [],
        gcodeLaserOff: [],
        gcodeWaterOn: ['M8 ; water on {power}'],
        gcodeWaterOff: ['M9 ; water off'],
    }),
    makeOutput(),
);
assert.ok(wjetGcode.includes('M8 ; water on 204.000'), 'WJET uses gcodeWaterOn');
assert.ok(wjetGcode.includes('M9 ; water off'), 'WJET uses gcodeWaterOff');

// Explicit WEDM mode uses non-empty fallback when gcodeLaserOn/Off are empty
const wedmGcode = LASER.exportGCode(
    makeSettings('WEDM', {
        gcodeSpace: true,
        gcodePre: [],
        gcodePost: [],
        gcodeLaserOn: [],
        gcodeLaserOff: [],
        gcodeWaterOn: ['M8 ; wedm on'],
        gcodeWaterOff: ['M9 ; wedm off'],
    }),
    makeOutput(),
);
assert.ok(wedmGcode.includes('M8 ; wedm on'), 'WEDM fallback skips empty gcodeLaserOn');
assert.ok(wedmGcode.includes('M9 ; wedm off'), 'WEDM fallback skips empty gcodeLaserOff');

const modeAgnosticGcode = LASER.exportGCode(
    makeSettings('', {
        gcodeSpace: true,
        gcodePre: [],
        gcodePost: [],
        gcodeLaserOn: [],
        gcodeLaserOff: [],
        gcodeWaterOn: ['M8'],
        gcodeWaterOff: ['M9'],
    }),
    makeOutput(),
);
assert.ok(modeAgnosticGcode.includes('M8'), 'mode-agnostic fallback skips empty gcodeLaserOn');
assert.ok(modeAgnosticGcode.includes('M9'), 'mode-agnostic fallback skips empty gcodeLaserOff');

const laserEmptyGcode = LASER.exportGCode(
    makeSettings('LASER', {
        gcodeSpace: true,
        gcodePre: [],
        gcodePost: [],
        gcodeLaserOn: [],
        gcodeLaserOff: [],
        gcodeWaterOn: ['M8'],
        gcodeWaterOff: ['M9'],
        gcodeKnifeDn: [';; KNIFE_DOWN'],
        gcodeKnifeUp: [';; KNIFE_UP'],
    }),
    makeOutput(),
);
assert.ok(!laserEmptyGcode.includes('M8'), 'LASER with empty gcodeLaserOn must not fall through to waterjet');
assert.ok(!laserEmptyGcode.includes('KNIFE_DOWN'), 'LASER with empty gcodeLaserOn must not fall through to drag knife');

// --- dev-02: devices.js disables water/knife macro inputs for stock devices ---
const makeField = () => ({ disabled: false, checked: false, style: {}, innerText: '' });
const mockUi = new Proxy({
    devices: {
        save: makeField(),
        delete: makeField(),
        rename: makeField(),
        export: makeField(),
        add: makeField(),
    },
}, {
    get(target, prop) {
        if (!(prop in target)) {
            target[prop] = makeField();
        }
        return target[prop];
    },
});
let activeMode = 'WJET';
const mockConfState = {
    devices: {
        'My DragKnife': { ...dragJson, mode: 'DRAG' },
    },
    devproc: {},
    filter: { WJET: 'Any.Generic.WaterJet', DRAG: 'My DragKnife' },
    cdev: {},
    sproc: { WJET: {}, DRAG: {} },
    device: { bedBelt: false, useLaser: false },
};
const devMod = await loadWithMocks('../src/kiri/app/devices.js', {
    '../../moto/webui.js': { $: () => ({ style: {} }), h: {} },
    './api.js': {
        api: {
            mode: { get: () => activeMode, get_lower: () => activeMode.toLowerCase() },
            event: { emit() {}, settings() {} },
            lists: {},
            platform: { update_size() {}, update_origin() {}, update() {} },
            ui: mockUi,
            uc: { refresh() {} },
            space: { set_focus() {} },
            show: { alert() {} },
            function: { clear() {} },
        },
    },
    './conf/defaults.js': { conf },
    '../core/utils.js': { js2o: s => JSON.parse(s) },
    '../mode/sla/core/formats.js': { canEditSLAMachine: () => true },
    '../../moto/space.js': { space: { platform: { setBelt() {} }, view: { setHome() {} } } },
    '../../pack/kiri-devs.js': {
        devices: {
            wjet: { 'Any.Generic.WaterJet': wjetJson },
            drag: { 'Any.Generic.DragKnife': dragJson },
        },
    },
    './conf/manager.js': {
        settings: { sync: { get: async () => {}, put() {} } },
        conf: { get: () => mockConfState, update_fields() {}, update() {}, save() {}, load() {} },
    },
});

devMod.devices.select('Any.Generic.WaterJet');
assert.equal(mockUi.gcodeWaterOn.disabled, true, 'stock device must disable ui.gcodeWaterOn');
assert.equal(mockUi.gcodeWaterOff.disabled, true, 'stock device must disable ui.gcodeWaterOff');
assert.equal(mockUi.gcodeKnifeDn.disabled, true, 'stock device must disable ui.gcodeKnifeDn');
assert.equal(mockUi.gcodeKnifeUp.disabled, true, 'stock device must disable ui.gcodeKnifeUp');

activeMode = 'DRAG';
devMod.devices.select('My DragKnife');
assert.equal(mockUi.gcodeWaterOn.disabled, false, 'local device must enable ui.gcodeWaterOn');
assert.equal(mockUi.gcodeWaterOff.disabled, false, 'local device must enable ui.gcodeWaterOff');
assert.equal(mockUi.gcodeKnifeDn.disabled, false, 'local device must enable ui.gcodeKnifeDn');
assert.equal(mockUi.gcodeKnifeUp.disabled, false, 'local device must enable ui.gcodeKnifeUp');

// --- dev-03: {power} expansion in gcodePre (including repeated tokens) ---
for (const profile of ['Snapmaker.A250T.json', 'Snapmaker.A350T.json']) {
    const dev = conf.device_from_code(await loadJson(`../src/kiri/dev/laser/${profile}`), 'LASER');
    const gcode80 = LASER.exportGCode(makeSettings('LASER', dev, { ctOutPower: 80 }), makeOutput());
    assert.ok(!gcode80.includes('{power}'), `${profile} must not leave literal {power} at 80%`);
    assert.ok(gcode80.includes('M3 P204.000 S255'), `${profile} expands gcodePre {power} at 80%`);
    assert.ok(gcode80.includes('M3 P204.000\n'), `${profile} expands cut_on {power} at 80%`);

    const gcode100 = LASER.exportGCode(makeSettings('LASER', dev, { ctOutPower: 100 }), makeOutput());
    assert.ok(gcode100.includes('M3 P255.000 S255'), `${profile} expands gcodePre {power} at 100%`);
}

const repeatedPreGcode = LASER.exportGCode(
    makeSettings('LASER', {
        gcodeSpace: true,
        gcodePre: ['M3 P{power} S{power}'],
        gcodePost: [],
        gcodeLaserOn: ['M3 P{power}'],
        gcodeLaserOff: ['M5'],
    }, { ctOutPower: 50 }),
    makeOutput(),
);
assert.ok(repeatedPreGcode.includes('M3 P127.500 S127.500'), 'gcodePre must expand repeated {power} tokens');

console.log('dev-2d-macros: all assertions passed');

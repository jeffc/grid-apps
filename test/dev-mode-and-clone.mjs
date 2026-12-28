// Run with: node --experimental-vm-modules test/dev-mode-and-clone.mjs
// Verify cached mode switch UI sync & platform refresh (dev-05),
// unique cloneDevice copy names, and imported js2o in setDeviceCode (dev-06).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { canEditSLAMachine } from '../src/kiri/mode/sla/core/formats.js';

const elem = () => ({ checked: false, disabled: false, options: [], style: {}, innerText: '', classList: { add() {}, remove() {} } });
const domMap = {
    'laser-on': elem(),
    'laser-off': elem(),
    'gcode-edit': elem(),
    'set-tools': elem(),
    'dev-list': elem(),
    'mode-fdm': elem(),
    'mode-cam': elem(),
    'mode-sla': elem(),
    'mode-laser': elem(),
    'mode-drag': elem(),
    'mode-wjet': elem(),
    'mode-wedm': elem(),
};

// Explicit map of real UI controls from src/kiri/app/init/input.js and bind.js (no Proxy so typos fail loudly)
const editableFieldNames = [
    'gcodePre', 'gcodeOp', 'gcodePost', 'bedDepth', 'bedWidth', 'maxHeight',
    'useLaser', 'useIndexed', 'resolutionX', 'resolutionY',
    'deviceOrigin', 'deviceRound', 'deviceBelt', 'fwRetract',
    'deviceZMax', 'gcodeTime', 'gcodeFan', 'gcodeFeature',
    'gcodeTrack', 'gcodeLayer', 'extFilament', 'extNozzle',
    'spindleMax', 'gcodeSpindle', 'gcodeDwell', 'gcodeChange',
    'gcodeFExt', 'gcodeSpace', 'gcodeStrip', 'gcodeLaserOn',
    'gcodeLaserOff', 'gcodeWaterOn', 'gcodeWaterOff', 'gcodeKnifeDn', 'gcodeKnifeUp', 'laserMaxPower', 'extPrev', 'extNext',
    'extAdd', 'extDel', 'extOffsetX', 'extOffsetY',
];
const uiFields = {
    modeDevice: elem(),
    modeProfile: elem(),
    devices: {
        div: elem(),
        save: elem(),
        delete: elem(),
        rename: elem(),
        export: elem(),
        add: elem(),
    },
};
for (const fieldName of editableFieldNames) {
    uiFields[fieldName] = elem();
}

const storedDevices = {
    'My Test Printer': { bedWidth: 200, mode: 'FDM', deviceName: 'My Test Printer' },
    'My Local SLA': { bedWidth: 120, mode: 'SLA', deviceName: 'My Local SLA', slaFormat: 'cxdlp', slaMachineEditable: false },
    'My Editable SLA': { bedWidth: 140, mode: 'SLA', deviceName: 'My Editable SLA', slaFormat: 'vsla', slaMachineEditable: false },
    'StrDev': JSON.stringify({ internal: 0, bedWidth: 250, bedDepth: 210, bedBelt: false, originCenter: false }),
    'BadJsonDev': '{not valid json',
};
const cachedFdmDevice = {
    deviceName: 'My Test Printer',
    bedBelt: true,
    bedRound: true,
    originCenter: false,
    fwRetract: true,
    useIndexed: true,
    useLaser: true,
    noclone: true,
};
const currentConf = {
    mode: 'FDM',
    device: { ...storedDevices['My Test Printer'] },
    devices: storedDevices,
    filter: { FDM: 'My Test Printer', CAM: 'Any.Generic.Grbl', SLA: 'My Local SLA' },
    devproc: {},
    sproc: { FDM: {}, CAM: {}, SLA: {} },
    cdev: {
        CAM: {
            deviceName: 'Any.Generic.Grbl',
            bedBelt: false,
            bedRound: false,
            originCenter: false,
            fwRetract: false,
            useIndexed: false,
            useLaser: false,
            noclone: false,
            extruders: [{}, {}],
        },
        FDM: { ...cachedFdmDevice },
        SLA: {
            deviceName: 'My Local SLA',
            bedBelt: false,
            bedRound: false,
            originCenter: false,
            fwRetract: false,
            useIndexed: false,
            useLaser: false,
            slaFormat: 'cxdlp',
            slaMachineEditable: false,
        },
    },
};
const mockApi = {
    mode: { get: () => currentConf.mode, get_lower: () => currentConf.mode.toLowerCase() },
    clone: obj => JSON.parse(JSON.stringify(obj)),
    event: { emit() {}, settings() {} },
    lists: {},
    ui: uiFields,
    uc: { setVisible() {}, setMode() {}, refresh() {} },
    view: { set() {} },
    conf: { load() {}, save() {}, update_fields() {} },
    modal: { show() {}, is: () => false },
    space: { restore() {}, set_focus() {} },
    widgets: { all: () => [] },
    const: { SETUP: {} },
    show: { devices() {}, alert() {} },
    hide: { alert() {} },
    function: { clear() {} },
    feature: {},
    platform: { update_size() { sizeUpdates++; }, update_origin() {}, update() {}, update_selected() {} },
};
let sizeUpdates = 0;

// Load real src/kiri/core/utils.js so js2o matches production parsing and error-fallback behavior
const utilsSrc = await readFile(new URL('../src/kiri/core/utils.js', import.meta.url), 'utf8');
const utilsMod = new vm.SourceTextModule(utilsSrc);
const utilsMocks = {
    '../../moto/ajax.js': { ajax: { new: () => ({ request() {} }) } },
    '../../data/local.js': { local: { getItem: () => null } },
};
await utilsMod.link(specifier => {
    const values = utilsMocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await utilsMod.evaluate();

const devSrc = await readFile(new URL('../src/kiri/app/devices.js', import.meta.url), 'utf8');
const devMod = new vm.SourceTextModule(devSrc);
const devMocks = {
    '../../moto/webui.js': {
        $: id => {
            assert.ok(id in domMap, `unexpected dom id ${id}`);
            return domMap[id];
        },
        h: {
            option: value => ({ innerText: typeof value === 'string' ? value : value._ }),
            bind: (target, options) => { target.options = options; },
        },
    },
    './api.js': { api: mockApi },
    './conf/defaults.js': {
        conf: {
            defaults: { fdm: { d: {} }, cam: { d: {} }, sla: { d: {} } },
            // Mirror src/kiri/app/conf/defaults.js device_from_code object/internal/code handling
            device_from_code: code => {
                if (code && typeof code === 'object') {
                    if (code.internal >= 0) return code;
                    if (code.code) return code.code;
                    return { internal: 0, ...code };
                }
                return { internal: 0 };
            },
            fill_cull_once() {},
        },
    },
    '../mode/sla/core/formats.js': { canEditSLAMachine },
    '../../moto/space.js': { space: { platform: { setBelt() {} }, view: { setHome() {} } } },
    '../../pack/kiri-devs.js': { devices: { fdm: {}, cam: {}, sla: {} } },
    './conf/manager.js': {
        settings: {
            sync: { get: async () => {}, put() {} },
            get: () => currentConf,
            mode: () => currentConf.mode,
            proc: () => ({ processName: 'default' }),
        },
        conf: { get: () => currentConf, save() {}, load() {}, update() {}, update_fields() {} },
    },
    '../core/utils.js': { js2o: utilsMod.namespace.js2o },
};
await devMod.link(specifier => {
    const values = devMocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await devMod.evaluate();
const { device, devices } = devMod.namespace;
mockApi.devices = devices;
mockApi.device = device;

// --- dev-06: cloneDevice twice preserves first copy and creates unique second copy ---
device.clone();
assert.ok(storedDevices['My Test Printer copy'], 'first clone creates "My Test Printer copy"');
storedDevices['My Test Printer copy'].bedWidth = 123;
currentConf.filter.FDM = 'My Test Printer';
currentConf.device = { ...storedDevices['My Test Printer'] };
device.clone();
assert.equal(storedDevices['My Test Printer copy'].bedWidth, 123, 'second clone must not overwrite first copy');
assert.ok(storedDevices['My Test Printer copy 2'], 'second clone creates "My Test Printer copy 2"');
assert.equal(storedDevices['My Test Printer copy 2'].bedWidth, 200);

// --- dev-06: setDeviceCode parses string device profiles via real imported js2o ---
assert.doesNotThrow(() => devices.select('StrDev'), 'string device definition must not throw ReferenceError: js2o');
assert.equal(currentConf.device.bedWidth, 250);
// Malformed JSON falls back to null inside real js2o, then {} in setDeviceCode
const origConsoleLog = console.log;
console.log = () => {};
try {
    assert.doesNotThrow(() => devices.select('BadJsonDev'), 'malformed JSON string must fall back cleanly via js2o');
} finally {
    console.log = origConsoleLog;
}
assert.equal(currentConf.device.deviceName, 'BadJsonDev');
assert.equal(currentConf.device.internal, 0);

// --- dev-05: setMode refreshes checkboxes, edit locks, extruders, laser UI, and platform size ---
globalThis.document = { title: '' };
globalThis.Object.clone = obj => JSON.parse(JSON.stringify(obj));
const modeSrc = await readFile(new URL('../src/kiri/app/mode.js', import.meta.url), 'utf8');
const modeMod = new vm.SourceTextModule(modeSrc);
const modeMocks = {
    '../../moto/webui.js': {
        $: id => {
            assert.ok(id in domMap, `unexpected dom id ${id}`);
            return domMap[id];
        },
    },
    './api.js': { api: mockApi },
    './consts.js': { consts: { MODES: { FDM: 1, CAM: 2, SLA: 3 }, VIEWS: { ARRANGE: 1 } } },
    './conf/manager.js': { settings: { get: () => currentConf } },
    './modal.js': { modal: { is: () => false } },
    './platform.js': { platform: mockApi.platform },
    './selected.js': { selection: { update_bounds() {} } },
};
await modeMod.link(specifier => {
    const values = modeMocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await modeMod.evaluate();

// 1. Cached stock device in CAM mode: clears checkboxes, disables edits/local actions, sets customize label
for (const fieldName of editableFieldNames) {
    uiFields[fieldName].disabled = false;
}
uiFields.deviceBelt.checked = true;
uiFields.deviceRound.checked = true;
uiFields.deviceOrigin.checked = true;
uiFields.fwRetract.checked = true;
uiFields.useIndexed.checked = true;
uiFields.devices.save.disabled = false;
uiFields.devices.delete.disabled = false;
uiFields.devices.rename.disabled = false;
uiFields.devices.export.disabled = false;
uiFields.devices.add.disabled = true;
uiFields.devices.add.innerText = 'copy';
uiFields.devices.add.style.display = 'none';
domMap['laser-on'].style.display = 'flex';
domMap['laser-off'].style.display = 'flex';
sizeUpdates = 0;

modeMod.namespace.mode.set('CAM');
assert.equal(uiFields.deviceBelt.checked, false, 'cached CAM switch must clear stale deviceBelt');
assert.equal(uiFields.deviceRound.checked, false, 'cached CAM switch must clear stale deviceRound');
assert.equal(uiFields.deviceOrigin.checked, false, 'cached CAM switch must clear stale deviceOrigin');
assert.equal(uiFields.fwRetract.checked, false, 'cached CAM switch must clear stale fwRetract');
assert.equal(uiFields.useIndexed.checked, false, 'cached CAM switch must clear stale useIndexed');
assert.deepEqual(mockApi.lists.extruders, [{ id: 0, name: 0 }, { id: 1, name: 1 }], 'syncDeviceUI populates extruder list');
assert.equal(currentConf.device.internal, 0);
for (const fieldName of editableFieldNames) {
    assert.equal(uiFields[fieldName].disabled, true, `stock device must disable ${fieldName}`);
}
assert.equal(uiFields.devices.save.disabled, true);
assert.equal(uiFields.devices.delete.disabled, true);
assert.equal(uiFields.devices.rename.disabled, true);
assert.equal(uiFields.devices.export.disabled, true);
assert.equal(uiFields.devices.delete.style.display, 'none');
assert.equal(uiFields.devices.rename.style.display, 'none');
assert.equal(uiFields.devices.export.style.display, 'none');
assert.equal(uiFields.devices.add.innerText, 'customize');
assert.equal(uiFields.devices.add.style.display, '');
assert.equal(uiFields.devices.add.disabled, false);
assert.equal(domMap['laser-on'].style.display, 'none', 'cached CAM switch must refresh laser-on visibility');
assert.equal(domMap['laser-off'].style.display, 'none', 'cached CAM switch must refresh laser-off visibility');
assert.equal(sizeUpdates, 1, 'cached CAM switch must call platform.update_size()');

// 2. Cached local device in FDM mode: checks flags (bedRound sets deviceOrigin), enables edits, respects noclone
// Restore cached FDM profile because StrDev/BadJsonDev selection overwrote currentConf.cdev.FDM
currentConf.cdev.FDM = { ...cachedFdmDevice };
sizeUpdates = 0;
modeMod.namespace.mode.set('FDM');
assert.equal(uiFields.deviceBelt.checked, true);
assert.equal(uiFields.deviceRound.checked, true);
assert.equal(uiFields.deviceOrigin.checked, true, 'bedRound must force deviceOrigin checked');
assert.equal(uiFields.fwRetract.checked, true);
assert.equal(uiFields.useIndexed.checked, true);
for (const fieldName of editableFieldNames) {
    assert.equal(uiFields[fieldName].disabled, false, `local FDM device must enable ${fieldName}`);
}
assert.equal(uiFields.devices.save.disabled, false);
assert.equal(uiFields.devices.delete.disabled, false);
assert.equal(uiFields.devices.rename.disabled, false);
assert.equal(uiFields.devices.export.disabled, false);
assert.equal(uiFields.devices.delete.style.display, '');
assert.equal(uiFields.devices.rename.style.display, '');
assert.equal(uiFields.devices.export.style.display, '');
assert.equal(uiFields.devices.add.innerText, 'copy');
assert.equal(uiFields.devices.add.style.display, '');
assert.equal(uiFields.devices.add.disabled, true, 'noclone device must disable add button');
assert.equal(domMap['laser-on'].style.display, 'flex');
assert.equal(domMap['laser-off'].style.display, 'flex');
assert.equal(sizeUpdates, 1);

// 3. Cached local SLA device with non-editable format (canEditSLAMachine === false)
sizeUpdates = 0;
assert.equal(canEditSLAMachine(currentConf.cdev.SLA), false);
modeMod.namespace.mode.set('SLA');
for (const fieldName of editableFieldNames) {
    assert.equal(uiFields[fieldName].disabled, true, `read-only SLA device must disable ${fieldName}`);
}
assert.equal(uiFields.devices.save.disabled, true, 'read-only SLA device must disable save');
assert.equal(uiFields.devices.add.style.display, 'none', 'read-only SLA device must hide add/copy');
assert.equal(uiFields.devices.delete.disabled, false, 'local SLA device keeps delete enabled');
assert.equal(uiFields.devices.rename.disabled, false, 'local SLA device keeps rename enabled');
assert.equal(uiFields.devices.export.disabled, false, 'local SLA device keeps export enabled');
assert.equal(uiFields.devices.delete.style.display, '');
assert.equal(uiFields.devices.rename.style.display, '');
assert.equal(uiFields.devices.export.style.display, '');
assert.equal(sizeUpdates, 1);

// 4. Cached local SLA device with editable format (vsla -> canEditSLAMachine === true)
currentConf.cdev.SLA = { ...storedDevices['My Editable SLA'] };
assert.equal(canEditSLAMachine(currentConf.cdev.SLA), true);
sizeUpdates = 0;
modeMod.namespace.mode.set('SLA');
for (const fieldName of editableFieldNames) {
    assert.equal(uiFields[fieldName].disabled, false, `editable SLA device must enable ${fieldName}`);
}
assert.equal(uiFields.devices.save.disabled, false, 'editable SLA device must enable save');
assert.equal(uiFields.devices.add.style.display, '', 'editable SLA device must show add/copy');
assert.equal(sizeUpdates, 1);

console.log('dev-mode-and-clone: all assertions passed');

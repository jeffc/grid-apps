// Run with: node --experimental-vm-modules test/conf-settings-import.mjs
// Loads the real conf/manager.js and conf/defaults.js modules via vm.SourceTextModule
// to exercise zip error handling, workspace cdev filtering/normalization, save calls,
// embedded default profile renaming, and Prusa INI import confirmation paths.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = {};

// Track persistent localStorage state, UI callbacks, and call ordering across tests.
const storage = new Map();
const events = [];
let alerts = [];
let hidden = [];
let saveCalls = 0;
let showDevicesCalls = 0;
let showToolsCalls = 0;
let confShowCalls = 0;
let confirmPrompts = [];
let confirmResult = true;
let nextZipResult = null;
let nextZipReject = null;
let elementState = new Map();

// Flush chained native promises deterministically without fixed setTimeout delays.
async function flushMicrotasks(turns = 12) {
    for (let i = 0; i < turns; i++) {
        await Promise.resolve();
    }
}

// Clear recorded alerts, hidden alerts, and counters before each sub-test.
function resetTracking() {
    events.length = 0;
    alerts = [];
    hidden = [];
    saveCalls = 0;
    showDevicesCalls = 0;
    showToolsCalls = 0;
    confShowCalls = 0;
    confirmPrompts = [];
    confirmResult = true;
    elementState = new Map();
}

// Load real defaults.js so mutations to conf.template or normalize() are exercised directly.
const defaultsSource = await readFile(new URL('../src/kiri/app/conf/defaults.js', import.meta.url), 'utf8');
const defaultsModule = new vm.SourceTextModule(defaultsSource, { identifier: 'defaults.js' });
await defaultsModule.link(() => {
    throw new Error('Unexpected import from defaults.js');
});
await defaultsModule.evaluate();
const { conf } = defaultsModule.namespace;

const managerSource = await readFile(new URL('../src/kiri/app/conf/manager.js', import.meta.url), 'utf8');
const managerModule = new vm.SourceTextModule(managerSource, { identifier: 'manager.js' });

// Wire realistic production-shaped stubs matching each dependency contract used by manager.js.
const apiStub = {
    const: {
        LOCAL: false,
        LANG: { current: { dv_gr_ext: 'Extruder' } },
    },
    conf: {
        save() {
            saveCalls++;
            events.push('conf.save');
        },
        show() {
            confShowCalls++;
            events.push('conf.show');
        },
        update() {},
        update_fields() {},
    },
    show: {
        alert(message) {
            alerts.push(message);
            events.push(`show.alert:${message}`);
            return message;
        },
        devices() {
            showDevicesCalls++;
            events.push('show.devices');
        },
        tools() {
            showToolsCalls++;
            events.push('show.tools');
        },
    },
    hide: {
        alert(handle) {
            hidden.push(handle);
            events.push(`hide.alert:${handle}`);
        },
    },
    uc: {
        alert(message) {
            alerts.push(message);
            events.push(`uc.alert:${message}`);
        },
        confirm(message, buttons, input, opt) {
            confirmPrompts.push({ message, buttons, opt });
            events.push('uc.confirm');
            // Populate checkbox state from rendered HTML ids when testing the workspace import modal.
            if (opt?.pre) {
                const html = opt.pre.join('');
                for (const match of html.matchAll(/id="(kmz-import-([^"-]+)-[^"]+)"/g)) {
                    const [, id, key] = match;
                    if (!elementState.has(id)) {
                        elementState.set(id, { checked: true, key });
                    } else if (typeof elementState.get(id) === 'boolean') {
                        elementState.set(id, { checked: elementState.get(id), key });
                    }
                    // Allow tests to override selection by asset key (e.g., "devices": false).
                    if (elementState.has(`key:${key}`)) {
                        elementState.set(id, { checked: elementState.get(`key:${key}`), key });
                    }
                }
            }
            return Promise.resolve(confirmResult);
        },
    },
    ui: {
        sync() {
            events.push('ui.sync');
        },
    },
    space: {
        clear() {},
        restore(callback) {
            events.push('space.restore');
            if (callback) callback();
        },
        is_dark: () => false,
    },
    platform: {
        clear() {},
        add() {},
    },
    widgets: {
        all: () => [],
    },
    event: {
        emit() {},
    },
    mode: {
        get_id: () => 'FDM',
    },
    util: {
        b64enc: value => Buffer.from(JSON.stringify(value)).toString('base64'),
        b64dec: text => JSON.parse(Buffer.from(text, 'base64').toString('utf8')),
    },
};

const mocks = {
    '../../../moto/webui.js': {
        $: id => elementState.get(id) || { checked: true },
        h: {},
    },
    '../api.js': { api: apiStub },
    './defaults.js': { conf },
    '../../core/codec.js': {
        codec: {
            TYPE: { WIDGET: 100 },
            setFactory() {},
            decode: () => [],
            encode: () => [],
        },
    },
    '../../../moto/space.js': {
        space: {
            view: { save: () => ({}), load() {} },
            screenshot: () => null,
            info: {},
        },
    },
    '../../../data/local.js': {
        local: {
            getItem: key => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value),
            removeItem: key => storage.delete(key),
        },
    },
    '../widget.js': { newWidget: () => ({}) },
    '../../core/utils.js': {
        utils: {
            areEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
            ls2o: key => {
                const raw = storage.get(key);
                return raw ? JSON.parse(raw) : null;
            },
            js2o: text => {
                try {
                    return text ? JSON.parse(text) : null;
                } catch {
                    return null;
                }
            },
        },
    },
    '../../../moto/license.js': { version: 'test' },
    '../../../ext/jszip-esm.js': {
        JSZip: class {
            loadAsync() {
                return nextZipReject ? Promise.reject(nextZipReject) : Promise.resolve(nextZipResult);
            }
        },
    },
    '../color/schemes.js': {
        colorSchemeRegistry: { getScheme: () => ({ widget: { selected: [], deselected: [] } }) },
    },
};

await managerModule.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) {
            this.setExport(key, value);
        }
    });
});
await managerModule.evaluate();
const manager = managerModule.namespace.conf;

// Helper to build a realistic per-mode settings object using conf.template as the baseline.
function makeSettings(modeName, deviceOverrides = {}) {
    const settings = Object.clone(conf.template);
    settings.mode = modeName;
    for (const [mode, dev] of Object.entries(deviceOverrides)) {
        settings.cdev[mode] = dev;
    }
    return settings;
}

// 1a. settingsImportZip(): corrupt zip rejects in loadAsync().
resetTracking();
nextZipReject = new Error('bad zip');
nextZipResult = null;
manager.import_zip(new Uint8Array([1, 2, 3]), false);
await flushMicrotasks();
assert.deepEqual(hidden, ['Importing Workspace'], 'corrupt zip must dismiss progress alert');
assert.deepEqual(alerts, ['Importing Workspace', 'workspace load failed'], 'corrupt zip reports load failure');

// 1b. settingsImportZip(): archive missing workspace.json.
resetTracking();
nextZipReject = null;
nextZipResult = { files: {} };
manager.import_zip(new Uint8Array([]), false);
await flushMicrotasks();
assert.deepEqual(hidden, ['Importing Workspace'], 'missing workspace.json must dismiss progress alert');
assert.deepEqual(alerts, ['Importing Workspace', 'workspace missing workspace.json']);

// 1c. settingsImportZip(): entry.async('string') rejection is caught and dismisses alert.
resetTracking();
nextZipReject = null;
nextZipResult = {
    files: {
        'workspace.json': { async: () => Promise.reject(new Error('inflate failed')) },
    },
};
manager.import_zip(new Uint8Array([]), false);
await flushMicrotasks();
assert.deepEqual(hidden, ['Importing Workspace'], 'entry.async rejection must dismiss progress alert');
assert.deepEqual(alerts, ['Importing Workspace', 'workspace load failed']);

// 1d. settingsImportZip(): malformed JSON in workspace.json.
resetTracking();
nextZipResult = {
    files: {
        'workspace.json': { async: () => Promise.resolve('{bad') },
    },
};
manager.import_zip(new Uint8Array([]), false);
await flushMicrotasks();
assert.deepEqual(hidden, ['Importing Workspace'], 'bad JSON must dismiss progress alert');
assert.deepEqual(alerts, ['Importing Workspace', 'workspace JSON parse failed']);

// 1e. settingsImportZip(): valid zip with ask=true dismisses alert before settingsImportWorkspace
// runs the confirmation dialog and preserves ask=true (otherwise uc.confirm would not fire).
resetTracking();
const currentSettings = makeSettings('FDM', {
    FDM: { ...Object.clone(conf.defaults.fdm.d), deviceName: 'CurrentFDM' },
    WJET: { deviceName: 'CurrentWjet' },
    WEDM: { deviceName: 'CurrentWedm' },
});
currentSettings.devices = { CurrentFDM: { mode: 'FDM' } };
manager.put(currentSettings);
resetTracking();

const importedPayload = {
    time: 1700000000000,
    version: '4.7.4',
    settings: makeSettings('FDM', {
        FDM: { ...Object.clone(conf.defaults.fdm.d), deviceName: 'ImportedFDM' },
        WJET: { deviceName: 'ImportedWjet' },
        WEDM: { deviceName: 'ImportedWedm' },
    }),
};
importedPayload.settings.devices = { ImportedFDM: { mode: 'FDM' } };

// Uncheck "devices" so filterWorkspaceImport() keeps current.cdev (including WJET and WEDM).
elementState.set('key:devices', false);
nextZipResult = {
    files: {
        'workspace.json': { async: () => Promise.resolve(JSON.stringify(importedPayload)) },
    },
};
manager.import_zip(new Uint8Array([]), true);
await flushMicrotasks();
assert.deepEqual(alerts, ['Importing Workspace'], 'valid zip must emit only the progress alert');
assert.deepEqual(hidden, ['Importing Workspace'], 'valid zip must dismiss progress alert');
assert.equal(confirmPrompts.length, 1, 'ask=true must be forwarded to settingsImportWorkspace');
const hideIdx = events.indexOf('hide.alert:Importing Workspace');
const confirmIdx = events.indexOf('uc.confirm');
assert.ok(hideIdx >= 0 && confirmIdx > hideIdx, 'hide.alert must run before settingsImportWorkspace');
assert.equal(manager.get().cdev.FDM.deviceName, 'CurrentFDM', 'FDM cdev preserved when devices excluded');
assert.equal(manager.get().cdev.WJET.deviceName, 'CurrentWjet', 'WJET cdev preserved after normalize()');
assert.equal(manager.get().cdev.WEDM.deviceName, 'CurrentWedm', 'WEDM cdev preserved after normalize()');

// 1f. settingsImportZip(): valid zip with options.devices !== false imports new cdev including WJET and WEDM.
resetTracking();
elementState.set('key:devices', true);
nextZipResult = {
    files: {
        'workspace.json': { async: () => Promise.resolve(JSON.stringify(importedPayload)) },
    },
};
manager.import_zip(new Uint8Array([]), true);
await flushMicrotasks();
assert.equal(confirmPrompts.length, 1, 'confirm dialog runs when ask=true');
assert.equal(manager.get().cdev.FDM.deviceName, 'ImportedFDM', 'FDM cdev imported when devices included');
assert.equal(manager.get().cdev.WJET.deviceName, 'ImportedWjet', 'WJET cdev preserved from imported workspace');
assert.equal(manager.get().cdev.WEDM.deviceName, 'ImportedWedm', 'WEDM cdev preserved from imported workspace');

// 2a. settingsImport(): new device with embedded 'default' process renames before devset() and saves both.
resetTracking();
const newDeviceImport = {
    time: 1700000001000,
    device: 'MyPrinter',
    code: { mode: 'FDM', bedWidth: 250 },
    process: { processName: 'default', sliceHeight: 0.2 },
};
manager.import(newDeviceImport, false);
await flushMicrotasks();
assert.equal(manager.get().devices.MyPrinter.bedWidth, 250, 'new device stored');
assert.equal(manager.get().devproc.MyPrinter, 'MyPrinter', "embedded 'default' renamed before devset()");
assert.ok(manager.get().sproc.FDM.MyPrinter, 'embedded process stored under renamed key');
assert.equal(saveCalls, 2, 'devset() and procset() both call api.conf.save()');
assert.equal(showDevicesCalls, 1, 'show.devices() called once');
assert.equal(confShowCalls, 0, 'conf.show() skipped for embedded device process');

// 2b. settingsImport(): replacing an existing device prompts uc.confirm and saves only when confirmed.
resetTracking();
confirmResult = false;
manager.import({
    time: 1700000002000,
    device: 'MyPrinter',
    name: 'KeepOld',
    code: { mode: 'FDM', bedWidth: 999 },
}, false);
await flushMicrotasks();
assert.equal(confirmPrompts.length, 1, 'existing device triggers replace confirmation');
assert.match(confirmPrompts[0].message, /Replace device MyPrinter\?/);
assert.equal(manager.get().devices.MyPrinter.bedWidth, 250, 'declining replace keeps old device');
assert.equal(saveCalls, 0, 'declining replace does not call save()');

resetTracking();
confirmResult = true;
manager.import({
    time: 1700000003000,
    device: 'MyPrinter',
    name: 'UpdatedProfile',
    code: { mode: 'FDM', bedWidth: 310 },
}, false);
await flushMicrotasks();
assert.equal(confirmPrompts.length, 1, 'existing device triggers replace confirmation');
assert.equal(manager.get().devices.MyPrinter.bedWidth, 310, 'accepting replace updates device');
assert.equal(manager.get().devproc.MyPrinter, 'UpdatedProfile');
assert.equal(saveCalls, 1, 'accepting replace calls api.conf.save()');

// 2c. settingsImport(): standalone process import saves and opens conf.show().
resetTracking();
manager.import({
    time: 1700000004000,
    mode: 'FDM',
    name: 'FineProfile',
    process: { processName: 'FineProfile', sliceHeight: 0.12 },
}, false);
await flushMicrotasks();
assert.equal(manager.get().sproc.FDM.FineProfile.sliceHeight, 0.12);
assert.equal(saveCalls, 1, 'standalone process import calls api.conf.save()');
assert.equal(confShowCalls, 1, 'standalone process import calls api.conf.show()');

// 2d. settingsImport(): tools import appends non-duplicate tools and saves.
resetTracking();
const initialToolCount = manager.get().tools.length;
manager.import({
    time: 1700000005000,
    tools: [
        { id: 9901, name: 'Test Endmill' },
        { id: manager.get().tools[0].id, name: 'Duplicate Ignored' },
    ],
}, false);
await flushMicrotasks();
assert.equal(manager.get().tools.length, initialToolCount + 1, 'only new tool appended');
assert.equal(saveCalls, 1, 'tools import calls api.conf.save()');
assert.equal(showToolsCalls, 1, 'tools import calls api.show.tools()');

// 3. settingsPrusaConvert(): persists converted device and profile only when confirmed.
const prusaIni = [
    'printer_model = PrusaTest',
    'print_settings_id = Prusa02',
    'nozzle_diameter = 0.4',
    'bed_shape = 0x0,250x0,250x210,0x210',
    'max_print_height = 210',
    'start_gcode = G28',
    'end_gcode = M84',
    'perimeters = 3',
    'layer_height = 0.2',
    'perimeter_speed = 45',
    'travel_speed = 150',
    'temperature = 215',
    'bed_temperature = 60',
    'top_solid_layers = 4',
    'bottom_solid_layers = 3',
    'first_layer_height = 0.25',
    'first_layer_temperature = 220',
    'first_layer_speed = 50',
    'first_layer_bed_temperature = 65',
    'retract_length = 0.8',
    'retract_speed = 35',
].join('\n');

resetTracking();
confirmResult = false;
manager.import_prusa(prusaIni);
await flushMicrotasks();
assert.equal(confirmPrompts.length, 1);
assert.equal(manager.get().devices.PrusaTest, undefined, 'declining Prusa import skips device');
assert.equal(saveCalls, 0);

resetTracking();
confirmResult = true;
manager.import_prusa(prusaIni);
await flushMicrotasks();
assert.equal(confirmPrompts.length, 1);
assert.equal(manager.get().devices.PrusaTest.bedWidth, 250);
assert.equal(manager.get().devproc.PrusaTest, 'Prusa02');
assert.equal(manager.get().filter.FDM, 'PrusaTest');
assert.equal(manager.get().cproc.FDM, 'Prusa02');
assert.equal(saveCalls, 1, 'confirmed Prusa import calls api.conf.save()');
assert.equal(showDevicesCalls, 1, 'confirmed Prusa import calls api.show.devices()');

console.log('conf-settings-import: PASS');

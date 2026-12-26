// Run with: node --experimental-vm-modules test/ui-workspace-save-tabs-focus.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

function makeLinker(context, mocks) {
    return async spec => {
        const vals = mocks[spec];
        assert.ok(vals, `unexpected import: ${spec}`);
        return new vm.SyntheticModule(Object.keys(vals), function () {
            for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
        }, { context });
    };
}

// Controllable fake timers let tests verify pendingSaveTimers cleanup without real 1500ms waits.
let nextTimerId = 1;
const activeTimers = new Map();
const clearTimeoutCalls = [];
function fakeSetTimeout(fn) {
    const id = nextTimerId++;
    activeTimers.set(id, fn);
    return id;
}
function fakeClearTimeout(id) {
    clearTimeoutCalls.push(id);
    activeTimers.delete(id);
}
function fireAllTimers() {
    const callbacks = [...activeTimers.values()];
    activeTimers.clear();
    for (const callback of callbacks) callback();
}

// Async IndexedDB mock: queue put callbacks so tests observe in-flight puts like real src/data/index.js.
const pendingPuts = [];
const removes = [];
function resolveAllPuts() {
    const batch = pendingPuts.splice(0, pendingPuts.length);
    for (const entry of batch) entry.cb(true);
}

// --- Load real src/kiri/app/widget.js ---
const widgetSource = await readFile(new URL('../src/kiri/app/widget.js', import.meta.url), 'utf8');
const widgetCtx = vm.createContext({
    console,
    Date,
    Map,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    self: {
        kiri_catalog: {
            index: {
                put(key, val, cb) { pendingPuts.push({ key, val, cb }); },
                remove(key, cb) { removes.push(key); if (cb) cb(true); },
            }
        }
    }
});
class MockWidgetCore {
    constructor(id) {
        this.id = id;
        this.group = { id };
        this.meta = {};
        this.mesh = { id };
        this.track = { pos: { x: 0, y: 0, z: 0 }, synth: false };
    }
    annotations() { return {}; }
    getGeoVertices() { return []; }
    isSynth() { return this.track.synth ?? false; }
}
const widgetMod = new vm.SourceTextModule(widgetSource, { context: widgetCtx });
await widgetMod.link(makeLinker(widgetCtx, {
    '../core/widget.js': { Widget: MockWidgetCore },
    '../../geo/base.js': { util: {} },
    '../core/utils.js': { avgc: () => 0 },
    './color/schemes.js': { colorSchemeRegistry: {} },
    './state/visual.js': { VisualStateManager: class {} },
}));
await widgetMod.evaluate();
const { Widget, clearPendingSaveTimer } = widgetMod.namespace;
assert.equal(typeof clearPendingSaveTimer, 'function', 'widget.js must export clearPendingSaveTimer');

// --- Test 1: Widget.deleteFromState cancels pending debounced save timer ---
const doomed = new Widget('w-doomed');
doomed.saveState();
assert.ok(doomed._save_timer !== undefined);
assert.equal(activeTimers.size, 1);
Widget.deleteFromState('w-doomed');
assert.equal(activeTimers.size, 0, 'deleteFromState must cancel pending save timer');
assert.deepEqual(removes, ['ws-save-w-doomed']);
fireAllTimers();
assert.equal(pendingPuts.length, 0, 'cancelled save timer must not write to IndexedDB');

// --- Test 2: platformDelete cancels _save_timer and clears pendingSaveTimers entry ---
const platformSource = await readFile(new URL('../src/kiri/app/platform.js', import.meta.url), 'utf8');
const deletedFromApi = [];
const platformCtx = vm.createContext({
    console,
    Array,
    Map,
    Set,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
});
const platformMod = new vm.SourceTextModule(platformSource, { context: platformCtx });
await platformMod.link(makeLinker(platformCtx, {
    '../../moto/webui.js': { $: () => ({}), h: {} },
    '../core/utils.js': { ajax() {}, js2o: (s, d) => (s ? JSON.parse(s) : d) },
    './api.js': {
        api: {
            mode: { get_id: () => 0 },
            space: { is_dark: () => false, auto_save() {} },
            conf: { get: () => ({ device: {}, process: {}, controller: {}, stock: {}, bounds: {} }) },
            client: { clear: w => deletedFromApi.push(`client:${w.id}`) },
            widgets: { remove: w => deletedFromApi.push(`widgets:${w.id}`) },
            selection: { remove: w => deletedFromApi.push(`selection:${w.id}`) },
            view: { update_slider_max() {} },
            event: { emit() {} },
            feature: {},
        }
    },
    './consts.js': { MODES: { FDM: 0, CAM: 1, SLA: 2, LASER: 3, DRAG: 4, WJET: 5, WEDM: 6 } },
    './color/schemes.js': { colorSchemeRegistry: { getScheme: () => ({}) } },
    '../../load/file.js': { load() {} },
    '../../load/url.js': { load_url() {} },
    '../../geo/bounds.js': { newBounds: () => ({}) },
    './pack.js': { Packer: class {} },
    '../../moto/space.js': {
        space: {
            world: { remove() {} },
            update() {},
            platform: { update() {}, setFont() {}, showAxes() {}, showVolume() {} },
        }
    },
    '../../ext/three.js': { THREE: { Vector3: class { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } } } },
    './widget.js': {
        Widget: Object.assign(Widget, { Groups: { remove() {} } }),
        newWidget: widgetMod.namespace.newWidget,
        clearPendingSaveTimer,
    },
}));
await platformMod.evaluate();
const { platform } = platformMod.namespace;

const platformDoomed = new Widget('w-platform-del');
platformDoomed.saveState();
const scheduledTimer = platformDoomed._save_timer;
assert.ok(scheduledTimer !== undefined, 'platform test widget should have a pending timer');
assert.equal(activeTimers.size, 1);

const clearsBeforeDelete = clearTimeoutCalls.length;
// Pass defer=true to avoid stubbing unrelated post-delete layout/origin DOM routines.
platform.delete(platformDoomed, true);
assert.equal(platformDoomed._save_timer, undefined, 'platformDelete must clear widget._save_timer');
assert.equal(activeTimers.size, 0, 'platformDelete must cancel the scheduled timeout');
assert.ok(clearTimeoutCalls.slice(clearsBeforeDelete).includes(scheduledTimer));
assert.ok(deletedFromApi.includes('widgets:w-platform-del'));

// A subsequent deleteFromState must not find a stale entry in pendingSaveTimers.
const clearsAfterPlatformDelete = clearTimeoutCalls.length;
Widget.deleteFromState('w-platform-del');
assert.equal(
    clearTimeoutCalls.length,
    clearsAfterPlatformDelete,
    'pendingSaveTimers must not retain a stale entry after platformDelete'
);
fireAllTimers();
assert.equal(pendingPuts.length, 0, 'platform-deleted widget timer must not write to IndexedDB');

// --- Test 3: workspace.save excludes synth tabs, flushes IDB immediately, and waits for async puts before writing ws-widgets ---
const wsSource = await readFile(new URL('../src/kiri/app/workspace.js', import.meta.url), 'utf8');
const realWidget = new Widget('w-real');
realWidget.track.pos = { x: 10, y: 20, z: 30 };
realWidget.saveState(); // schedule debounce timer
assert.ok(realWidget._save_timer !== undefined);
const synthWidget = new Widget('w-tab');
synthWidget.track.synth = true;
const widgets = [realWidget, synthWidget];
const alerts = [];
const deleteFilterCalls = [];
const sdbStore = { 'ws-widgets': JSON.stringify(['w-real', 'w-old']) };
const focusCalls = [];
const wsCtx = vm.createContext({
    console,
    Array,
    Promise,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    self: { location: { search: '', reload() {} } },
});
const wsMod = new vm.SourceTextModule(wsSource, { context: wsCtx });
await wsMod.link(makeLinker(wsCtx, {
    '../../ext/three.js': { THREE: { Vector3: class { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } } } },
    './api.js': {
        api: {
            conf: { save() {}, get: () => ({ process: {} }) },
            widgets: {
                each: fn => widgets.forEach(fn),
                all: () => widgets,
                annotate: () => ({}),
            },
            show: { alert: (msg) => alerts.push(msg) },
        }
    },
    '../../data/local.js': {
        local: {
            getItem: k => sdbStore[k],
            setItem: (k, v) => { sdbStore[k] = v; },
        }
    },
    './files.js': {
        openFiles: () => ({
            deleteFilter(predicate, from, to) {
                deleteFilterCalls.push({ predicate, from, to });
            }
        })
    },
    './platform.js': { platform: { top_z: () => 40 } },
    './selected.js': { selection: {} },
    './conf/manager.js': { settings: { ctrl: () => ({}) } },
    '../../moto/space.js': {
        space: {
            platform: { setCenter() {} },
            view: { setFocus: v => focusCalls.push({ x: v.x, y: v.y, z: v.z }) },
        }
    },
    '../core/utils.js': {
        utils: {
            o2js: JSON.stringify,
            js2o: (s, d) => (s ? JSON.parse(s) : d),
            ls2o: () => [],
            parseOpt: () => ({}),
        }
    },
    './widget.js': { Widget },
    '../../data/index.js': { Index: class {} },
}));
await wsMod.evaluate();
const { workspace } = wsMod.namespace;

workspace.save(false);
// While the async IndexedDB put is still pending, timer is cleared, synth tab is skipped,
// ws-widgets is NOT yet overwritten, and the saved alert has NOT fired.
assert.equal(realWidget._save_timer, undefined, 'save timer cleared immediately');
assert.equal(activeTimers.size, 0, 'debounce timer must not remain queued after save');
assert.equal(pendingPuts.length, 1, 'real widget put started immediately');
assert.equal(pendingPuts[0].key, 'ws-save-w-real');
assert.ok(removes.includes('ws-save-w-old'));
assert.deepEqual(
    JSON.parse(sdbStore['ws-widgets']),
    ['w-real', 'w-old'],
    'ws-widgets must not be updated until async IndexedDB puts resolve'
);
assert.deepEqual(alerts, [], 'saved alert must wait until async IndexedDB puts resolve');

assert.equal(deleteFilterCalls.length, 1);
const [{ predicate, from, to }] = deleteFilterCalls;
assert.equal(from, 'ws-save-');
assert.equal(to, 'ws-savf');
assert.equal(predicate('ws-save-w-real'), false, 'saved real widget must be retained');
assert.equal(predicate('ws-save-w-old'), true, 'removed widget record must be pruned');
assert.equal(predicate('ws-save-w-tab'), true, 'synth tab record must be pruned');

// Resolve the async put and flush microtasks: now ws-widgets and toast commit.
resolveAllPuts();
await Promise.resolve();
await Promise.resolve();
assert.deepEqual(JSON.parse(sdbStore['ws-widgets']), ['w-real']);
assert.deepEqual(alerts, ['workspace saved']);

// --- Test 4: set_focus handles single widget, null, undefined, and empty array ---
workspace.set_focus(realWidget);
assert.deepEqual(focusCalls[0], { x: 10, y: 20, z: -20 });
workspace.set_focus(null);
assert.deepEqual(focusCalls[1], { x: 5, y: 20, z: -10 });
workspace.set_focus(undefined);
assert.deepEqual(focusCalls[2], { x: 5, y: 20, z: -10 });
workspace.set_focus([]);
assert.deepEqual(focusCalls[3], { x: 5, y: 20, z: -10 });

console.log('ui-workspace-save-tabs-focus: PASS');

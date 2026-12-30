// Run with: node --experimental-vm-modules test/ui-tool-editor-deep-copy.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

function makeLinker(context, mocks) {
    return async spec => {
        const vals = mocks[spec];
        assert.ok(vals, `unexpected import: ${spec}`);
        return new vm.SyntheticModule(Object.keys(vals), function () {
            for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
        }, { context });
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

// --- Test 1: modal.js guard behavior ---
const modalSource = await readFile(new URL('../src/kiri/app/modal.js', import.meta.url), 'utf8');
class FakeTween {
    easing() { return this; }
    to() { return this; }
    onUpdate() { return this; }
    onComplete(fn) { this._complete = fn; return this; }
    stop() { return this; }
    start() { if (this._complete) this._complete(); return this; }
}
const modalCtx = vm.createContext({
    console,
    document: { body: { classList: { remove() {} } } },
    TWEEN: { Tween: FakeTween, Easing: { Quadratic: { InOut: {} } } },
});
const modalMod = new vm.SourceTextModule(modalSource, { context: modalCtx });
await modalMod.link(makeLinker(modalCtx, {}));
await modalMod.evaluate();
const { modal } = modalMod.namespace;
modal.init({
    ui: { modal: { style: { display: '' } }, modals: { tools: { style: { display: '' } } } },
});
modal.show('tools');
assert.equal(modal.visible(), true);
let guardCalls = 0;
modal.setGuard(() => { guardCalls++; return false; });
modal.hide();
assert.equal(guardCalls, 1);
assert.equal(modal.visible(), true, 'guard returning false keeps modal open');
modal.hide(true);
assert.equal(guardCalls, 1, 'force=true bypasses guard');
assert.equal(modal.visible(), false);

// --- Test 2: tools.js deep-copies tools, handles clean close, and guards re-entrant confirms ---
const toolsSource = await readFile(new URL('../src/kiri/mode/cam/app/tools.js', import.meta.url), 'utf8');
const originalTools = [{ id: 1, number: 1, name: 'ball 1/8', type: 'ballmill', metric: false, shaft_diam: 0.125, shaft_len: 1, flute_diam: 0.125, flute_len: 0.5, taper_angle: 0, taper_tip: 0 }];
const conf = { tools: originalTools, controller: { units: 'in' } };
const ui = {
    toolSelect: { innerHTML: '', appendChild() {}, focus() {}, selectedIndex: 0 },
    toolsSave: {}, toolsClose: {}, toolAdd: {}, toolCopy: {}, toolDelete: {}, toolsImport: {}, toolsExport: {},
    toolName: { value: '' }, toolType: { value: '' }, toolNum: { value: '' }, toolMetric: { checked: false },
    toolZHomeOffset: { value: '' },
    toolShaftDiam: { value: '' }, toolShaftLen: { value: '' }, toolFluteDiam: { value: '' },
    toolFluteLen: { value: '' }, toolTaperAngle: { value: '' }, toolTaperTip: { value: '' },
    toolNeckDiam: { value: '' }, toolThreadAngle: { value: '' }, toolThreadTeeth: { value: '' }, toolThreadPitch: { value: '' },
};
let pendingConfirm = null;
let confirmCalls = 0;
const api = {
    ui,
    mode: { get_id: () => 2 },
    conf: { get: () => conf, save() {}, update_fields() {} },
    dialog: { show: name => modal.show(name), hide: () => modal.hide() },
    modal,
    uc: {
        confirm: () => {
            confirmCalls++;
            pendingConfirm = deferred();
            return pendingConfirm.promise;
        }
    },
    event: { settings() {}, import() {} },
    util: {
        rec2ui(rec, map) { for (const [k, el] of Object.entries(map)) el.value = rec[k]; },
        ui2rec(rec, map) { for (const [k, el] of Object.entries(map)) rec[k] = el.value; },
    }
};
const toolsCtx = vm.createContext({
    console,
    Date,
    Math,
    Promise,
    structuredClone,
    setTimeout: () => 0,
    clearTimeout: () => {},
    document: { createElement: () => ({ appendChild() {} }), createTextNode: t => ({ t }) },
});
const toolsMod = new vm.SourceTextModule(toolsSource, { context: toolsCtx });
await toolsMod.link(makeLinker(toolsCtx, {
    '../../../../moto/webui.js': { $: () => ({ innerHTML: '' }) },
    '../../../app/api.js': { api },
    '../../../app/consts.js': { consts: { MODES: { CAM: 2 } } },
    '../../../app/conf/manager.js': { settings: { sync: { get: () => Promise.resolve(), put: () => {} } } },
    '../core/tool.js': { Tool: class {}, calcTaperAngle: () => 0, calcTaperBallExtent: () => 0, calcTaperLength: () => 0 },
}));
await toolsMod.evaluate();
const { tools } = toolsMod.namespace;

// Clean close skips confirm prompt even when invoked with a MouseEvent-like argument.
tools.showTools();
await Promise.resolve();
ui.toolsClose.onclick({ type: 'click' });
assert.equal(confirmCalls, 0, 'clean close must not prompt');
assert.equal(modal.visible(), false, 'clean close hides modal immediately');

// Edit tool without mutating live settings().tools.
tools.showTools();
await Promise.resolve();
ui.toolName.value = 'ACCIDENTAL_EDIT_TEST';
tools.updateTool();
assert.equal(conf.tools[0].name, 'ball 1/8', 'editing does not mutate live settings().tools');

// Re-entrant Close/Escape triggers while confirm is unresolved open only one prompt.
ui.toolsClose.onclick({ type: 'click' });
modal.hide();
ui.toolsClose.onclick({ type: 'click' });
assert.equal(confirmCalls, 1, 'pending confirm must block duplicate dialogs');
assert.equal(modal.visible(), true);

// Declining abandon keeps modal open and clears in-flight flag.
pendingConfirm.resolve(false);
await Promise.resolve();
await Promise.resolve();
assert.equal(modal.visible(), true);

// Next trigger opens a fresh confirm; rejecting also clears in-flight flag.
ui.toolsClose.onclick({ type: 'click' });
assert.equal(confirmCalls, 2);
pendingConfirm.reject(new Error('dismissed'));
await Promise.resolve();
await Promise.resolve();
assert.equal(modal.visible(), true);

// Confirming abandon closes modal without mutating live settings().tools.
modal.hide();
assert.equal(confirmCalls, 3);
pendingConfirm.resolve(true);
await Promise.resolve();
await Promise.resolve();
assert.equal(modal.visible(), false);
assert.equal(conf.tools[0].name, 'ball 1/8', 'abandoning preserves original tool');

// Reopen, save, then edit again and abandon -> post-save edit does not mutate saved tool.
tools.showTools();
await Promise.resolve();
ui.toolName.value = 'SAVED_TOOL';
ui.toolsSave.onclick();
assert.equal(conf.tools[0].name, 'SAVED_TOOL');
ui.toolName.value = 'POST_SAVE_EDIT';
tools.updateTool();
assert.equal(conf.tools[0].name, 'SAVED_TOOL', 'editing after Save stays isolated');

// --- Test 3: init/sync.js wraps #mod-x onclick so MouseEvent is not passed as force ---
const syncSource = await readFile(new URL('../src/kiri/app/init/sync.js', import.meta.url), 'utf8');
const elements = new Map();
function getEl(id) {
    if (!elements.has(id)) {
        elements.set(id, {
            id,
            style: {},
            checked: false,
            value: 0,
            title: '',
            classList: { add() {}, remove() {}, contains: () => true },
            setAttribute() {},
            removeAttribute() {},
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, bottom: 20 }),
        });
    }
    return elements.get(id);
}
const syncApi = {
    const: {
        SETUP: {},
        LOCAL: true,
        LISTS: { thin: [1, 2, 3] },
        SPACE: { view: { fit() {} } },
    },
    catalog: { addFileListener() {} },
    client: { wasm() {} },
    platform: { deselect() {}, update_size() {}, load_url() {} },
    selection: { update_info() {}, rotate() {}, merge() {}, isolateBodies() {}, duplicate() {}, mirror() {} },
    stats: { add() {} },
    ui: {
        alert: { dialog: {} },
        antiAlias: {}, assembly: {}, autoLayout: {}, autoSave: {}, devel: {},
        freeLayout: {}, healMesh: {}, manifold: {}, ortho: {}, reverseZoom: {},
        showOrigin: {}, showRulers: {}, showSpeeds: {}, spaceRandoX: {}, webGPU: {},
        acct: { help: {}, don8: {}, export: {} },
        modalBox: {},
    },
    language: { current: { acct_xpo: 'export' } },
    event: { emit() {}, emitDefer() {}, alerts() {}, import() {} },
    local: { get: () => null, getFloat: () => 1.0, getBoolean: () => false, set() {} },
    conf: { get: () => ({ controller: {}, mode: 'CAM' }), update_fields() {} },
    mode: { set() {} },
    devices: { refresh() {} },
    view: { set() {}, set_edges() {}, is_arrange: () => true, set_wireframe() {} },
    visuals: { update_stats() {}, set_opacity() {} },
    modal,
    show: { alert() {}, devices() {}, tools() {} },
    help: { show() {} },
    keyboard: { showHotKeys() {} },
    widgets: { for() {} },
    space: { is_dark: () => false, set_focus() {} },
};
const fakeWin = {
    location: { host: 'localhost', pathname: '/' },
    self: null,
    top: null,
    addEventListener() {},
    focus() {},
};
fakeWin.self = fakeWin;
fakeWin.top = fakeWin;
const syncCtx = vm.createContext({
    console,
    Date,
    Math,
    JSON,
    Promise,
    setInterval: () => 0,
    location: { protocol: 'http:', host: 'localhost' },
    history: { replaceState() {} },
    navigator: { userAgent: 'node', platform: 'linux', maxTouchPoints: 0 },
    document: { addEventListener() {}, body: { addEventListener() {}, appendChild() {} }, createElement: () => getEl('scr') },
    window: { innerWidth: 1024, open() {} },
    self: { document: { addEventListener() {}, body: { addEventListener() {}, appendChild() {} }, createElement: () => getEl('scr') }, window: fakeWin },
});
const syncMod = new vm.SourceTextModule(syncSource, { context: syncCtx });
await syncMod.link(makeLinker(syncCtx, {
    '../../../moto/webui.js': { $: getEl },
    '../api.js': { api: syncApi },
    '../../../moto/license.js': { beta: 0, version: 'test' },
    '../file-ops.js': { fileOps: { updateCatalog() {} } },
    '../../../data/local.js': { local: { setItem() {}, gdpr: 1 } },
    '../preferences.js': { preferences: { setThreaded() {}, lineTypeSave() {}, detailSave() {} } },
    '../conf/manager.js': { settings: { import_url() {} } },
    '../conf/settings.js': { settingsOps: { export_profile() {}, new_workspace() {}, export_objects() {} } },
    '../../../moto/space.js': { space: { view: { setZoom() {}, setProjection() {}, top() {}, home() {} }, platform: { setGridZOff() {}, setZOff() {} } } },
    '../consts.js': { VIEWS: { ARRANGE: 1 } },
    '../face-tool.js': { startLayFlat() {}, startLeftAlign() {}, startFocus() {} },
}));
await syncMod.evaluate();
await syncMod.namespace.init_sync();

let modXGuardCalls = 0;
modal.show('tools');
modal.setGuard(() => { modXGuardCalls++; return false; });
// Simulate browser click passing a truthy MouseEvent object to onclick.
elements.get('mod-x').onclick({ type: 'click' });
assert.equal(modXGuardCalls, 1, '#mod-x onclick must invoke guard instead of passing event as force');
assert.equal(modal.visible(), true, '#mod-x click must keep modal open when guard returns false');

// --- Test 4: keyboard.js Escape invokes modal.hide() once (not twice via dialog.hide()) ---
const kbSource = await readFile(new URL('../src/kiri/app/keyboard.js', import.meta.url), 'utf8');
const kbHandlers = {};
const kbCtx = vm.createContext({
    console,
    Math,
    self: {},
});
const kbMod = new vm.SourceTextModule(kbSource, { context: kbCtx });
await kbMod.link(makeLinker(kbCtx, {}));
await kbMod.evaluate();
const { keyboard } = kbMod.namespace;
keyboard.init({
    api: {
        feature: { on_key: null, on_key2: [] },
        modal,
        dialog: { hide: () => modal.hide() },
        function: { cancel() {} },
        event: { emit() {} },
    },
    platform: { deselect() {} },
    selection: {},
    slider: {},
    space: {
        event: {
            addHandlers(_owner, pairs) {
                for (let i = 0; i < pairs.length; i += 2) {
                    kbHandlers[pairs[i]] = pairs[i + 1];
                }
            }
        }
    },
    catalog: {},
    sdb: {},
    uc: {},
    setCtrl: {},
    VIEWS: {},
    DOC: { activeElement: { blur() {} } },
    WIN: {},
    rotateInputSelection: () => {},
    settingsLoad: () => {},
});

let escGuardCalls = 0;
modal.show('tools');
modal.setGuard(() => { escGuardCalls++; return false; });
kbHandlers.keyup({ keyCode: 27 });
assert.equal(escGuardCalls, 1, 'Escape must call modal.hide() once instead of double-triggering guard via dialog.hide()');
assert.equal(modal.visible(), true);

console.log('ui-tool-editor-deep-copy: PASS');

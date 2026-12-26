// Run with: node --experimental-vm-modules test/ui-sync-preferences-speeds.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const VIEWS = {
    ARRANGE: 1,
    SLICE: 2,
    PREVIEW: 3,
    ANIMATE: 4,
};

function makeLinker(context, mocks) {
    return async specifier => {
        const exportsMap = mocks[specifier];
        assert.ok(exportsMap, `unexpected import: ${specifier}`);
        return new vm.SyntheticModule(Object.keys(exportsMap), function () {
            for (const [exportName, exportValue] of Object.entries(exportsMap)) {
                this.setExport(exportName, exportValue);
            }
        }, { context });
    };
}

function makeElementStub() {
    return {
        style: {},
        value: 0,
        innerText: '',
        innerHTML: '',
        classList: {
            add() {},
            remove() {},
            contains: () => true,
        },
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, bottom: 80 }),
        removeAttribute() {},
    };
}

// ui-26: execute init_sync() / ui_sync() and verify dropdown saves run after update_fields()
{
    const syncSrc = await readFile(new URL('../src/kiri/app/init/sync.js', import.meta.url), 'utf8');
    const syncCallLog = [];
    const dropdownSnapshots = {};
    const viewSetCalls = [];
    const threadedCalls = [];

    const syncUi = {
        alert: { dialog: {} },
        acct: { help: {}, don8: {}, export: {} },
        modalBox: {},
        antiAlias: { checked: false },
        assembly: { checked: false },
        autoLayout: { checked: false },
        autoSave: { checked: false },
        devel: { checked: false },
        freeLayout: { checked: false },
        healMesh: { checked: false },
        manifold: { checked: false },
        ortho: { checked: false },
        reverseZoom: { checked: false },
        showOrigin: { checked: false },
        showRulers: { checked: false },
        showSpeeds: { checked: false },
        spaceRandoX: { checked: false },
        webGPU: { checked: false },
        lineType: { options: [], selectedIndex: -1 },
        detail: { options: [], selectedIndex: -1 },
    };

    const syncConfState = {
        mode: 'FDM',
        controller: {
            antiAlias: true,
            assembly: false,
            autoLayout: true,
            autoSave: false,
            devel: false,
            freeLayout: false,
            healMesh: false,
            manifold: false,
            ortho: false,
            reverseZoom: false,
            showOrigin: false,
            showRulers: false,
            showSpeeds: true,
            spaceRandoX: false,
            webGPU: false,
            zoomSpeed: 1,
        },
    };

    const elementCache = new Map();
    const getElement = id => {
        if (!elementCache.has(id)) {
            elementCache.set(id, makeElementStub());
        }
        return elementCache.get(id);
    };

    const docStub = {
        body: { addEventListener() {}, appendChild() {} },
        addEventListener() {},
        createElement: () => ({ setAttribute() {} }),
    };

    const locationStub = {
        protocol: 'http:',
        host: 'localhost:8080',
        pathname: '/',
    };

    const winStub = {
        innerWidth: 1280,
        location: locationStub,
        addEventListener() {},
        focus() {},
        open() {},
    };
    winStub.self = winStub;
    winStub.top = winStub;

    const syncCtx = vm.createContext({
        console: { log() {} },
        self: { document: docStub, window: winStub },
        document: docStub,
        window: winStub,
        location: locationStub,
        history: { replaceState() {} },
        navigator: { userAgent: '', platform: '', maxTouchPoints: 0 },
        setInterval: () => 0,
    });

    const syncMod = new vm.SourceTextModule(syncSrc, { context: syncCtx });
    await syncMod.link(makeLinker(syncCtx, {
        '../../../moto/webui.js': { $: getElement },
        '../api.js': {
            api: {
                const: {
                    SETUP: {},
                    LOCAL: true,
                    LISTS: { thin: [1, 2, 3, 4] },
                    SPACE: { view: { fit() {} } },
                },
                language: { current: { acct_xpo: 'Export' } },
                catalog: { addFileListener() {} },
                client: { wasm() {} },
                platform: { deselect() {}, update_size() {}, load_url() {} },
                selection: {
                    update_info() {},
                    rotate() {},
                    merge() {},
                    isolateBodies() {},
                    duplicate() {},
                    mirror() {},
                },
                stats: { add() {} },
                ui: syncUi,
                event: { emit() {}, emitDefer() {}, alerts() {}, import() {} },
                local: {
                    get: () => null,
                    getFloat: () => 1,
                    getBoolean: () => false,
                    set() {},
                },
                visuals: { update_stats() {}, set_opacity() {} },
                mode: { set() {} },
                devices: { refresh() {} },
                conf: {
                    get: () => syncConfState,
                    update_fields() {
                        syncCallLog.push('update_fields');
                        // Populate select options as update_fields() does during real startup
                        syncUi.lineType.options = [{ value: 'path' }, { value: 'line' }];
                        syncUi.lineType.selectedIndex = 0;
                        syncUi.detail.options = [{ value: '100' }, { value: '75' }];
                        syncUi.detail.selectedIndex = 1;
                    },
                    save() {},
                    show() {},
                },
                view: {
                    set(mode) { viewSetCalls.push(mode); },
                    set_edges() {},
                    set_wireframe() {},
                    is_arrange: () => true,
                },
                widgets: { for() {} },
                space: { is_dark: () => false, set_focus() {} },
                modal: { show() {}, hide() {} },
                help: { show() {} },
                keyboard: { showHotKeys() {} },
                show: { devices() {}, tools() {}, alert() {} },
                alerts: { show() {} },
            },
        },
        '../../../moto/license.js': { beta: 0, version: 'test' },
        '../file-ops.js': { fileOps: { updateCatalog() {} } },
        '../../../data/local.js': { local: { gdpr: 1, setItem() {} } },
        '../preferences.js': {
            preferences: {
                setThreaded(enabled) { threadedCalls.push(enabled); },
                lineTypeSave() {
                    syncCallLog.push('lineTypeSave');
                    dropdownSnapshots.lineTypeOptions = syncUi.lineType.options.length;
                },
                detailSave() {
                    syncCallLog.push('detailSave');
                    dropdownSnapshots.detailOptions = syncUi.detail.options.length;
                },
            },
        },
        '../conf/manager.js': { settings: { import_url() {} } },
        '../conf/settings.js': { settingsOps: { export_profile() {}, new_workspace() {}, export_objects() {} } },
        '../../../moto/space.js': {
            space: {
                view: { setZoom() {}, setProjection() {}, top() {}, home() {} },
                platform: { setGridZOff() {}, setZOff() {} },
            },
        },
        '../consts.js': { VIEWS },
        '../face-tool.js': { startLayFlat() {}, startLeftAlign() {}, startFocus() {} },
    }));
    await syncMod.evaluate();
    await syncMod.namespace.init_sync();

    assert.equal(typeof syncUi.sync, 'function', 'init_sync assigns ui.sync');
    assert.deepEqual(
        syncCallLog,
        ['update_fields', 'lineTypeSave', 'detailSave'],
        'ui_sync runs lineTypeSave and detailSave after update_fields populates options'
    );
    assert.equal(dropdownSnapshots.lineTypeOptions, 2, 'lineTypeSave sees populated options');
    assert.equal(dropdownSnapshots.detailOptions, 2, 'detailSave sees populated options');
    assert.deepEqual(threadedCalls, [true], 'ui_sync enables threaded pool');
    assert.deepEqual(viewSetCalls, [VIEWS.ARRANGE], 'ui_sync defaults view to ARRANGE');
}

// ui-32: execute preferences.js unitsSave() and speedSave() and verify all side effects
{
    const prefSrc = await readFile(new URL('../src/kiri/app/preferences.js', import.meta.url), 'utf8');
    const confUpdateCalls = [];
    let saveCalls = 0;
    let platformUpdateSizeCalls = 0;
    let updateSpeedsCalls = 0;
    const confState = { controller: { showSpeeds: false } };
    const prefUi = { showSpeeds: { checked: true } };

    const prefCtx = vm.createContext({ console, Object });
    const prefMod = new vm.SourceTextModule(prefSrc, { context: prefCtx });
    await prefMod.link(makeLinker(prefCtx, {
        '../../moto/webui.js': { $c: () => {} },
        './api.js': {
            api: {
                ui: prefUi,
                client: { config() {}, pool: { start() {}, stop() {} } },
                platform: { update_size() { platformUpdateSizeCalls++; } },
                view: { update_speeds() { updateSpeedsCalls++; } },
                conf: {
                    get: () => confState,
                    update(options) { confUpdateCalls.push(options); },
                    save() { saveCalls++; },
                },
            },
        },
        '../../geo/base.js': { base: { config: { clipperClean: 250 } } },
        '../../moto/space.js': { space: {} },
    }));
    await prefMod.evaluate();
    const { preferences } = prefMod.namespace;

    preferences.unitsSave();
    assert.deepEqual(
        confUpdateCalls.map(entry => ({ ...entry })),
        [{ controller: true }],
        'unitsSave updates controller config'
    );
    assert.equal(saveCalls, 1, 'unitsSave calls api.conf.save()');
    assert.equal(platformUpdateSizeCalls, 1, 'unitsSave calls platform.update_size()');

    preferences.speedSave();
    assert.equal(confState.controller.showSpeeds, true, 'speedSave stores checked showSpeeds value');
    assert.equal(saveCalls, 2, 'speedSave calls api.conf.save()');
    assert.equal(updateSpeedsCalls, 1, 'speedSave calls api.view.update_speeds()');

    prefUi.showSpeeds.checked = false;
    preferences.speedSave();
    assert.equal(confState.controller.showSpeeds, false, 'speedSave persists unchecked showSpeeds value');
    assert.equal(saveCalls, 3, 'second speedSave calls api.conf.save()');
    assert.equal(updateSpeedsCalls, 2, 'second speedSave calls api.view.update_speeds()');
}

// ui-33: load visuals.js via SourceTextModule and verify update_speeds() gating with real VIEWS.PREVIEW === 3
{
    const visSrc = await readFile(new URL('../src/kiri/app/visuals.js', import.meta.url), 'utf8');
    let activeMode = 'LASER';
    let activeView = VIEWS.PREVIEW;
    let colorRequests = 0;
    const emittedEvents = [];

    const visUi = {
        speeds: { style: { display: '' } },
        speedbar: { innerHTML: '' },
        showSpeeds: { checked: true },
    };

    const visCtx = vm.createContext({
        console,
        Math,
        Object,
        parseInt,
    });
    const visMod = new vm.SourceTextModule(visSrc, { context: visCtx });
    await visMod.link(makeLinker(visCtx, {
        './api.js': {
            api: {
                ui: visUi,
                view: { get: () => activeView },
                client: {
                    colors(samples, maxSpeed, callback) {
                        colorRequests++;
                        callback({ [maxSpeed]: 0xff0000, [samples[0]]: 0x0000ff });
                    },
                },
                event: {
                    emit(name, payload) { emittedEvents.push({ name, payload }); },
                },
            },
        },
        '../../geo/base.js': { base: { util: { comma: value => String(value) } } },
        './consts.js': { consts: { VIEWS } },
        './color/schemes.js': { colorSchemeRegistry: { getScheme() {} } },
        './conf/manager.js': { settings: { mode: () => activeMode } },
        '../../moto/space.js': { space: { update() {} } },
        './stacks.js': { default: { getRange: () => ({ tallest: 1 }), clear() {} } },
    }));
    await visMod.evaluate();
    const { visuals } = visMod.namespace;

    visuals.update_speeds(100, 10);
    assert.equal(visUi.speeds.style.display, '', 'LASER hides speed bar');

    activeMode = 'SLA';
    visuals.update_speeds(100, 10);
    assert.equal(visUi.speeds.style.display, '', 'SLA hides speed bar');

    activeMode = 'FDM';
    const colorsBeforeFdm = colorRequests;
    const eventsBeforeFdm = emittedEvents.length;
    visuals.update_speeds(100, 10);
    assert.equal(visUi.speeds.style.display, 'block', 'FDM in PREVIEW with showSpeeds shows speed bar');
    assert.equal(colorRequests, colorsBeforeFdm + 1, 'positive maxSpeed requests speed colors');
    assert.ok(visUi.speedbar.innerHTML.includes('<label'), 'speedbar renders swatch labels');
    assert.deepEqual(
        emittedEvents.slice(eventsBeforeFdm).map(entry => ({ name: entry.name, payload: { ...entry.payload } })),
        [{ name: 'preview.speeds', payload: { min: 10, max: 100 } }],
        'emits preview.speeds event'
    );

    // Non-PREVIEW views must hide speed bar (including SLICE === 2 to guard against wrong VIEWS.PREVIEW)
    activeView = VIEWS.SLICE;
    visuals.update_speeds(100, 10);
    assert.equal(visUi.speeds.style.display, '', 'SLICE view hides speed bar');

    activeView = VIEWS.ARRANGE;
    visuals.update_speeds(100, 10);
    assert.equal(visUi.speeds.style.display, '', 'ARRANGE view hides speed bar');

    // showSpeeds disabled hides speed bar even in FDM PREVIEW
    activeView = VIEWS.PREVIEW;
    visUi.showSpeeds.checked = false;
    visuals.update_speeds(100, 10);
    assert.equal(visUi.speeds.style.display, '', 'unchecked showSpeeds hides speed bar');

    // Falsy maxSpeed hides speed bar and skips color fetch / event emission
    visUi.showSpeeds.checked = true;
    const colorsBeforeZero = colorRequests;
    const eventsBeforeZero = emittedEvents.length;
    visuals.update_speeds(0, 0);
    assert.equal(visUi.speeds.style.display, '', 'falsy maxSpeed hides speed bar');
    assert.equal(colorRequests, colorsBeforeZero, 'falsy maxSpeed skips client.colors');
    assert.equal(emittedEvents.length, eventsBeforeZero, 'falsy maxSpeed skips preview.speeds event');
}

console.log('ui-sync-preferences-speeds: PASS');

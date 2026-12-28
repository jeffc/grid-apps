// Run with: node --experimental-vm-modules test/cam-helical-selection.mjs
// Verifies cylinderToggle returns { faces } on deselect (cam-15) and
// helicalDone cleans up mouse handler/state even if poppedRec changed (cam-61).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

async function loadModule(relPath, mocks) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        if (values instanceof vm.Module) {
            return values;
        }
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) {
                this.setExport(key, value);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

// cam-15: cylinderToggle returns { faces } on deselect so remaining holes stay selected
{
    const widgets = new Map();
    const api = {
        client: {
            send(_cmd, { face }, cb) {
                cb({ faces: face === 221 ? [221, 222] : [353, 354] });
            },
        },
        show: { alert() {} },
        hide: { alert() {} },
        feature: {},
        widgets: { forid: (id) => widgets.get(id) },
    };
    const { CAM } = await loadModule('../src/kiri/mode/cam/app/dispatch.js', {
        '../../../app/api.js': { api },
        '../../../core/codec.js': { codec: {} },
    });
    const widget = {
        id: 'w1',
        _cylinders: { 221: [221, 222], 353: [353, 354] },
        selectFaces() {},
    };
    widgets.set('w1', widget);
    const prevShow = CAM.cylinder_show;
    CAM.cylinder_show = () => {};
    let payload;
    CAM.cylinderToggle(widget, 221, (res) => { payload = res; });
    assert.deepEqual(payload, { faces: [353] }, 'deselecting hole 221 should return { faces: [353] }');
    CAM.cylinderToggle(widget, 353, (res) => { payload = res; });
    assert.deepEqual(payload, { faces: [] }, 'deselecting last hole should return { faces: [] }');
    CAM.cylinder_show = prevShow;
}

// cam-61: helicalDone completes teardown even if env.poppedRec changed to another op
{
    const cleared = [];
    const hiddenAlerts = [];
    const classes = new Set();
    const widgets = new Map([
        ['w1', { id: 'w1' }],
    ]);
    const api = {
        show: { alert: (msg) => msg },
        hide: { alert: (a) => hiddenAlerts.push(a) },
        feature: {},
        widgets: { forid: (id) => widgets.get(id) },
    };
    const env = {
        poppedRec: { type: 'helical', cylinders: { w1: [353], wDeleted: [999] } },
        hoveredOp: {
            classList: {
                add: (c) => classes.add(c),
                remove: (c) => classes.delete(c),
            },
        },
    };
    const origCylinders = env.poppedRec.cylinders;
    const mockCAM = {
        surface_prep: (_flag, cb) => cb(),
        cylinderToggle: () => {},
        cylinderClear: (w) => cleared.push(w.id),
    };
    const mod = await loadModule('../src/kiri/mode/cam/app/cl-helical.js', {
        '../../../app/api.js': { api },
        './dispatch.js': { CAM: mockCAM },
        './init-ui.js': { clearPops: () => {}, env },
    });
    mod.selectHelical();
    assert.ok(classes.has('editing'));
    assert.equal(typeof api.feature.on_mouse_up, 'function');

    // Simulate hovering an unrelated op that replaces env.poppedRec without .cylinders
    env.poppedRec = { type: 'outline' };
    mod.helicalDone();

    assert.deepEqual(cleared, ['w1'], 'should clear highlights on original helical widget');
    assert.equal('wDeleted' in origCylinders, false, 'should delete missing widget entry from cylinders map');
    assert.equal(api.feature.on_mouse_up, undefined, 'should unbind on_mouse_up');
    assert.ok(!classes.has('editing'), 'should remove .editing class');
    assert.ok(hiddenAlerts.length > 0, 'should hide selection alert');

    // Also cover the else-if (lastWidget) teardown branch when cylinders is absent
    cleared.length = 0;
    hiddenAlerts.length = 0;
    classes.clear();
    env.poppedRec = { type: 'helical' };
    mockCAM.surface_prep = () => {};
    mod.selectHelical();
    const clickedWidget = { id: 'wLast' };
    api.feature.on_mouse_up({ face: { a: 0, b: 3, c: 6 }, object: { widget: clickedWidget } }, {});
    mod.helicalDone();
    assert.deepEqual(cleared, ['wLast'], 'should clear lastWidget when cylinders map is undefined');
    assert.equal(api.feature.on_mouse_up, undefined, 'should unbind on_mouse_up after lastWidget teardown');
    assert.ok(!classes.has('editing'), 'should remove .editing class after lastWidget teardown');
}

// cam-61: execute opRender() from init-ui.js to verify onEnter guards and onEnter/onDown teardowns
{
    globalThis.THREE = { BufferGeometryUtils: {} };
    globalThis.window = { innerHeight: 800 };

    const noop = () => {};
    const makeClassList = (initial = []) => {
        const set = new Set(initial);
        return {
            add: (c) => set.add(c),
            remove: (c) => set.delete(c),
            contains: (c) => set.has(c),
        };
    };
    const makeEl = (id, classes = []) => ({
        id,
        classList: makeClassList(classes),
        style: {},
        childNodes: [],
        innerHTML: '',
        querySelectorAll: () => [],
        appendChild(child) {
            if (!this.childNodes.includes(child)) {
                this.childNodes.push(child);
            }
        },
        removeChild(child) {
            const idx = this.childNodes.indexOf(child);
            if (idx >= 0) this.childNodes.splice(idx, 1);
        },
        getBoundingClientRect: () => ({ top: 100, bottom: 130, height: 30 }),
        addEventListener: noop,
    });

    const elements = new Map();
    const getEl = (id) => {
        if (!elements.has(id)) {
            elements.set(id, makeEl(id, ['draggable']));
        }
        return elements.get(id);
    };
    const listEl = makeEl('oplist');
    const opsParent = makeEl('camops');
    elements.set('oplist', listEl);
    elements.set('camops', opsParent);

    const teardownCalls = [];
    const usedRecs = [];
    // Use SyntheticModule instances so live ES module bindings for helicalOn and holeSelOn
    // can flip dynamically between guard assertions.
    const clHelicalMock = new vm.SyntheticModule(['helicalOn', 'helicalDone'], function () {
        this.setExport('helicalOn', false);
        this.setExport('helicalDone', () => teardownCalls.push('helicalDone'));
    });
    const clHoleMock = new vm.SyntheticModule(['holeSelOn', 'selectHolesDone', 'clearHolesRec'], function () {
        this.setExport('holeSelOn', false);
        this.setExport('selectHolesDone', () => teardownCalls.push('selectHolesDone'));
        this.setExport('clearHolesRec', noop);
    });
    const makePopOp = (type) => ({
        div: makeEl(`${type}-pop`),
        use(rec) { usedRecs.push(rec); },
        using: () => false,
        addNote: noop,
    });

    const api = {
        const: { VIEWS: { ANIMATE: 1 }, STACKS: {} },
        noop,
        ui: { tracker: { style: {} } },
        uc: { setSticky: noop, isSticky: () => false },
        widgets: { setAxisIndex: noop },
        conf: { save: noop },
    };

    const initUiMod = await loadModule('../src/kiri/mode/cam/app/init-ui.js', {
        '../../../../moto/webui.js': { $: getEl },
        '../../../app/api.js': { api },
        './anim-2d.js': { animate: noop, animate_clear: noop },
        './anim-3d.js': { animate2: noop, animate_clear2: noop },
        './cl-ops.js': { createPopOps: noop, refreshActivePopOp: noop },
        './cl-vars.js': { initVars: noop, refreshVarStates: noop, varsRender: noop },
        '../core/vars.js': {
            evalOpNumeric: (op, field, _settings, fallback = 0) => Number(op?.[field] ?? fallback) || fallback,
            getPrecedingToolId: () => null,
            validateOp: () => ({ errors: [], warnings: [] }),
        },
        './cl-helical.js': clHelicalMock,
        './cl-thread.js': { threadOn: false, threadDone: noop, clearThreadRec: noop },
        './cl-hole.js': clHoleMock,
        '../../../../load/file.js': { load: noop },
        '../../../app/layers.js': { Layers: class {} },
        './cl-origin.js': { originSelectDone: noop },
        './cl-tab.js': {
            recreateTabs: noop, tabAdd: noop, tabDone: noop, tabClear: noop,
            restoreTabs: noop, rotateTabs: noop, updateTabs: noop, clearTabs: noop, mirrorTabs: noop,
        },
        './cl-stock.js': { showZTop: noop, showZBottom: noop, updateStock: noop },
        '../../../../moto/space.js': { space: { info: { mob: false } } },
        '../../../app/stack.js': { Stack: class {} },
        './cl-surface.js': { surfaceOn: false, surfaceDone: () => teardownCalls.push('surfaceDone') },
        './cl-trace.js': { traceOn: false, traceDone: () => teardownCalls.push('traceDone'), unselectTraces: noop },
        '../../../app/widget.js': { Widget: class {}, newWidget: noop },
        './cl-zplane.js': { zPlaneStart: noop, zPlaneDone: noop, zPlaneSelecting: false },
    });

    const helicalRec = { type: 'helical' };
    const outlineRec = { type: 'outline' };
    initUiMod.env.isCamMode = true;
    initUiMod.env.isIndexed = false;
    initUiMod.env.lastMode = 0;
    initUiMod.env.current = { process: { ops: [helicalRec, outlineRec] } };
    initUiMod.env.popOp = {
        helical: makePopOp('helical'),
        outline: makePopOp('outline'),
    };
    initUiMod.opRender();

    // Locate the rendered DOM elements bound to helicalRec and outlineRec
    const renderedEls = [...elements.values()].filter(el => el.rec);
    const helicalEl = renderedEls.find(el => el.rec === helicalRec);
    const outlineEl = renderedEls.find(el => el.rec === outlineRec);
    assert.ok(helicalEl && outlineEl, 'opRender must bind op elements to records');

    // Guard check: hovering outline while helicalOn is active must not steal poppedRec
    initUiMod.env.poppedRec = helicalRec;
    clHelicalMock.setExport('helicalOn', true);
    teardownCalls.length = 0;
    usedRecs.length = 0;
    outlineEl.onmouseenter({ target: outlineEl });
    assert.equal(initUiMod.env.poppedRec, helicalRec, 'onEnter must not switch op while helicalOn is active');
    assert.deepEqual(usedRecs, []);
    assert.deepEqual(teardownCalls, []);

    // Guard check: hovering outline while holeSelOn is active must not steal poppedRec
    clHelicalMock.setExport('helicalOn', false);
    clHoleMock.setExport('holeSelOn', true);
    outlineEl.onmouseenter({ target: outlineEl });
    assert.equal(initUiMod.env.poppedRec, helicalRec, 'onEnter must not switch op while holeSelOn is active');
    assert.deepEqual(usedRecs, []);
    assert.deepEqual(teardownCalls, []);

    // onEnter teardown check: re-entering a previously popped op when poppedRec changed must end helical & hole modes
    clHoleMock.setExport('holeSelOn', false);
    teardownCalls.length = 0;
    outlineEl.onmouseenter({ target: outlineEl });
    assert.equal(initUiMod.env.poppedRec, outlineRec, 'onEnter should switch poppedRec once selection modes are off');
    initUiMod.env.poppedRec = helicalRec;
    teardownCalls.length = 0;
    outlineEl.onmouseenter({ target: outlineEl });
    assert.ok(teardownCalls.includes('helicalDone'), 'onEnter must call helicalDone when switching away from a popped op');
    assert.ok(teardownCalls.includes('selectHolesDone'), 'onEnter must call selectHolesDone when switching away from a popped op');

    // onDown teardown check: starting drag/click on an op must end helical & hole modes
    teardownCalls.length = 0;
    outlineEl.onmousedown({
        target: outlineEl,
        stopPropagation: noop,
        preventDefault: noop,
    });
    assert.ok(teardownCalls.includes('helicalDone'), 'onDown must call helicalDone');
    assert.ok(teardownCalls.includes('selectHolesDone'), 'onDown must call selectHolesDone');
}

console.log('cam-helical-selection: PASS');

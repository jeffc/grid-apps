// Run with: node --experimental-vm-modules test/cam-flip.mjs
// Verifies opFlip guards invalid axes, handles null widget.bounds and missing tab boxes,
// accepts array/Quaternion/serialized tab.rot, uses Math.PI - z on Y flips, rotates all widgets
// once per group, inverts non-zero camZBottom when invert is true, syncs flip ops across both sides,
// refreshes UI controls, and binds flip's axis dropdown to consts.LISTS.flipaxis (["X", "Y"]) (cam-16).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { consts } from '../src/kiri/app/consts.js';

class Quaternion {
    constructor(x = 0, y = 0, z = 0, w = 1) {
        this.x = x; this.y = y; this.z = z; this.w = w;
    }
    setFromEuler(eul) {
        const half = eul.z / 2;
        this.x = 0; this.y = 0;
        this.z = Math.sin(half);
        this.w = Math.cos(half);
        return this;
    }
}

class Euler {
    constructor() { this.x = 0; this.y = 0; this.z = 0; }
    setFromQuaternion(q) {
        this.z = Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z));
        return this;
    }
}

globalThis.THREE = { Quaternion, Euler };

async function loadModule(relPath, mocks) {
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

function makeElement(tag = 'div', attrs = {}) {
    const attributes = new Map(Object.entries(attrs));
    const children = [];
    const el = {
        tagName: tag.toUpperCase(),
        children,
        parentElement: null,
        classList: { add() {}, remove() {}, toggle() {} },
        style: {},
        setAttribute(name, value) { attributes.set(name, String(value)); },
        getAttribute(name) { return attributes.get(name) ?? null; },
        appendChild(child) {
            if (child && typeof child === 'object') {
                child.parentElement = el;
            }
            children.push(child);
            return child;
        },
        setVisible() {},
    };
    return el;
}

function makeScenario({
    axis = 'X',
    invert = false,
    tabRot,
    hasBox = true,
    camZBottom = 0,
    groupFirstTwo = false,
    emptyOp2 = false,
}) {
    const rotations = [];
    let uiSynced = 0;
    let stockUpdated = 0;
    const opAddCalls = [];
    let opRenderCalls = 0;
    const widgets = ['w1', 'w2', 'w3'].map(id => {
        const widget = {
            id,
            bounds: null, // simulate rotated/scaled widget before slicing
            tabs: hasBox && id === 'w1' ? { t1: { box: { position: { x: 4, y: 5, z: 2 } } } } : {},
            getBoundingBox: () => ({ max: { z: 20 } }),
            rotate: (rx, ry, rz) => rotations.push({ id, rx, ry, rz }),
        };
        widget.group = [widget];
        return widget;
    });
    if (groupFirstTwo) {
        // Mirror shared widget.group arrays so rotating w1 must mark w2 as already rotated.
        const sharedGroup = [widgets[0], widgets[1]];
        widgets[0].group = sharedGroup;
        widgets[1].group = sharedGroup;
    }
    const tab = {
        id: 't1',
        pos: { x: 4, y: 5, z: 2 },
        rot: tabRot,
    };
    const annotations = { w1: { tab: [tab] }, w2: { tab: [] }, w3: { tab: [] } };
    const flipA = { type: 'flip', axis: 'X', invert: false };
    const flipB = { type: 'flip', axis: 'X', invert: false };
    const env = {
        poppedRec: { type: 'flip', axis, invert },
        current: {
            process: {
                camZAnchor: 'top',
                camZBottom,
                ops: [{ type: 'rough' }, flipA],
                op2: emptyOp2 ? [] : [flipB],
            },
            stock: { z: 20 },
        },
        flipping: false,
    };
    const api = {
        view: { set_arrange() {} },
        widgets: { all: () => widgets, annotate: (id) => annotations[id] },
        selection: { update_bounds() {}, update_info() {} },
        platform: { update_bounds() {} },
        event: { emit() {} },
        space: { auto_save() {}, update() {} },
        client: { clear() {} },
        util: { rec2ui() { uiSynced++; } },
    };
    return {
        env,
        api,
        tab,
        rotations,
        flipA,
        flipB,
        opAddCalls,
        getUiSynced: () => uiSynced,
        getStockUpdated: () => stockUpdated,
        bumpStockUpdated: () => { stockUpdated++; },
        getOpRenderCalls: () => opRenderCalls,
        bumpOpRenderCalls: () => { opRenderCalls++; },
    };
}

async function runFlip(scenario) {
    const { opFlip } = await loadModule('../src/kiri/mode/cam/app/cl-flip.js', {
        '../../../app/api.js': { api: scenario.api },
        './init-ui.js': {
            env: scenario.env,
            opAdd: (rec) => scenario.opAddCalls.push(rec),
            opRender: () => scenario.bumpOpRenderCalls(),
        },
        './dispatch.js': { CAM: { traces_clear() {} } },
        './cl-tab.js': { clearTabs() {}, restoreTabs() {} },
        './cl-stock.js': { updateStock: () => scenario.bumpStockUpdated() },
    });
    opFlip();
}

// 1. Invalid axes (legacy regaxis entries and non-flip axes) are rejected without mutating state
for (const badAxis of ['-', '=', 'Radial', 'Z']) {
    const sc = makeScenario({ axis: badAxis });
    await runFlip(sc);
    assert.equal(sc.rotations.length, 0, `axis ${badAxis} must not flip`);
    assert.equal(sc.env.current.process.camZAnchor, 'top', `axis ${badAxis} must not swap anchor`);
}

// 2. X flip with serialized {_x,_y,_z,_w} tab.rot, null widget.bounds, grouped + ungrouped widgets
{
    const yaw = Math.PI / 4;
    const sc = makeScenario({
        axis: 'X',
        invert: true,
        tabRot: { _x: 0, _y: 0, _z: Math.sin(yaw / 2), _w: Math.cos(yaw / 2) },
        hasBox: true,
        groupFirstTwo: true,
    });
    await runFlip(sc);
    // w1 and w2 share one group so w1 rotates once for the pair, plus ungrouped w3 rotates once.
    assert.deepEqual(
        sc.rotations.map(entry => entry.id),
        ['w1', 'w3'],
        'must rotate each group once and include unselected/ungrouped widgets',
    );
    assert.equal(sc.tab.pos.y, -5);
    assert.equal(sc.tab.pos.z, 18);
    const eul = new Euler().setFromQuaternion(sc.tab.rot);
    assert.ok(Math.abs(eul.z - (-yaw)) < 1e-9, `expected X-flipped yaw ${-yaw}, got ${eul.z}`);
    assert.equal(sc.env.current.process.camZAnchor, 'bottom');
    assert.equal(sc.getUiSynced(), 1, 'UI must sync even when camZBottom === 0');
    assert.equal(sc.getStockUpdated(), 0, 'updateStock must not run when camZBottom === 0');
    assert.equal(sc.flipA.axis, 'X');
    assert.equal(sc.flipA.invert, true);
    assert.equal(sc.flipB.axis, 'X');
    assert.equal(sc.flipB.invert, true);
    assert.equal(sc.opAddCalls.length, 0, 'non-empty op2 should re-render instead of adding flip');
    assert.equal(sc.getOpRenderCalls(), 1, 'non-empty op2 must trigger opRender');
}

// 3. Non-zero camZBottom is inverted when invert is true and left unchanged when invert is false
{
    const scInvert = makeScenario({
        axis: 'X',
        invert: true,
        camZBottom: 6,
        tabRot: new Quaternion(),
        emptyOp2: true,
    });
    await runFlip(scInvert);
    assert.equal(scInvert.env.current.process.camZBottom, 14, 'camZBottom must invert against stock.z');
    assert.equal(scInvert.getStockUpdated(), 1, 'updateStock must run when camZBottom is inverted');
    assert.equal(scInvert.getUiSynced(), 1, 'rec2ui must run when camZBottom is inverted');
    assert.equal(scInvert.opAddCalls.length, 1, 'empty op2 must add the flip singleton via opAdd');

    const scNoInvert = makeScenario({
        axis: 'X',
        invert: false,
        camZBottom: 6,
        tabRot: new Quaternion(),
    });
    await runFlip(scNoInvert);
    assert.equal(scNoInvert.env.current.process.camZBottom, 6, 'camZBottom must stay unchanged when invert is false');
    assert.equal(scNoInvert.getStockUpdated(), 0, 'updateStock must not run when invert is false');
    assert.equal(scNoInvert.getUiSynced(), 1, 'rec2ui must still run when invert is false');
}

// 4. Y flip twice restores original tab position and yaw, even when tab box is missing
{
    const yaw = Math.PI / 4;
    const sc = makeScenario({
        axis: 'Y',
        invert: false,
        tabRot: [0, 0, Math.sin(yaw / 2), Math.cos(yaw / 2)],
        hasBox: false,
    });
    await runFlip(sc);
    assert.equal(sc.tab.pos.x, -4);
    assert.equal(sc.tab.pos.z, 18);
    const eul1 = new Euler().setFromQuaternion(sc.tab.rot);
    assert.ok(Math.abs(eul1.z - (Math.PI - yaw)) < 1e-9, `expected Y-flipped yaw ${Math.PI - yaw}, got ${eul1.z}`);
    await runFlip(sc);
    assert.equal(sc.tab.pos.x, 4);
    assert.equal(sc.tab.pos.z, 2);
    const eul2 = new Euler().setFromQuaternion(sc.tab.rot);
    assert.ok(Math.abs(eul2.z - yaw) < 1e-9, `expected restored yaw ${yaw}, got ${eul2.z}`);
}

// 5. Execute createPopOps() with real consts.js and verify flip axis options are strictly ["X", "Y"]
{
    const env = {
        popOp: {},
        poppedRec: {},
        current: { device: { spindleMax: 1000 }, process: {} },
        isIndexed: false,
    };
    const stubControl = () => {
        const row = makeElement('div');
        const input = makeElement('input');
        row.appendChild(input);
        return input;
    };
    const mockUC = {
        bound: () => () => 0,
        toInt: (v) => parseInt(v, 10),
        toFloat: (v) => parseFloat(v),
        toFloatArray: () => [],
        toDegsFloat: (v) => parseFloat(v),
        newElement: (tag, attrs) => makeElement(tag, attrs),
        newBlank: (attrs) => makeElement('div', attrs),
        newBoolean: () => stubControl(),
        newButton: () => makeElement('button'),
        newExpand: () => makeElement('div'),
        endExpand: () => makeElement('div'),
        newInput: () => stubControl(),
        newRow: () => makeElement('div'),
        restore: () => {},
        prompt: () => {},
        // Match src/kiri/app/inputs.js newSelect: store list source on parent row attribute.
        newSelect: (_label, _opts = {}, source) => {
            const row = makeElement('div');
            const select = makeElement('select');
            row.appendChild(select);
            if (Array.isArray(source)) {
                select._source = source;
            } else {
                row.setAttribute('source', source || 'tools');
            }
            return select;
        },
    };
    const mockApi = {
        const: consts,
        uc: mockUC,
        alerts: { show() {} },
        conf: { get: () => ({ controller: {}, process: {} }), save() {} },
        language: { current: new Proxy({}, { get: (_target, key) => String(key) }) },
        dialog: { show() {}, hide() {} },
        event: { emit() {} },
        util: { rec2ui() {}, ui2rec() {} },
    };
    const { createPopOps } = await loadModule('../src/kiri/mode/cam/app/cl-ops.js', {
        '../../../../moto/webui.js': { $: () => makeElement(), h: {} },
        '../../../app/api.js': { api: mockApi },
        './init-ui.js': { env, opRender: () => {}, refreshOpStatuses: () => {} },
        '../core/vars.js': {
            OP_FIELD_META: {},
            analyzeGCodeLines: () => ({ valid: true, usedVars: new Set() }),
            evalOpNumeric: (op, field, _settings, fallback = 0) => Number(op?.[field] ?? fallback) || fallback,
            evaluateFilter: () => ({ valid: true, empty: true, usedVars: new Set() }),
            evaluateOpField: () => ({ isExpr: false, valid: true, usedVars: new Set() }),
            formatNumber: value => String(value),
            getPrecedingToolId: () => null,
            isExpression: () => false,
            parsePlainOpInput: () => undefined,
        },
        '../core/tool.js': { Tool: class {} },
        './cl-flip.js': { opFlip: () => {} },
        './cl-hole.js': { selectHoles: () => {} },
        './cl-helical.js': { selectHelical: () => {} },
        './cl-thread.js': { selectThread: () => {}, selectMatchingThreads: () => {} },
        './cl-surface.js': { surfaceAdd: () => {} },
        './cl-trace.js': { traceAdd: () => {}, traceClear: () => {}, traceLoad: () => {} },
        '../../../app/face-tool.js': { startFaceUp: () => {} },
        './cl-stock.js': { showZBottom: () => {}, showZTop: () => {}, updateStock: () => {} },
    });
    createPopOps();

    const flipAxisSelect = env.popOp.flip.inputs.axis;
    const flipSource = flipAxisSelect._source ?? flipAxisSelect.parentElement.getAttribute('source');
    assert.equal(flipSource, 'flipaxis', 'flip axis dropdown must bind to dedicated flipaxis list');
    const flipOptionList = Array.isArray(flipSource) ? flipSource : consts.LISTS[flipSource];
    assert.ok(Array.isArray(flipOptionList), `consts.LISTS.${flipSource} must exist`);
    assert.deepEqual(
        flipOptionList.map(entry => entry.name),
        ['X', 'Y'],
        'flip axis options must be strictly X and Y (no Radial, Z, -, or =)',
    );

    const contourAxisSelect = env.popOp.contour.inputs.axis;
    const contourSource = contourAxisSelect.parentElement.getAttribute('source');
    assert.equal(contourSource, 'xyaxis', 'contour axis dropdown must stay bound to xyaxis');
}

console.log('cam-flip: PASS');

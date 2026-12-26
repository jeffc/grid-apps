// Run with: node --experimental-vm-modules test/ui-inputs-position-shortcuts.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { MODES } from '../src/kiri/app/consts.js';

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

function makeFakeElement(tag) {
    const listeners = new Map();
    const classes = new Set();
    const attrs = new Map();
    return {
        tagName: tag.toUpperCase(),
        style: {},
        children: [],
        attributes: attrs,
        listeners,
        classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            contains: name => classes.has(name),
        },
        setAttribute(name, value) {
            attrs.set(name, String(value));
        },
        appendChild(child) {
            this.children.push(child);
            return child;
        },
        addEventListener(type, handler) {
            if (!listeners.has(type)) {
                listeners.set(type, []);
            }
            listeners.get(type).push(handler);
        },
        dispatchKeyDown(overrides) {
            let prevented = false;
            let stopped = false;
            const event = {
                metaKey: false,
                ctrlKey: false,
                preventDefault() {
                    prevented = true;
                },
                stopPropagation() {
                    stopped = true;
                },
                ...overrides,
            };
            for (const handler of listeners.get('keydown') || []) {
                handler(event);
            }
            return { prevented, stopped };
        },
    };
}

// --- Test 1 (ui-28): Real inputs.js newInput() keydown handler honors opt.comma ---
const inputsSource = await readFile(new URL('../src/kiri/app/inputs.js', import.meta.url), 'utf8');
const fakeDocument = {
    createElement: tag => makeFakeElement(tag),
    createTextNode: text => ({ nodeType: 3, textContent: text }),
};
const inputsContext = vm.createContext({
    self: { document: fakeDocument },
    document: fakeDocument,
    console,
    Math,
    Number,
    Object,
    Array,
    Map,
    Set,
});
const inputsModule = new vm.SourceTextModule(inputsSource, { context: inputsContext });
await inputsModule.link(makeLinker(inputsContext, {
    '../../moto/webui.js': { $: () => null },
    './api.js': { api: {} },
}));
await inputsModule.evaluate();
const { UI } = inputsModule.namespace;

const parentContainer = makeFakeElement('div');
const commaAllowedInput = UI.newInput('coords', { addto: parentContainer, action: () => {}, comma: true });
assert.deepEqual(
    commaAllowedInput.dispatchKeyDown({ key: ',' }),
    { prevented: false, stopped: false },
    'comma is allowed when opt.comma is true'
);

const commaBlockedInput = UI.newInput('value', { addto: parentContainer, action: () => {}, comma: false });
assert.deepEqual(
    commaBlockedInput.dispatchKeyDown({ key: ',' }),
    { prevented: true, stopped: true },
    'comma is blocked without ReferenceError when opt.comma is false'
);

const defaultInput = UI.newInput('default', { addto: parentContainer, action: () => {} });
assert.deepEqual(
    defaultInput.dispatchKeyDown({ key: ',' }),
    { prevented: true, stopped: true },
    'comma is blocked when opt.comma is omitted'
);
assert.deepEqual(
    defaultInput.dispatchKeyDown({ key: '5' }),
    { prevented: false, stopped: false },
    'digits remain allowed'
);
assert.deepEqual(
    defaultInput.dispatchKeyDown({ key: 'a' }),
    { prevented: true, stopped: true },
    'letters remain blocked'
);

// --- Test 2 (ui-21): Real selected.js input_position() guards and mode-specific origin rules ---
const selectedSource = await readFile(new URL('../src/kiri/app/selected.js', import.meta.url), 'utf8');

function makeVec(x, y, z) {
    return {
        x,
        y,
        z,
        add(other) {
            this.x += other.x;
            this.y += other.y;
            this.z += other.z;
            return this;
        },
    };
}

class FakeBox3 {
    constructor(min = makeVec(Infinity, Infinity, Infinity), max = makeVec(-Infinity, -Infinity, -Infinity)) {
        this.min = min;
        this.max = max;
    }
    clone() {
        return new FakeBox3(makeVec(this.min.x, this.min.y, this.min.z), makeVec(this.max.x, this.max.y, this.max.z));
    }
    union(other) {
        return new FakeBox3(
            makeVec(Math.min(this.min.x, other.min.x), Math.min(this.min.y, other.min.y), Math.min(this.min.z, other.min.z)),
            makeVec(Math.max(this.max.x, other.max.x), Math.max(this.max.y, other.max.y), Math.max(this.max.z, other.max.z))
        );
    }
}

let promptResolve = null;
let promptCalls = 0;
let alerts = [];
let activeMode = MODES.CAM;
let activeSettings = null;
let moves = [];

const selectedApi = {
    show: { alert: message => alerts.push(message) },
    mode: { get_id: () => activeMode },
    const: { MODES },
    uc: {
        prompt: () => {
            promptCalls++;
            return Promise.resolve(promptResolve);
        },
    },
    conf: { get: () => activeSettings },
    view: { is_arrange: () => true },
    widgets: { all: () => [] },
    platform: { update_bounds() {} },
    event: { emit() {} },
    space: { auto_save() {} },
    ui: {},
};

const selectedContext = vm.createContext({
    self: { THREE: { Box3: FakeBox3 } },
    console,
    parseFloat,
});
vm.runInContext(`
    Array.prototype.addOnce = function(item) {
        if (!this.includes(item)) this.push(item);
        return this;
    };
    Array.prototype.uniq = function() {
        return [...new Set(this)];
    };
`, selectedContext);

const selectedModule = new vm.SourceTextModule(selectedSource, { context: selectedContext });
await selectedModule.link(makeLinker(selectedContext, {
    './api.js': { api: selectedApi },
    '../../moto/space.js': { space: { update() {}, event: { onEnterKey() {} } } },
    '../../ext/three.js': { THREE: { Box3: FakeBox3 } },
    '../../mesh/tool.js': { tool: {} },
    '../../load/obj.js': { encode: () => '' },
    '../../load/stl.js': { encode: () => '' },
    '../../moto/webui.js': { $: () => null },
}));
await selectedModule.evaluate();
const { selection } = selectedModule.namespace;

// Empty selection alerts instead of opening prompt
selection.input_position();
assert.deepEqual(alerts, ['select object to position']);
assert.equal(promptCalls, 0);

// Register a 20x20x20 widget centered at origin
const fakeWidget = {
    track: { pos: { x: 0, y: 0, z: 0 }, box: { w: 20, h: 20, d: 20 } },
    mesh: {
        position: makeVec(0, 0, 0),
        getBoundingBox: () => new FakeBox3(makeVec(-10, -10, 0), makeVec(10, 10, 20)),
    },
    move(x, y, z, abs) {
        this.track.pos = abs
            ? { x, y, z }
            : { x: this.track.pos.x + x, y: this.track.pos.y + y, z: this.track.pos.z + z };
        moves.push({ x, y, z, abs });
    },
};
fakeWidget.mesh.widget = fakeWidget;
fakeWidget.group = [fakeWidget];
selectedApi.widgets.all = () => [fakeWidget];
selection.add(fakeWidget);

async function runPositionPrompt({ mode, device, process, response }) {
    fakeWidget.track.pos = { x: 0, y: 0, z: 0 };
    activeMode = mode;
    activeSettings = { device, process };
    promptResolve = response;
    moves = [];
    selection.input_position();
    await Promise.resolve();
    return moves;
}

const baseDevice = { bedWidth: 200, bedDepth: 100, originCenter: false, bedRound: false };
const baseProcess = { camOriginCenter: false, ctOriginCenter: false };

// Cancel / null / empty input leave selection unmoved
for (const cancelledValue of [undefined, null, '']) {
    const result = await runPositionPrompt({
        mode: MODES.CAM,
        device: { ...baseDevice, originCenter: true },
        process: { ...baseProcess, camOriginCenter: false },
        response: cancelledValue,
    });
    assert.equal(result.length, 0, `response ${String(cancelledValue)} must not move selection`);
}

// CAM obeys camOriginCenter only (corner -> (-90, -40, 0), center -> (15, 25, 3))
let moveResult = await runPositionPrompt({
    mode: MODES.CAM,
    device: { ...baseDevice, originCenter: true, bedRound: true },
    process: { camOriginCenter: false, ctOriginCenter: true },
    response: '0,0',
});
assert.deepEqual(moveResult, [{ x: -90, y: -40, z: 0, abs: true }]);

moveResult = await runPositionPrompt({
    mode: MODES.CAM,
    device: { ...baseDevice, originCenter: false, bedRound: false },
    process: { camOriginCenter: true, ctOriginCenter: false },
    response: '15,25,3',
});
assert.deepEqual(moveResult, [{ x: 15, y: 25, z: 3, abs: true }]);

// FDM obeys device.originCenter || device.bedRound only
for (const [deviceOverrides, expected] of [
    [{ originCenter: true, bedRound: false }, { x: 10, y: 20, z: 0, abs: true }],
    [{ originCenter: false, bedRound: true }, { x: 10, y: 20, z: 0, abs: true }],
    [{ originCenter: false, bedRound: false }, { x: -80, y: -20, z: 0, abs: true }],
]) {
    moveResult = await runPositionPrompt({
        mode: MODES.FDM,
        device: { ...baseDevice, ...deviceOverrides },
        process: { camOriginCenter: true, ctOriginCenter: true },
        response: '10,20',
    });
    assert.deepEqual(moveResult, [expected]);
}

// SLA always uses corner origin even when all center flags are true
moveResult = await runPositionPrompt({
    mode: MODES.SLA,
    device: { ...baseDevice, originCenter: true, bedRound: true },
    process: { camOriginCenter: true, ctOriginCenter: true },
    response: '0,0',
});
assert.deepEqual(moveResult, [{ x: -90, y: -40, z: 0, abs: true }]);

// 2D modes obey device.originCenter || process.ctOriginCenter
for (const twoDMode of [MODES.LASER, MODES.DRAG, MODES.WJET, MODES.WEDM]) {
    moveResult = await runPositionPrompt({
        mode: twoDMode,
        device: { ...baseDevice, originCenter: false, bedRound: false },
        process: { camOriginCenter: false, ctOriginCenter: true },
        response: '10,20',
    });
    assert.deepEqual(moveResult, [{ x: 10, y: 20, z: 0, abs: true }]);

    moveResult = await runPositionPrompt({
        mode: twoDMode,
        device: { ...baseDevice, originCenter: true, bedRound: false },
        process: { camOriginCenter: false, ctOriginCenter: false },
        response: '10,20',
    });
    assert.deepEqual(moveResult, [{ x: 10, y: 20, z: 0, abs: true }]);

    moveResult = await runPositionPrompt({
        mode: twoDMode,
        device: { ...baseDevice, originCenter: false, bedRound: true },
        process: { camOriginCenter: true, ctOriginCenter: false },
        response: '0,0',
    });
    assert.deepEqual(moveResult, [{ x: -90, y: -40, z: 0, abs: true }]);
}

// --- Test 3 (ui-24): Real keyboard.js handles Ctrl+W in keydown with modal/focus guards ---
const keyboardSource = await readFile(new URL('../src/kiri/app/keyboard.js', import.meta.url), 'utf8');
let edgeToggleCount = 0;
let ghostToggleCount = 0;
let registeredHandlers = {};
let modalVisible = false;
let activeElement = { nodeName: 'BODY' };

const keyboardContext = vm.createContext({
    self: {},
    $: id => {
        if (id === 'render-edges') return { onclick: () => edgeToggleCount++ };
        if (id === 'render-ghost') return { onclick: () => ghostToggleCount++ };
        if (id === 'render-solid' || id === 'render-wire') return { onclick: () => {} };
        return null;
    },
    Math,
    Object,
    Array,
    console,
});
const keyboardModule = new vm.SourceTextModule(keyboardSource, { context: keyboardContext });
await keyboardModule.link(makeLinker(keyboardContext, {}));
await keyboardModule.evaluate();
const { keyboard } = keyboardModule.namespace;

keyboard.init({
    api: {
        modal: { visible: () => modalVisible },
        feature: { on_key: null, on_key2: [] },
        local: {
            getBoolean: () => false,
            getFloat: () => 1.0,
        },
        event: { emit() {} },
    },
    platform: {},
    selection: {},
    slider: { getRange: () => ({ hi: 0, max: 10 }) },
    space: {
        event: {
            addHandlers(_owner, pairs) {
                for (let i = 0; i < pairs.length; i += 2) {
                    registeredHandlers[pairs[i]] = pairs[i + 1];
                }
            },
        },
    },
    catalog: {},
    sdb: {},
    uc: {},
    setCtrl: {},
    VIEWS: {},
    DOC: {
        get activeElement() {
            return activeElement;
        },
    },
    WIN: {},
    rotateInputSelection: () => {},
    settingsLoad: () => {},
});

function makeKeyEvent(overrides) {
    const state = { prevented: false, stopped: false };
    const event = {
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault() {
            state.prevented = true;
        },
        stopPropagation() {
            state.stopped = true;
        },
        ...overrides,
    };
    return { event, state };
}

// Ctrl+W on keydown toggles edges and cancels browser tab-close default
let ctrlW = makeKeyEvent({ keyCode: 87, key: 'w', ctrlKey: true });
registeredHandlers.keydown(ctrlW.event);
assert.equal(edgeToggleCount, 1);
assert.equal(ctrlW.state.prevented, true);
assert.equal(ctrlW.state.stopped, true);

// Plain W without Ctrl does not toggle edges on keydown
let plainW = makeKeyEvent({ keyCode: 87, key: 'w', ctrlKey: false });
registeredHandlers.keydown(plainW.event);
assert.equal(edgeToggleCount, 1);
assert.equal(plainW.state.prevented, false);

// Modal visible guard blocks Ctrl+W
modalVisible = true;
ctrlW = makeKeyEvent({ keyCode: 87, key: 'w', ctrlKey: true });
assert.equal(registeredHandlers.keydown(ctrlW.event), false);
assert.equal(edgeToggleCount, 1);
assert.equal(ctrlW.state.prevented, false);
modalVisible = false;

// Input and textarea focus guards block Ctrl+W
for (const tag of ['INPUT', 'TEXTAREA']) {
    activeElement = { nodeName: tag };
    ctrlW = makeKeyEvent({ keyCode: 87, key: 'w', ctrlKey: true });
    registeredHandlers.keydown(ctrlW.event);
    assert.equal(edgeToggleCount, 1, `Ctrl+W blocked when ${tag} has focus`);
    assert.equal(ctrlW.state.prevented, false);
}
activeElement = { nodeName: 'BODY' };

// Keypress no longer intercepts Ctrl+W for render-edges; it falls through to ghost toggle
const keyPressCtrlW = makeKeyEvent({ keyCode: 119, key: 'w', ctrlKey: true });
registeredHandlers.keypress(keyPressCtrlW.event);
assert.equal(edgeToggleCount, 1, 'keypress Ctrl+W must not toggle edges');
assert.equal(ghostToggleCount, 1, 'keypress w falls through to render-ghost');

console.log('ui-inputs-position-shortcuts: PASS');

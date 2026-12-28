// Run with: node --experimental-vm-modules test/cam-tab-mirror.mjs
// Verify widget.mirror payload destructuring in init-ui.js and tab mirroring (cam-64),
// plus repeat tab deletion, rotateTabs offsets/matrices, and restoreTabs quaternion normalization (cam-65).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as THREE from 'three';
import '../src/add/array.js';

globalThis.self = globalThis;
await import('../src/add/class.js');
globalThis.THREE = THREE;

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

function makeEventBus() {
    const handlers = new Map();
    return {
        on(event, fn) {
            const events = Array.isArray(event) ? event : [event];
            for (const name of events) {
                if (!handlers.has(name)) handlers.set(name, []);
                handlers.get(name).push(fn);
            }
            return this;
        },
        emit(event, ...args) {
            for (const fn of handlers.get(event) || []) {
                fn(...args);
            }
        },
    };
}

function assertQuatClose(actual, expected, label) {
    // Quaternions q and -q encode the same 3D orientation.
    const dot = actual[0] * expected[0] + actual[1] * expected[1] + actual[2] * expected[2] + actual[3] * expected[3];
    const sign = dot < 0 ? -1 : 1;
    for (let i = 0; i < 4; i++) {
        assert.ok(
            Math.abs(actual[i] - sign * expected[i]) < 1e-6,
            `${label} component ${i}: expected ${sign * expected[i]}, got ${actual[i]}`
        );
    }
}

function makeSpyBoxGeometry() {
    const geo = new THREE.BoxGeometry(2, 4, 6);
    const appliedMatrices = [];
    const origApply = geo.applyMatrix4.bind(geo);
    geo.applyMatrix4 = (matrix) => {
        appliedMatrices.push(matrix.clone());
        return origApply(matrix);
    };
    return { geo, appliedMatrices };
}

const annoStore = {};
const addedBoxes = [];
const clearedHoleWidgets = [];
const unselectedTraceWidgets = [];
const events = makeEventBus();
const mockApi = {
    const: { VIEWS: { ARRANGE: 1, PREVIEW: 2, ANIMATE: 3 }, STACKS: {} },
    noop() {},
    ui: { func: { animate: {} } },
    uc: { setVisible() {}, setClass() {} },
    event: events,
    platform: { update_bounds() {} },
    feature: {},
    widgets: {
        annotate(id) {
            assert.notEqual(id, undefined, 'annotate must receive a real widget.id');
            return annoStore[id] || (annoStore[id] = { tab: [] });
        },
        all() { return []; },
    },
    conf: { save() {} },
};

const clTab = await loadWithMocks('../src/kiri/mode/cam/app/cl-tab.js', {
    '../../../app/api.js': { api: mockApi },
    '../../../app/color/schemes.js': { colorSchemeRegistry: { getScheme: () => ({}) } },
    './init-ui.js': { env: {}, isDark: () => false },
    '../../../app/boxes.js': {
        addbox(pos, color, id, dim, opts) {
            const box = {
                position: { x: pos.x, y: pos.y, z: pos.z },
                geometry: makeSpyBoxGeometry().geo,
                material: { color: { r: 0 } },
                opts,
            };
            addedBoxes.push({ id, pos, rot: opts.rotate, box });
            return box;
        },
        delbox() {},
        clearboxes() {},
    },
    './cl-trace.js': { traceDone() {} },
    '../../../../moto/space.js': { space: { update() {} } },
});
const { mirrorTabs, rotateTabs, restoreTabs, tabHover, tabHoverUp } = clTab;

// --- cam-64: execute real init-ui.js and emit widget.mirror with { widget } ---
const initUi = await loadWithMocks('../src/kiri/mode/cam/app/init-ui.js', {
    '../../../../moto/webui.js': { $: () => ({}) },
    '../../../app/api.js': { api: mockApi },
    './anim-2d.js': { animate() {}, animate_clear() {} },
    './anim-3d.js': { animate2() {}, animate_clear2() {} },
    './cl-ops.js': { createPopOps() {}, refreshActivePopOp() {} },
    './cl-vars.js': { initVars() {}, refreshVarStates() {}, varsRender() {} },
    '../core/vars.js': {
        evalOpNumeric: (op, field, _settings, fallback = 0) => Number(op?.[field] ?? fallback) || fallback,
        getPrecedingToolId: () => null,
        validateOp: () => ({ errors: [], warnings: [] }),
    },
    './cl-helical.js': { helicalOn: false, helicalDone() {} },
    './cl-thread.js': { threadOn: false, threadDone() {}, clearThreadRec() {} },
    './cl-hole.js': {
        holeSelOn: false,
        selectHolesDone() {},
        clearHolesRec(widget) { clearedHoleWidgets.push(widget); },
    },
    '../../../../load/file.js': { load: {} },
    '../../../app/layers.js': { Layers: class {} },
    './cl-origin.js': { originSelectDone() {} },
    './cl-tab.js': {
        recreateTabs() {},
        tabAdd() {},
        tabDone() {},
        tabClear() {},
        restoreTabs,
        rotateTabs,
        updateTabs() {},
        clearTabs() {},
        mirrorTabs,
    },
    './cl-stock.js': { showZTop() {}, showZBottom() {}, updateStock() {} },
    '../../../../moto/space.js': { space: { world: {}, platform: { setColor() {} } } },
    '../../../app/stack.js': { Stack: class {} },
    './cl-surface.js': { surfaceOn: false, surfaceDone() {} },
    './cl-trace.js': {
        traceOn: false,
        traceDone() {},
        unselectTraces(widget) { unselectedTraceWidgets.push(widget); },
    },
    '../../../app/widget.js': { Widget: class {}, newWidget() {} },
    './cl-zplane.js': { zPlaneStart() {}, zPlaneDone() {}, zPlaneSelecting: false },
});

initUi.init();
initUi.env.isCamMode = true;
initUi.env.flipping = false;

const boxASpy = makeSpyBoxGeometry();
const boxBSpy = makeSpyBoxGeometry();
const boxA = { material: { color: { r: 0 } }, position: { x: 14, y: 0, z: 0 }, geometry: boxASpy.geo };
const boxB = { material: { color: { r: 0 } }, position: { x: -5, y: 2, z: 0 }, geometry: boxBSpy.geo };
const widget = {
    id: 'w1',
    adds: [boxA, boxB],
    mesh: { remove() {} },
    tabs: { 1: { box: boxA }, 2: { box: boxB } },
    track: { center: { dx: 3, dy: -2 } },
    saveState() {},
};

const origQuatA = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, Math.PI / 6));
const origQuatB = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, Math.PI / 2));
annoStore.w1 = {
    tab: [
        { id: 1, pos: { x: 14, y: 0, z: 0 }, rot: { isQuaternion: true, _x: origQuatA.x, _y: origQuatA.y, _z: origQuatA.z, _w: origQuatA.w } },
        { id: 2, pos: { x: -5, y: 2, z: 0 }, rot: origQuatB.toArray() },
        // Missing tab.box entry plus plain {_x,_y,_z,_w} without isQuaternion
        { id: 3, pos: { x: 7, y: 1, z: 0 }, rot: { _x: 0, _y: 0, _z: 0, _w: 1 } },
    ],
};
boxA.tab = { widget, id: 1, box: boxA };
boxB.tab = { widget, id: 2, box: boxB };

// Widget.mirror() emits { widget: this } (see src/kiri/core/widget.js:563).
events.emit('widget.mirror', { widget });
assert.equal(clearedHoleWidgets[0], widget, 'init-ui widget.mirror must pass unwrapped widget to clearHolesRec');
assert.equal(unselectedTraceWidgets[0], widget, 'init-ui widget.mirror must pass unwrapped widget to unselectTraces');
assert.equal(annoStore.w1.tab[0].pos.x, -14, 'tab 1 X position must mirror');
assert.equal(boxA.position.x, -14, 'tab 1 box X position must mirror');
assert.equal(annoStore.w1.tab[2].pos.x, -7, 'tab without box still mirrors X position');
assert.ok(Array.isArray(annoStore.w1.tab[0].rot), 'mirrored rot stored as array');

// Verify mirrored quaternion and delta rotation matrix applied to boxA geometry.
const expectedMirrorQuatA = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, Math.PI - Math.PI / 6));
assertQuatClose(annoStore.w1.tab[0].rot, expectedMirrorQuatA.toArray(), 'tab 1 mirrored quaternion');
const expectedDelta = expectedMirrorQuatA.clone().multiply(origQuatA.clone().invert());
const expectedDeltaMat = new THREE.Matrix4().makeRotationFromQuaternion(expectedDelta);
assert.equal(boxASpy.appliedMatrices.length, 1, 'mirrorTabs applies one delta rotation matrix to boxA');
for (let i = 0; i < 16; i++) {
    assert.ok(
        Math.abs(boxASpy.appliedMatrices[0].elements[i] - expectedDeltaMat.elements[i]) < 1e-6,
        `mirror delta matrix[${i}] mismatch`
    );
}
// Verify plain {_x,_y,_z,_w} without isQuaternion mirrored properly (0 -> pi around Z).
assertQuatClose(annoStore.w1.tab[2].rot, [0, 0, 1, 0], 'tab 3 plain {_x,_y,_z,_w} mirrored quaternion');

// --- cam-65: rotateTabs numeric pos/rot output with non-zero widget.track.center and matrix check ---
const rotWidget = {
    id: 'wRot',
    tabs: { 10: { box: { position: { x: 0, y: 0, z: 0 }, geometry: makeSpyBoxGeometry().geo } } },
    track: { center: { dx: 3, dy: -2 } },
};
const rotStartQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, Math.PI / 4));
annoStore.wRot = {
    tab: [
        { id: 10, pos: { x: 10, y: 0, z: 5 }, rot: { _x: rotStartQuat.x, _y: rotStartQuat.y, _z: rotStartQuat.z, _w: rotStartQuat.w } },
    ],
};
rotateTabs(rotWidget, 0, 0, Math.PI / 2);
const rotRec = annoStore.wRot.tab[0];
const rotM4 = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(0, 0, Math.PI / 2));
const expectedPos = new THREE.Vector3(10, 0, 5).applyMatrix4(rotM4);
assert.ok(Math.abs(rotRec.pos.x - (expectedPos.x - 3)) < 1e-6, `rotateTabs pos.x applies dx offset: ${rotRec.pos.x}`);
assert.ok(Math.abs(rotRec.pos.y - (expectedPos.y - (-2))) < 1e-6, `rotateTabs pos.y applies dy offset: ${rotRec.pos.y}`);
assert.ok(Math.abs(rotRec.pos.z - expectedPos.z) < 1e-6, `rotateTabs pos.z rotated: ${rotRec.pos.z}`);
const expectedRotQuat = new THREE.Quaternion().multiplyQuaternions(
    rotStartQuat,
    new THREE.Quaternion().setFromRotationMatrix(rotM4)
);
assertQuatClose(rotRec.rot, expectedRotQuat.toArray(), 'rotateTabs output quaternion');
assert.equal(rotWidget.tabs[10].box.position.x, rotRec.pos.x, 'rotateTabs syncs box.position.x');
assert.equal(rotWidget.tabs[10].box.position.y, rotRec.pos.y, 'rotateTabs syncs box.position.y');

// --- cam-65: restoreTabs handles isQuaternion, array, plain {_x,_y,_z,_w}, plain {x,y,z,w}, and null/undefined ---
addedBoxes.length = 0;
const restoreWidget = { id: 'wRestore', tabs: {}, adds: [], mesh: {} };
annoStore.wRestore = {
    tab: [
        { id: 1, pos: { x: 0, y: 0, z: 0 }, dim: { x: 1, y: 1, z: 1 }, rot: { isQuaternion: true, _x: 0, _y: 0, _z: Math.SQRT1_2, _w: Math.SQRT1_2 } },
        { id: 2, pos: { x: 1, y: 0, z: 0 }, dim: { x: 1, y: 1, z: 1 }, rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
        { id: 3, pos: { x: 2, y: 0, z: 0 }, dim: { x: 1, y: 1, z: 1 }, rot: { _x: Math.SQRT1_2, _y: 0, _z: 0, _w: Math.SQRT1_2 } },
        { id: 4, pos: { x: 3, y: 0, z: 0 }, dim: { x: 1, y: 1, z: 1 }, rot: { x: 0, y: 0, z: 1, w: 0 } },
        { id: 5, pos: { x: 4, y: 0, z: 0 }, dim: { x: 1, y: 1, z: 1 }, rot: null },
        { id: 6, pos: { x: 5, y: 0, z: 0 }, dim: { x: 1, y: 1, z: 1 } },
    ],
};
restoreTabs([restoreWidget]);
assert.equal(addedBoxes.length, 6, 'restoreTabs restores all 6 quaternion record formats');
for (const entry of addedBoxes) {
    assert.ok(entry.rot instanceof THREE.Quaternion, `restored tab ${entry.id} uses THREE.Quaternion`);
}
assertQuatClose(addedBoxes[0].rot.toArray(), [0, 0, Math.SQRT1_2, Math.SQRT1_2], 'restoreTabs isQuaternion');
assertQuatClose(addedBoxes[1].rot.toArray(), [0, Math.SQRT1_2, 0, Math.SQRT1_2], 'restoreTabs array');
assertQuatClose(addedBoxes[2].rot.toArray(), [Math.SQRT1_2, 0, 0, Math.SQRT1_2], 'restoreTabs plain {_x,_y,_z,_w}');
assertQuatClose(addedBoxes[3].rot.toArray(), [0, 0, 1, 0], 'restoreTabs plain {x,y,z,w}');
assertQuatClose(addedBoxes[4].rot.toArray(), [0, 0, 0, 1], 'restoreTabs null rot -> identity');
assertQuatClose(addedBoxes[5].rot.toArray(), [0, 0, 0, 1], 'restoreTabs undefined rot -> identity');

// --- cam-65: repeat tabHoverUp after deleting tab B must NOT delete unrelated tab A (index 0) ---
tabHover({ int: { object: { tab: boxB.tab } }, type: 'tab' });
tabHoverUp();
assert.deepEqual(annoStore.w1.tab.map(t => t.id), [1, 3], 'first click deletes hovered tab B');
tabHoverUp();
assert.deepEqual(annoStore.w1.tab.map(t => t.id), [1, 3], 'second click without hover must leave remaining tabs intact');

console.log('cam-tab-mirror: all assertions passed');

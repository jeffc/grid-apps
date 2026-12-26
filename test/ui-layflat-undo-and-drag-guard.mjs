// Run with: node --experimental-vm-modules test/ui-layflat-undo-and-drag-guard.mjs
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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

// --- Test 1: do.js selection.rotate handles quaternions and numeric Euler tuples ---
// Skipped when unreachable src/kiri/app/do.js has been removed (PR-UI-19).
const doUrl = new URL('../src/kiri/app/do.js', import.meta.url);
if (existsSync(doUrl)) {
    const doSource = await readFile(doUrl, 'utf8');
    const listeners = {};
    const calls = [];
    const mockWidgets = [{ rotate(x, y, z) { calls.push({ x, y, z }); } }];
    const api = {
        event: {
            on(names, fn) {
                for (const name of Array.isArray(names) ? names : [names]) {
                    listeners[name] = fn;
                }
            }
        },
        consts: { VIEWS: { ARRANGE: 1 } },
        view: { get: () => 1 },
        doit: {},
        show: { alert: () => 'id' },
        hide: { alert: () => {} },
        selection: { widgets: () => mockWidgets, update_info: () => {} }
    };
    const buttons = { undo: { disabled: false }, redo: { disabled: false }, doit: { style: {} } };
    const doCtx = vm.createContext({
        console,
        $: id => buttons[id] || { disabled: false, style: {} },
        setTimeout,
        clearTimeout,
    });
    const doMod = new vm.SourceTextModule(doSource, { context: doCtx });
    await doMod.link(makeLinker(doCtx, {
        './api.js': { api },
        '../../moto/space.js': { space: { update: () => {} } },
    }));
    await doMod.evaluate();

    function makeQuat(x, y, z, w) {
        return {
            isQuaternion: true,
            x, y, z, w,
            clone() { return makeQuat(this.x, this.y, this.z, this.w); },
            invert() { this.x = -this.x; this.y = -this.y; this.z = -this.z; return this; }
        };
    }
    const q = makeQuat(0.5, 0, 0, 0.866);
    listeners['selection.rotate']({ x: q });
    // Mutate original quaternion after recording to verify clone isolation
    q.x = 99;
    api.doit.undo();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].x.isQuaternion, true);
    assert.equal(calls[0].x.x, -0.5);
    assert.equal(calls[0].x.w, 0.866);
    assert.equal(calls[0].y, undefined);
    api.doit.redo();
    assert.equal(calls[1].x.isQuaternion, true);
    assert.equal(calls[1].x.x, 0.5);
    assert.equal(calls[1].x.w, 0.866);

    // Verify numeric Euler rotation still negates x, y, z
    listeners['selection.rotate']({ x: 0.25, y: -0.5, z: 1 });
    api.doit.undo();
    assert.deepEqual(calls[2], { x: -0.25, y: 0.5, z: -1 });
    api.doit.redo();
    assert.deepEqual(calls[3], { x: 0.25, y: -0.5, z: 1 });
}

// --- Test 2: mouse.js drag handler guards missing on_mouse_drag ---
const mouseSource = await readFile(new URL('../src/kiri/app/mouse.js', import.meta.url), 'utf8');
let dragCb;
const mouseCtx = vm.createContext({
    console,
    THREE: { Vector3: class { set() { return this; } }, Quaternion: class { setFromUnitVectors() { return this; } } }
});
const mouseMod = new vm.SourceTextModule(mouseSource, { context: mouseCtx });
await mouseMod.link(makeLinker(mouseCtx, {}));
await mouseMod.evaluate();
const { interact } = mouseMod.namespace;
const fakeApi = { event: { on() {} }, feature: { hover: true, on_mouse_drag: undefined } };
interact.init({
    space: {
        mouse: {
            onHover() {},
            onHoverUp() {},
            downSelect() {},
            upSelect() {},
            onDrag(fn) { dragCb = fn; },
        },
        view: { get: () => 1 }
    },
    api: fakeApi,
    platform: {},
    selection: {},
    ui: { freeLayout: { checked: false } },
    settings: () => ({}),
    VIEWS: { ARRANGE: 1 },
    onHover: () => {},
    onHoverDown: () => {},
    onHoverUp: () => {},
    onSelectionDrag: () => {},
    onDragDone: () => {},
});
assert.ok(typeof dragCb === 'function');
assert.equal(dragCb({ x: 1, y: 2 }, { x: 1, y: 2 }, false, {}), undefined);
assert.equal(dragCb(null, null, true, null), undefined);
let paintArgs;
fakeApi.feature.on_mouse_drag = args => { paintArgs = args; return true; };
assert.equal(dragCb({ x: 3, y: 4 }, { x: 5, y: 6 }, false, { id: 1 }), true);
assert.deepEqual(JSON.parse(JSON.stringify(paintArgs)), { delta: { x: 3, y: 4 }, offset: { x: 5, y: 6 }, up: false, int: { id: 1 } });

console.log('ui-layflat-undo-and-drag-guard: PASS');

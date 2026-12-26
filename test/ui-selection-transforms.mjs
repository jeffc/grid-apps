// Run with: node --experimental-vm-modules test/ui-selection-transforms.mjs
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

class MockBox3 {
    constructor() {
        this.min = { x: Infinity, y: Infinity, z: Infinity, add(p) { this.x += p.x; this.y += p.y; this.z += p.z; return this; } };
        this.max = { x: -Infinity, y: -Infinity, z: -Infinity, add(p) { this.x += p.x; this.y += p.y; this.z += p.z; return this; } };
    }
    clone() {
        const copy = new MockBox3();
        copy.min.x = this.min.x; copy.min.y = this.min.y; copy.min.z = this.min.z;
        copy.max.x = this.max.x; copy.max.y = this.max.y; copy.max.z = this.max.z;
        return copy;
    }
    union(box) {
        // Match THREE.Box3.union: mutate this and return this
        this.min.x = Math.min(this.min.x, box.min.x);
        this.min.y = Math.min(this.min.y, box.min.y);
        this.min.z = Math.min(this.min.z, box.min.z);
        this.max.x = Math.max(this.max.x, box.max.x);
        this.max.y = Math.max(this.max.y, box.max.y);
        this.max.z = Math.max(this.max.z, box.max.z);
        return this;
    }
}

// --- Test 1: Real src/kiri/app/selected.js (ui-18, ui-20, ui-22) ---
const selSrc = await readFile(new URL('../src/kiri/app/selected.js', import.meta.url), 'utf8');
let alerts = [];
let objRecs = null;
let stlRecs = null;
const enterHandlers = new Map();
const ui = {
    size: {
        X: { value: 100, was: 100 },
        Y: { value: 100, was: 100 },
        Z: { value: 0.08, was: 0.08 },
    },
    scale: {
        X: { value: 1, was: 2 },
        Y: { value: 2, was: 2 },
        Z: { value: 1, was: undefined },
    },
    lock: {
        X: { checked: true },
        Y: { checked: true },
        Z: { checked: true },
    },
    toolName: {}, toolNum: {}, toolFluteDiam: {}, toolFluteLen: {},
    toolShaftDiam: {}, toolShaftLen: {}, toolTaperTip: {}, toolTaperAngle: {},
};
const selApi = {
    ui,
    event: { emit() {} },
    alerts: { show: msg => alerts.push(msg) },
    view: { unit_scale: () => 1, is_arrange: () => true },
    widgets: { all: () => [] },
    conf: { get: () => ({ device: { bedWidth: 200, bedDepth: 200, bedBelt: false }, process: {}, bounds_sel: {} }) },
    platform: { update_bounds() {} },
    space: { auto_save() {} },
    uc: {},
    tool: {},
};
const selCtx = vm.createContext({
    console,
    self: { THREE: { Box3: MockBox3 } },
});
vm.runInContext(`
    Array.prototype.addOnce = function(v) { if (!this.includes(v)) this.push(v); return this; };
    Array.prototype.remove = function(v) { const i = this.indexOf(v); if (i >= 0) this.splice(i, 1); return this; };
    Array.prototype.last = function() { return this[this.length - 1]; };
    Array.prototype.uniq = function() { return this.slice().sort().filter((x, i, a) => !i || x != a[i - 1]); };
    Number.prototype.round = function(n) { const f = Math.pow(10, n); return Math.round(this * f) / f; };
`, selCtx);
const selMod = new vm.SourceTextModule(selSrc, { context: selCtx });
await selMod.link(makeLinker(selCtx, {
    './api.js': { api: selApi },
    '../../moto/space.js': {
        space: {
            update() {},
            event: {
                onEnterKey(pairs) {
                    for (let i = 0; i < pairs.length; i += 2) {
                        enterHandlers.set(pairs[i], pairs[i + 1]);
                    }
                },
            },
        },
    },
    '../../ext/three.js': { THREE: { Box3: MockBox3 } },
    '../../mesh/tool.js': { tool: {} },
    '../../load/obj.js': { encode: recs => { objRecs = recs; return recs; } },
    '../../load/stl.js': { encode: recs => { stlRecs = recs; return recs; } },
    '../../moto/webui.js': { $: () => ({}) },
}));
await selMod.evaluate();
const { selection } = selMod.namespace;

// ui-18: non-adjacent same-size groups move, rotate, and scale once each
const g1 = [];
const g2 = [];
function mkWidget(id, grp, x) {
    const box = new MockBox3();
    box.min.x = 0; box.min.y = 0; box.min.z = 0;
    box.max.x = 10; box.max.y = 10; box.max.z = 1;
    const w = {
        id,
        group: grp,
        meta: { file: `${id}.stl` },
        track: { pos: { x, y: 0, z: 0 }, rot: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 }, box: { w: 10, h: 10, d: 1 } },
        mesh: {
            position: { x, y: 0, z: 0 },
            geometry: { attributes: { position: { array: new Float32Array([0, 0, 0]), count: 1 } } },
            getBoundingBox: () => box,
        },
        move(dx) { this.group.forEach(m => { m.track.pos.x += dx; m.mesh.position.x += dx; }); },
        rotate(rx, ry, rz) { this.group.forEach(m => { m.track.rot.x += rx; m.track.rot.y += ry; m.track.rot.z += rz; }); },
        scale(sx, sy, sz) {
            this.group.forEach(m => {
                m._scaleCalls = (m._scaleCalls || 0) + 1;
                m._lastScale = [sx, sy, sz];
                m.track.scale.x *= sx;
                m.track.scale.y *= sy;
                m.track.scale.z *= sz;
            });
        },
    };
    w.mesh.widget = w;
    grp.push(w);
    return w;
}
const w1a = mkWidget('1a', g1, 0), w1b = mkWidget('1b', g1, 0);
const w2a = mkWidget('2a', g2, 0), w2b = mkWidget('2b', g2, 0);
selection.add(w1a);
selection.add(w2a);
selection.add(w1b); // interleaved: [w1a, w2a, w1b]

selection.move(10, 0, 0);
assert.equal(w1a.track.pos.x, 10, 'g1 moved once by +10, not +20');
assert.equal(w2a.track.pos.x, 10, 'g2 moved once by +10');

selection.rotate(0.5, 0, 0);
assert.equal(w1a.track.rot.x, 0.5, 'g1 rotated once by 0.5, not 1.0');
assert.equal(w2a.track.rot.x, 0.5, 'g2 rotated once by 0.5');

selection.scale(2, 1, 1);
assert.equal(w1a._scaleCalls, 1, 'g1 scaled once, not twice');
assert.equal(w2a._scaleCalls, 1, 'g2 scaled once');
assert.equal(w1a.track.scale.x, 2);

// ui-20: multi-widget OBJ and STL exports offset exactly 2 selected widgets by track.pos
selection.remove(w1b); // ensure strictly 2 widgets selected: w1a and w2a
w1a.track.pos = { x: -30, y: 0, z: 0 };
w2a.track.pos = { x: 30, y: 5, z: 2 };
selection.export('obj');
assert.equal(objRecs.length, 2, 'multi-widget OBJ export contains 2 records');
assert.deepEqual([...objRecs[0].varr], [-30, 0, 0]);
assert.deepEqual([...objRecs[1].varr], [30, 5, 2]);

selection.export('stl');
assert.equal(stlRecs.length, 2, 'multi-widget STL export contains 2 records');
assert.deepEqual([...stlRecs[0].varr], [-30, 0, 0]);
assert.deepEqual([...stlRecs[1].varr], [30, 5, 2]);

// Single-widget OBJ and STL exports keep vertices un-offset
selection.remove(w2a);
selection.export('obj');
assert.equal(objRecs.length, 1);
assert.deepEqual([...objRecs[0].varr], [0, 0, 0]);
selection.export('stl');
assert.equal(stlRecs.length, 1);
assert.deepEqual([...stlRecs[0].varr], [0, 0, 0]);

// ui-22a: deselect clears both .value and .was for all size and scale fields
selection.remove(w1a);
selection.update_info();
for (const axis of ['X', 'Y', 'Z']) {
    assert.equal(ui.size[axis].value, 0, `ui.size.${axis}.value reset to 0`);
    assert.equal(ui.size[axis].was, 0, `ui.size.${axis}.was reset to 0`);
    assert.equal(ui.scale[axis].value, 1, `ui.scale.${axis}.value reset to 1`);
    assert.equal(ui.scale[axis].was, 1, `ui.scale.${axis}.was reset to 1`);
}

// ui-22b and ui-22c: invoke real input_resize and input_scale via selection.input_binding(ui)
selection.input_binding(ui);
const sizeXHandler = enterHandlers.get(ui.size.X);
const scaleXHandler = enterHandlers.get(ui.scale.X);
assert.equal(typeof sizeXHandler, 'function', 'input_binding registers ui.size.X handler');
assert.equal(typeof scaleXHandler, 'function', 'input_binding registers ui.scale.X handler');

// ui-22b: thin part Z=0.08 scaled by 1.2x must be accepted (validates ratio, not absolute Z)
selection.add(w1a);
w1a.track.scale = { x: 1, y: 1, z: 1 };
ui.size.X = { value: 120, was: 100 };
ui.size.Y = { value: 100, was: 100 };
ui.size.Z = { value: 0.08, was: 0.08 };
ui.lock.X.checked = true; ui.lock.Y.checked = true; ui.lock.Z.checked = true;
alerts = [];
sizeXHandler({ target: ui.size.X });
assert.equal(alerts.length, 0, 'thin part 1.2x resize must be allowed');
assert.deepEqual(w1a._lastScale, [1.2, 1.2, 1.2]);

// ui-22b: ratio < 0.1 must still be rejected
ui.size.X = { value: 5, was: 100 };
alerts = [];
sizeXHandler({ target: ui.size.X });
assert.deepEqual(alerts, ['invalid scale value'], 'resize ratio < 0.1 must alert');

// ui-22b: missing ui.size.X.was falls back to ui.size.X.value (not ui.scale.X.value)
ui.size.X = { value: 100, was: undefined };
ui.size.Y = { value: 100, was: 100 };
ui.size.Z = { value: 10, was: 10 };
ui.scale.X = { value: 999, was: 999 };
ui.lock.X.checked = true; ui.lock.Y.checked = false; ui.lock.Z.checked = false;
alerts = [];
sizeXHandler({ target: ui.size.X });
assert.equal(alerts.length, 0);
assert.equal(ui.size.X.value, 10000, 'missing size.X.was falls back to size.X.value (100 * 100), not scale.X.value (999)');

// ui-22c: input_scale Z fallback uses ui.scale.Z.value (1), not ui.scale.Y.value (2)
ui.scale.X = { value: 1, was: 1 };
ui.scale.Y = { value: 2, was: 2 };
ui.scale.Z = { value: 1, was: undefined };
ui.lock.X.checked = true; ui.lock.Y.checked = false; ui.lock.Z.checked = true;
alerts = [];
scaleXHandler({ target: ui.scale.X });
assert.equal(alerts.length, 0);
assert.equal(ui.scale.Z.value, 1, 'Z fallback reads scale.Z.value (1), not scale.Y.value (2)');
assert.equal(ui.scale.Z.was, 1);

// --- Test 2: Real src/kiri/core/widget.js Group.merge() and Group.split() (ui-18) ---
const widgetSrc = await readFile(new URL('../src/kiri/core/widget.js', import.meta.url), 'utf8');
const widgetCtx = vm.createContext({
    console,
    self: { kiri_api: {} },
});
vm.runInContext(`
    Array.prototype.uniq = function() { return this.slice().sort().filter((x, i, a) => !i || x != a[i - 1]); };
`, widgetCtx);
const widgetMod = new vm.SourceTextModule(widgetSrc, { context: widgetCtx });
await widgetMod.link(makeLinker(widgetCtx, {
    '../core/codec.js': { decode() {} },
    '../../mesh/util.js': { util: {} },
    '../../mesh/tool.js': { tool: {} },
    '../../geo/points.js': { verticesToPoints() {} },
    '../../geo/point.js': { newPoint() {} },
    '../../geo/polygon.js': { newPolygon() {} },
    '../../geo/polygons.js': { polygons: {} },
    '../../geo/slicer.js': { checkOverUnderOn() {}, intersectPoints() {} },
}));
await widgetMod.evaluate();
const { Widget } = widgetMod.namespace;

const wg1 = Widget.Groups.forid('wg1');
const wg2 = Widget.Groups.forid('wg2');
function mkCoreWidget(id, group) {
    const w = {
        id,
        group,
        track: { pos: { x: 0, y: 0, z: 0 } },
        groupBounds: () => new MockBox3(),
        moveMesh() {},
        _move() {},
    };
    group.push(w);
    return w;
}
const c1a = mkCoreWidget('c1a', wg1);
const c1b = mkCoreWidget('c1b', wg1);
const c2a = mkCoreWidget('c2a', wg2);
const c2b = mkCoreWidget('c2b', wg2);

// Interleaved [c1a, c2a, c1b] fails under Array.uniq() because distinct object arrays stringify identically
Widget.Groups.merge([c1a, c2a, c1b]);
assert.equal(Widget.Groups.list().length, 1, 'Group.merge collapses interleaved groups into one');
assert.equal(Widget.Groups.list()[0].length, 4, 'merged group contains all 4 widgets with no duplicates');
assert.ok(c1a.group === c2a.group && c2a.group === c1b.group && c1b.group === c2b.group);

// Re-group into two distinct 2-widget groups and verify Group.split([s1a, s2a, s1b]) splits cleanly
Widget.Groups.split([c1a]);
assert.equal(Widget.Groups.list().length, 4, 'Group.split separates merged group into 4 singletons');
Widget.Groups.merge([c1a, c1b]);
Widget.Groups.merge([c2a, c2b]);
assert.equal(Widget.Groups.list().length, 2, 'two groups recreated');
Widget.Groups.split([c1a, c2a, c1b]);
assert.equal(Widget.Groups.list().length, 4, 'Group.split on interleaved selection separates all 4 widgets');
for (const grp of Widget.Groups.list()) {
    assert.equal(grp.length, 1, 'each split group has exactly 1 widget');
}

// --- Test 3: Real src/kiri/app/platform.js select() and deselect() (ui-23) ---
const platSrc = await readFile(new URL('../src/kiri/app/platform.js', import.meta.url), 'utf8');
const selectedSet = new Set();
const platWidgets = [];
const platEvents = [];
const platApi = {
    event: { emit: (ev, w) => platEvents.push([ev, w?.id]) },
    view: { is_arrange: () => true },
    mode: { get_id: () => 0 },
    space: { is_dark: () => false },
    widgets: { each: fn => platWidgets.forEach(fn) },
    conf: { get: () => ({ device: {} }) },
    selection: {
        contains: w => selectedSet.has(w),
        add: w => selectedSet.add(w),
        remove: w => selectedSet.delete(w),
        count: () => selectedSet.size,
        update_info() {},
        update_bounds() {},
        widgets: () => [...selectedSet],
        for_widgets: fn => [...selectedSet].forEach(fn),
        meshes: () => [...selectedSet].map(w => w.mesh),
    },
};
const platCtx = vm.createContext({ console });
const platMod = new vm.SourceTextModule(platSrc, { context: platCtx });
await platMod.link(makeLinker(platCtx, {
    '../../moto/webui.js': { $: () => null, h: {} },
    '../core/utils.js': { ajax() {}, js2o: v => v },
    './api.js': { api: platApi },
    './consts.js': { MODES: { FDM: 0 } },
    './color/schemes.js': { colorSchemeRegistry: { getScheme: () => ({ widget: { selected: 1, deselected: 0 } }) } },
    '../../load/file.js': { load() {} },
    '../../load/url.js': { load_url() {} },
    '../../geo/bounds.js': { newBounds() {} },
    './pack.js': { Packer: class {} },
    '../../moto/space.js': { space: { update() {}, platform: { update() {} } } },
    '../../ext/three.js': { THREE: { Vector3: class { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } } } },
    './widget.js': { Widget: class {}, newWidget() {}, clearPendingSaveTimer: () => {} },
}));
await platMod.evaluate();
const { platform } = platMod.namespace;

const a = { id: 'a', group: [], isVisible: () => true, setColor() {} }; a.group.push(a);
const b1 = { id: 'b1', group: [], isVisible: () => true, setColor() {} };
const b2 = { id: 'b2', group: b1.group, isVisible: () => true, setColor() {} };
b1.group.push(b1, b2);
platWidgets.push(a, b1, b2);

// Non-shift select replaces selection with entire group
platform.select(a, false, true);
assert.deepEqual([...selectedSet].map(w => w.id), ['a']);
platform.select(b1, false, true);
assert.deepEqual([...selectedSet].map(w => w.id).sort(), ['b1', 'b2'], 'shift=false replaces selection with group');

// Non-shift re-select on already-selected group keeps the group selected
platform.select(b1, false, true);
assert.deepEqual([...selectedSet].map(w => w.id).sort(), ['b1', 'b2'], 'shift=false on selected group keeps it selected');

// Shift+select on already-selected group toggles entire group off
platform.select(b1, true, true);
assert.equal(selectedSet.size, 0, 'shift=true on selected group toggles it off');

// Shift+select on unselected group adds the entire group to existing selection
platform.select(a, false, true);
platform.select(b1, true, true);
assert.deepEqual([...selectedSet].map(w => w.id).sort(), ['a', 'b1', 'b2'], 'shift=true adds unselected group');

// Shift+select on partially selected group completes selection of the group
selectedSet.delete(b2);
assert.deepEqual([...selectedSet].map(w => w.id).sort(), ['a', 'b1']);
platform.select(b1, true, true);
assert.deepEqual([...selectedSet].map(w => w.id).sort(), ['a', 'b1', 'b2'], 'shift=true on partial group selects remaining members');

// Direct verification that platform.deselect(undefined, false) forwards recurse=false
const origDeselect = platform.deselect;
const deselectCalls = [];
platform.deselect = function (widget, recurse) {
    deselectCalls.push([widget?.id ?? null, recurse]);
    return origDeselect.call(this, widget, recurse);
};
origDeselect(undefined, false);
platform.deselect = origDeselect;
assert.deepEqual(
    deselectCalls,
    [['a', false], ['b1', false], ['b2', false]],
    'deselect(undefined, false) must forward recurse=false to each widget call'
);

console.log('ui-selection-transforms: PASS');

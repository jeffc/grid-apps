// Run with: node --experimental-vm-modules test/ui-widgets-replace-and-groups.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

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

// --- Test 1: widgets.replace isolates buffers/matrices, preserves scale, handles file input ---
const widgetsSource = await readFile(new URL('../src/kiri/app/widgets.js', import.meta.url), 'utf8');
const originalOnChange = () => 'import-handler';
const loadFileEl = { accept: '.stl', onchange: originalOnChange };
let createdInput = null;
const calls = [];
const loggedErrors = [];
let loadCalls = [];
let loadImplementation = () => Promise.resolve([{ mesh: new Float32Array([10, 20, 30]) }]);

const widgetsContext = vm.createContext({
    console: {
        log: (...args) => loggedErrors.push(args),
    },
    Object: Object.assign(Object.create(null), {
        clone: obj => structuredClone(obj),
        assign: Object.assign,
        entries: Object.entries,
        keys: Object.keys,
    }),
    document: {
        createElement(tag) {
            assert.equal(tag, 'input');
            createdInput = {
                tag,
                type: '',
                accept: '',
                onchange: null,
                clicked: false,
                click() {
                    this.clicked = true;
                },
            };
            return createdInput;
        },
    },
    Promise,
});

const api = {
    platform: {
        update: () => calls.push('platform.update'),
        update_bounds: () => calls.push('platform.update_bounds'),
    },
    selection: {
        widgets: () => [],
        update_info: () => calls.push('selection.update_info'),
    },
    space: {
        auto_save: () => calls.push('space.auto_save'),
        update: () => calls.push('space.update'),
    },
};

const widgetsModule = new vm.SourceTextModule(widgetsSource, { context: widgetsContext });
await widgetsModule.link(makeLinker(widgetsContext, {
    '../../moto/webui.js': { $: id => (id === 'load-file' ? loadFileEl : null) },
    '../app/api.js': { api },
    '../../load/file.js': {
        load: file => {
            loadCalls.push(file);
            return loadImplementation(file);
        },
    },
    '../app/widget.js': { Widget: class {}, newWidget: () => ({}) },
}));
await widgetsModule.evaluate();
const { widgets } = widgetsModule.namespace;

const seenBuffers = [];
const seenValues = [];
const appliedMatrices = [];
const makeRotoMatrix = label => ({
    label,
    mutated: false,
    isClone: false,
    clone() {
        return { label, mutated: false, isClone: true };
    },
});
const makeFakeWidget = (scaleVal, pos, roto = []) => ({
    track: {
        scale: { x: scaleVal, y: scaleVal, z: scaleVal },
        rot: { x: 0, y: 0, z: 0 },
        pos,
    },
    roto,
    mesh: {
        geometry: {
            applyMatrix4(matrix) {
                // Mutate the passed matrix to expose missing .clone() calls
                matrix.mutated = true;
                appliedMatrices.push(matrix);
            },
        },
    },
    loadVertices(arr) {
        seenBuffers.push(arr.buffer);
        seenValues.push(Array.from(arr));
        arr[0] = 999;
    },
    _scale(x, y, z) {
        this.track.scale.x *= x;
        this.track.scale.y *= y;
        this.track.scale.z *= z;
    },
    center(init) {
        calls.push(`center:${init}`);
    },
});

const sourceMatrix = makeRotoMatrix('rot-z');
const sourceVerts = new Float32Array([1, 2, 3]);
const fakeWidget = makeFakeWidget(2, { x: 5, y: 5, z: 0 }, [sourceMatrix]);
const fakeWidget2 = makeFakeWidget(3, { x: 0, y: 0, z: 0 }, []);
api.selection.widgets = () => [fakeWidget, fakeWidget2];

widgets.replace(sourceVerts);
assert.equal(sourceVerts[0], 1, 'source vertex buffer not mutated');
assert.notEqual(seenBuffers[0], seenBuffers[1], 'each widget gets its own buffer');
assert.deepEqual(seenValues, [[1, 2, 3], [1, 2, 3]], 'second widget receives unmutated vertex copy');
assert.equal(sourceMatrix.mutated, false, 'source rotation matrix is not mutated');
assert.equal(appliedMatrices.length, 1);
assert.equal(appliedMatrices[0].isClone, true, 'applyMatrix4 receives a cloned matrix');
assert.equal(appliedMatrices[0].mutated, true);
assert.equal(fakeWidget.track.scale.x, 2, 'scale not squared (2x stays 2x)');
assert.equal(fakeWidget2.track.scale.x, 3, 'scale not squared (3x stays 3x)');
assert.ok(calls.includes('center:false'));
assert.ok(calls.includes('platform.update_bounds'));
assert.ok(calls.includes('selection.update_info'));
assert.ok(calls.includes('space.auto_save'));
assert.ok(calls.includes('space.update'));

// One-shot file input path does not hijack #load-file.onchange
calls.length = 0;
seenBuffers.length = 0;
seenValues.length = 0;
appliedMatrices.length = 0;
loadCalls = [];

widgets.replace(null, fakeWidget);
assert.equal(loadFileEl.onchange, originalOnChange, '#load-file.onchange not hijacked');
assert.equal(createdInput.type, 'file');
assert.equal(createdInput.clicked, true);
assert.equal(createdInput.accept, '.stl');

// Empty file selection returns early without calling load()
createdInput.onchange({ target: { files: [] } });
await new Promise(resolve => setImmediate(resolve));
assert.equal(loadCalls.length, 0, 'empty files list does not invoke load()');
assert.equal(seenValues.length, 0);

// Selecting a file invokes load(file).then(data => onload(data[0].mesh))
const mockFile = { name: 'replacement.stl' };
createdInput.onchange({ target: { files: [mockFile] } });
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(loadCalls, [mockFile]);
assert.deepEqual(seenValues, [[10, 20, 30]], 'file mesh loaded via onload callback');
assert.equal(fakeWidget.track.scale.x, 2, 'scale preserved across file replace');
assert.equal(sourceMatrix.mutated, false, 'source rotation matrix stays unmutated on file replace');
assert.equal(appliedMatrices[0].isClone, true);
assert.ok(calls.includes('center:false'));
assert.ok(calls.includes('platform.update_bounds'));
assert.ok(calls.includes('selection.update_info'));
assert.ok(calls.includes('space.auto_save'));
assert.ok(calls.includes('space.update'));

// Failed load() is caught and logged instead of becoming an unhandled rejection
const unhandledRejections = [];
const onUnhandled = reason => unhandledRejections.push(reason);
process.on('unhandledRejection', onUnhandled);
try {
    loadImplementation = () => Promise.reject(new Error('bad stl'));
    createdInput.onchange({ target: { files: [{ name: 'broken.stl' }] } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(unhandledRejections.length, 0);
    assert.equal(loggedErrors.length, 1);
    assert.equal(loggedErrors[0][0].error.message, 'bad stl');
} finally {
    process.off('unhandledRejection', onUnhandled);
}

// --- Test 2: Widget.Groups.merge (2-widget and multi-group) and split update track.box w/h/d ---
const coreSource = await readFile(new URL('../src/kiri/core/widget.js', import.meta.url), 'utf8');
const coreContext = vm.createContext({
    console,
    Math,
    Float32Array,
    ArrayBuffer,
    self: {},
});
vm.runInContext('Array.prototype.uniq = function() { return [...new Set(this)]; };', coreContext);
const coreModule = new vm.SourceTextModule(coreSource, { context: coreContext });
await coreModule.link(makeLinker(coreContext, {
    '../core/codec.js': { decode: () => ({}) },
    '../../mesh/util.js': { util: {} },
    '../../mesh/tool.js': { tool: {} },
    '../../geo/points.js': { verticesToPoints: () => [] },
    '../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../geo/polygons.js': { polygons: {} },
    '../../geo/slicer.js': { checkOverUnderOn: () => {}, intersectPoints: () => [] },
}));
await coreModule.evaluate();
const { Widget } = coreModule.namespace;

function makeBox(id, size, pos) {
    const hx = size.w / 2;
    const hy = size.h / 2;
    const hz = size.d / 2;
    const positionArray = new Float32Array([-hx, -hy, -hz, hx, hy, hz]);
    const widget = Object.create(Widget.prototype);
    widget.id = id;
    widget.group = Widget.Groups.forid(id);
    widget.group.push(widget);
    widget.track = { pos: { ...pos }, box: { ...size } };
    widget.setModified = () => {};
    widget.mesh = {
        geometry: { attributes: { position: { array: positionArray, needsUpdate: false } } },
        getBoundingBox() {
            let minX = Infinity;
            let maxX = -Infinity;
            let minY = Infinity;
            let maxY = -Infinity;
            let minZ = Infinity;
            let maxZ = -Infinity;
            for (let i = 0; i < positionArray.length; i += 3) {
                minX = Math.min(minX, positionArray[i]);
                maxX = Math.max(maxX, positionArray[i]);
                minY = Math.min(minY, positionArray[i + 1]);
                maxY = Math.max(maxY, positionArray[i + 1]);
                minZ = Math.min(minZ, positionArray[i + 2]);
                maxZ = Math.max(maxZ, positionArray[i + 2]);
            }
            const makeBoxObj = (min, max) => ({
                min,
                max,
                union(other) {
                    return makeBoxObj(
                        {
                            x: Math.min(this.min.x, other.min.x),
                            y: Math.min(this.min.y, other.min.y),
                            z: Math.min(this.min.z, other.min.z),
                        },
                        {
                            x: Math.max(this.max.x, other.max.x),
                            y: Math.max(this.max.y, other.max.y),
                            z: Math.max(this.max.z, other.max.z),
                        }
                    );
                },
            });
            return makeBoxObj({ x: minX, y: minY, z: minZ }, { x: maxX, y: maxY, z: maxZ });
        },
    };
    widget._move = (x, y, z, abs) => {
        widget.track.pos = abs
            ? { x, y, z }
            : { x: widget.track.pos.x + x, y: widget.track.pos.y + y, z: widget.track.pos.z + z };
    };
    return widget;
}

const w1 = makeBox('a', { w: 20, h: 10, d: 8 }, { x: -30, y: -15, z: 0 });
const w2 = makeBox('b', { w: 20, h: 14, d: 12 }, { x: 30, y: 15, z: 6 });
Widget.Groups.merge([w1, w2]);
// w1 local [-10..10, -5..5, -4..4], w2 shifted (+60, +30, +6) -> [50..70, 23..37, 0..12]
for (const widget of [w1, w2]) {
    assert.equal(widget.track.box.w, 80);
    assert.equal(widget.track.box.h, 42);
    assert.equal(widget.track.box.d, 16);
}
const blocksPair = Widget.Groups.blocks();
assert.equal(blocksPair[0].w, 80);
assert.equal(blocksPair[0].h, 42);

// Form a second 2-widget group and merge both groups together
const w3 = makeBox('c', { w: 10, h: 6, d: 4 }, { x: 50, y: 0, z: 2 });
const w4 = makeBox('d', { w: 10, h: 8, d: 10 }, { x: 60, y: -25, z: 10 });
Widget.Groups.merge([w3, w4]);
// w3 local [-5..5, -3..3, -2..2], w4 shifted (+10, -25, +8) -> [5..15, -29..-21, 3..13]
for (const widget of [w3, w4]) {
    assert.equal(widget.track.box.w, 20);
    assert.equal(widget.track.box.h, 32);
    assert.equal(widget.track.box.d, 15);
}

Widget.Groups.merge([w1, w3]);
// Group 2 shifted (+80, +15, +2) -> X [75..95], Y [-14..18], Z [0..15]
// Union with Group 1 X [-10..70], Y [-5..37], Z [-4..12] -> w=105, h=51, d=19
for (const widget of [w1, w2, w3, w4]) {
    assert.equal(widget.track.box.w, 105);
    assert.equal(widget.track.box.h, 51);
    assert.equal(widget.track.box.d, 19);
}
const mergedBlocks = Widget.Groups.blocks();
assert.equal(mergedBlocks.length, 1);
assert.equal(mergedBlocks[0].w, 105);
assert.equal(mergedBlocks[0].h, 51);

// Split restores each widget's individual w, h, d track.box dimensions
Widget.Groups.split([w1]);
assert.deepEqual(JSON.parse(JSON.stringify(w1.track.box)), { w: 20, h: 10, d: 8 });
assert.deepEqual(JSON.parse(JSON.stringify(w2.track.box)), { w: 20, h: 14, d: 12 });
assert.deepEqual(JSON.parse(JSON.stringify(w3.track.box)), { w: 10, h: 6, d: 4 });
assert.deepEqual(JSON.parse(JSON.stringify(w4.track.box)), { w: 10, h: 8, d: 10 });

console.log('ui-widgets-replace-and-groups: PASS');

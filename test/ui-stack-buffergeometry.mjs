// Run with: node --experimental-vm-modules test/ui-stack-buffergeometry.mjs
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

// --- Test 1: Layers.addPaths() and addFlats() emit vertex counts, not cumulative end indices ---
const layersSrc = await readFile(new URL('../src/kiri/app/layers.js', import.meta.url), 'utf8');
const layersCtx = vm.createContext({
    console,
    Math,
    Object,
    Float32Array,
    Infinity,
});
vm.runInContext('Array.prototype.appendAll = function(a) { this.push(...a); return this; }; Array.prototype.clone = function() { return this.slice(); };', layersCtx);
const layersMod = new vm.SourceTextModule(layersSrc, { context: layersCtx });
await layersMod.link(makeLinker(layersCtx, {
    '../../geo/polygon.js': { newPolygon: () => ({}), Polygon: class {} },
    '../../geo/polygons.js': { polygons: { flatten: arr => arr } },
}));
await layersMod.evaluate();
const { Layers } = layersMod.namespace;

const layers = new Layers();
layers.setLayer('test', { face: 0x111111, line: 0x111111, opacity: 1 });

function makePoly(colorVal) {
    // 10 vertices (30 floats) per polygon
    const faces = new Float32Array(30);
    return {
        length: 3,
        open: false,
        color: colorVal,
        points: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }],
        getZ: () => 0,
        clone: function () { return this; },
        toPath3D: () => ({ faces, normals: Array(30).fill(0) }),
        toPath2D: () => ({ faces: vm.runInContext('Array(10).fill({ x: 0, y: 0, z: 0 })', layersCtx), left: [], right: [], normals: vm.runInContext('[]', layersCtx) }),
    };
}
// addPaths: default(10), colorA(10), colorB(10), colorC(10), default(10)
layers.addPaths([makePoly()], {});
layers.addPaths([makePoly()], { color: { face: 0xaa0000, opacity: 1 } });
layers.addPaths([makePoly()], { color: { face: 0x00aa00, opacity: 1 } });
layers.addPaths([makePoly()], { color: { face: 0x0000aa, opacity: 1 } });
layers.addPaths([makePoly()], {});
const cpath = layers.layers.test.cpath.map(c => ({ start: c.start, count: c.count, face: c.face }));
assert.deepEqual(JSON.parse(JSON.stringify(cpath.slice(0, 4))), [
    { start: 0, count: 10, face: 0x111111 },
    { start: 10, count: 10, face: 0xaa0000 },
    { start: 20, count: 10, face: 0x00aa00 },
    { start: 30, count: 10, face: 0x0000aa },
]);
assert.equal(cpath[4].start, 40);
assert.equal(cpath[4].count, Infinity);
assert.equal(cpath[4].face, 0x111111, 'uncolored poly reverts to default layer color');

// addPaths: first colored matches cur.color -> should NOT produce off-by-one count
const layersSame = new Layers();
layersSame.setLayer('same', { face: 0x111111, opacity: 1 });
layersSame.addPaths([makePoly()], {});
layersSame.addPaths([makePoly()], { color: { face: 0x111111, opacity: 1 } });
assert.equal(layersSame.layers.same.cpath[0].count, Infinity, 'matching color stays open (no indln - 1 off-by-one)');

// addFlats: colorA(10), colorB(10), colorC(10)
const layersFlat = new Layers();
layersFlat.setLayer('flat', { face: 0x222222, opacity: 1 });
layersFlat.addFlats([makePoly()], { color: 0xaa0000 });
layersFlat.addFlats([makePoly()], { color: 0x00aa00 });
layersFlat.addFlats([makePoly()], { color: 0x0000aa });
const cface = layersFlat.layers.flat.cface.map(c => ({ start: c.start, count: c.count, face: c.face }));
assert.equal(cface[0].start, 0);
assert.equal(cface[0].count, 10);
assert.equal(cface[1].start, 10);
assert.equal(cface[1].count, 10);
assert.equal(cface[2].start, 20);
assert.equal(cface[2].count, Infinity);

// --- Test 2: Stack.renderLayer() uses vertex counts for groups and unpacks Point objects in lines ---
const stackSrc = await readFile(new URL('../src/kiri/app/stack.js', import.meta.url), 'utf8');
const groupsAdded = [];
let lastPosArray = null;
class FakeGeo {
    addGroup(start, count, matIdx) { groupsAdded.push([start, count, matIdx]); }
    setAttribute(name, attr) { if (name === 'position') lastPosArray = attr.array; }
    computeVertexNormals() {}
}
const stackCtx = vm.createContext({
    console,
    Math,
    Object,
    Float32Array,
    Infinity,
    THREE: {
        Group: class { add() {} },
        BufferGeometry: FakeGeo,
        BufferAttribute: class { constructor(arr) { this.array = arr; } },
        Float32BufferAttribute: class { constructor(arr) { this.array = Float32Array.from(arr); } },
        LineSegments: class { constructor() { this.position = { set() {} }; this.rotation = { set() {} }; } updateMatrix() {} },
        LineBasicMaterial: class { constructor() {} },
        MeshBasicMaterial: class { constructor() {} },
        MeshLambertMaterial: class { constructor() {} },
        DoubleSide: 2,
    },
});
vm.runInContext('Array.prototype.appendAll = function(a) { this.push(...a); return this; };', stackCtx);
const stackMod = new vm.SourceTextModule(stackSrc, { context: stackCtx });
await stackMod.link(makeLinker(stackCtx, {
    '../../moto/occlude.js': { occluder: {} },
}));
await stackMod.evaluate();
const { Stack } = stackMod.namespace;

const stack = new Stack({ newGroup: () => ({ add() {} }) }, false, false);
const polyWithColor = (c, x) => ({
    id: 1,
    open: true,
    color: c,
    points: [{ x, y: 0, z: 0 }, { x: x + 1, y: 0, z: 0 }],
    length: 2,
});
stack.renderLayer({
    color: { line: 0x000000, opacity: 1 },
    polys: [polyWithColor(0x111111, 0), polyWithColor(0x222222, 2), polyWithColor(0x333333, 4)],
    lines: [{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }],
    faces: [],
}, { add() {} }, 'L0');

assert.equal(groupsAdded.length, 3);
assert.equal(groupsAdded[0][0], 0); assert.equal(groupsAdded[0][1], 2); assert.equal(groupsAdded[0][2], 0);
assert.equal(groupsAdded[1][0], 2); assert.equal(groupsAdded[1][1], 2); assert.equal(groupsAdded[1][2], 1);
assert.equal(groupsAdded[2][0], 4); assert.equal(groupsAdded[2][1], Infinity); assert.equal(groupsAdded[2][2], 2);
// Last 6 floats are the two line Point objects
const lineTail = Array.from(lastPosArray.slice(-6));
assert.deepEqual(lineTail, [1, 2, 3, 4, 5, 6], 'Point objects unpacked without NaN');
assert.equal(Array.from(lastPosArray).filter(Number.isNaN).length, 0, 'zero NaN vertices');

console.log('ui-stack-buffergeometry: PASS');

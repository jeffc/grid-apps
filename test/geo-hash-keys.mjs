// Run with: node --experimental-vm-modules test/geo-hash-keys.mjs
// Verify CSG.indexVertices/fromPositionArray (geo-02, geo-22) and Point.key (geo-23).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.THREE = { Vector3: class Vector3 { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } } };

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

const mockManifold = {
    setup() {},
    Mesh: class Mesh {
        constructor(opts) {
            this.vertProperties = opts.vertProperties;
            this.triVerts = opts.triVerts;
        }
    },
};

const { CSG } = await loadWithMocks('../src/geo/csg.js', {
    '../ext/three.js': { THREE: globalThis.THREE },
    '../ext/manifold.js': { default: () => Promise.resolve(mockManifold) },
});
await new Promise(resolve => setImmediate(resolve));

const { newPoint } = await loadWithMocks('../src/geo/point.js', {
    './base.js': { util: {}, config: { clipper: 100000 }, key: {} },
    './line.js': { newLine: () => ({}) },
    './slope.js': { newSlope: () => ({}) },
});

// geo-02: distinct coordinates that previously collided without delimiters
const swapped = CSG.indexVertices([1, 0, 10, 10, 1, 0, 0, 0, 0]);
assert.equal(swapped.vertices.length / 3, 3);
assert.deepEqual(swapped.index, [0, 1, 2]);

const block = CSG.indexVertices([30, 3, 0, 3, 0, 30, 0, 0, 0]);
assert.equal(block.vertices.length / 3, 3);
assert.deepEqual(block.index, [0, 1, 2]);

// identical vertices and signed zero still weld
const welded = CSG.indexVertices([0, 0, 0, -0, 0, -0, 1, 2, 3]);
assert.equal(welded.vertices.length / 3, 2);
assert.deepEqual(welded.index, [0, 0, 1]);

// geo-22: indexVertices and fromPositionArray share 1000x scale and Math.round (no |0 truncation)
const meshSubMicron = CSG.fromPositionArray([1.0001, 0, 0, 1.0005, 0, 0, 0, 1, 0]);
assert.equal(meshSubMicron.vertProperties.length / 3, 3);
assert.deepEqual([...meshSubMicron.triVerts], [0, 1, 2]);
assert.deepEqual([...meshSubMicron.vertProperties], [1000, 0, 0, 1001, 0, 0, 0, 1000, 0]);

const meshMerged = CSG.fromPositionArray([1.0001, 0, 0, 1.0004, 0, 0, 0, 1, 0]);
assert.equal(meshMerged.vertProperties.length / 3, 2, 'vertices rounding to same 1000x coord must merge');
assert.deepEqual([...meshMerged.triVerts], [0, 0, 1]);

const meshNeg = CSG.fromPositionArray([-1.0009, 0, 0, 0, 0, 0, 0, 1, 0]);
assert.equal(meshNeg.vertProperties[0], -1001, '-1.0009 rounds to -1001 instead of truncating to -1000');

// large coordinate beyond 32-bit |0 at 100000x stays distinct
const largeCoords = CSG.indexVertices([25000, 0, 0, 25000.001, 0, 0, 0, 0, 0]);
assert.equal(largeCoords.vertices.length / 3, 3);

// geo-23: Point.key delimits x,y,z axes
assert.notEqual(newPoint(1, 0, 10).key, newPoint(10, 1, 0).key);
assert.equal(newPoint(1, 0, 10).key, '100000,0,1000000');
assert.equal(newPoint(10, 1, 0).key, '1000000,100000,0');
assert.notEqual(
    newPoint(1.000125, 1.23456, 5).key,
    newPoint(10.00121, 0.23456, 5).key,
    'same-Z distinct points must not share Point.key'
);

console.log('geo-hash-keys: all assertions passed');

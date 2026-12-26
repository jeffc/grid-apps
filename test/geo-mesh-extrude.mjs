// Run with: node --experimental-vm-modules test/geo-mesh-extrude.mjs
// Verify mesh.extrude handles collapsing chamfers, zadd offsets, and split insets (geo-13).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import earcut from 'earcut';
import '../src/add/array.js';

globalThis.self = globalThis;
globalThis.THREE = {
    Vector3: class Vector3 {
        constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    },
};

const moduleCache = new Map();
async function loadModule(url) {
    const key = url.href;
    if (moduleCache.has(key)) return moduleCache.get(key);
    const source = await readFile(url, 'utf8');
    const mod = new vm.SourceTextModule(source, { identifier: key });
    moduleCache.set(key, mod);
    return mod;
}
async function loadReal(url, overrides) {
    const mod = await loadModule(url);
    await mod.link(async (specifier, ref) => {
        if (specifier in overrides) {
            const cacheKey = `override:${specifier}`;
            if (moduleCache.has(cacheKey)) return moduleCache.get(cacheKey);
            const values = overrides[specifier];
            const syn = new vm.SyntheticModule(Object.keys(values), function () {
                for (const [k, v] of Object.entries(values)) this.setExport(k, v);
            });
            moduleCache.set(cacheKey, syn);
            return syn;
        }
        return loadModule(new URL(specifier, ref.identifier));
    });
    await mod.evaluate();
    return mod;
}

const polyMod = await loadReal(new URL('../src/geo/polygon.js', import.meta.url), {
    '../ext/earcut.js': { default: earcut },
});
const { newPolygon } = polyMod.namespace;

function uniqueZs(verts) {
    const zs = new Set();
    for (let i = 2; i < verts.length; i += 3) {
        zs.add(Number(verts[i].toFixed(4)));
    }
    return [...zs].sort((a, b) => a - b);
}

// 1. Collapsing chamfer does not throw and produces a valid extruded mesh
const tiny = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 1, 1);
const tinyVerts = tiny.extrude(5, { chamfer: 2 });
assert.ok(tinyVerts.length > 0, 'collapsing chamfer must still emit unchamfered extrusion');
assert.deepEqual(uniqueZs(tinyVerts), [0, 5]);

// 2. Non-zero zadd keeps top and bottom chamfers at [5, 6, 14, 15]
const box = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 20, 20);
const zaddVerts = box.extrude(10, { zadd: 5, chamfer_top: 1, chamfer_bottom: 1 });
assert.deepEqual(uniqueZs(zaddVerts), [5, 6, 14, 15], 'zadd chamfers must stay within [5, 6, 14, 15]');

// 3. Split inset on dumbbell skips top chamfer without shortening side wall
const dumbbell = newPolygon()
    .add(0, 0, 0).add(0, 10, 0).add(10, 10, 0).add(10, 6, 0)
    .add(12, 6, 0).add(12, 10, 0).add(22, 10, 0).add(22, 0, 0)
    .add(12, 0, 0).add(12, 4, 0).add(10, 4, 0).add(10, 0, 0);
const splitVerts = dumbbell.extrude(10, { chamfer_top: 1.5 });
assert.deepEqual(uniqueZs(splitVerts), [0, 10], 'split inset must keep full [0, 10] wall height with no gap');

console.log('geo-mesh-extrude: all assertions passed');

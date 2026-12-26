// Run with: node --experimental-vm-modules test/geo-slicer-z-buckets.mjs
// Verify slicer.slice negative-Z bucketing, zMax <= 0, boundary inclusion (fdm-38),
// and zero-Z-span return shape (run-09).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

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

const slicerMod = await loadReal(new URL('../src/geo/slicer.js', import.meta.url), {
    '../ext/earcut.js': { default: () => [] },
    '../ext/clip2.esm.js': { ClipperLib: { Clipper: {}, ClipType: {}, JoinType: {}, EndType: {}, PolyFillType: {}, PolyType: {} } },
});
const pointMod = moduleCache.get(new URL('../src/geo/point.js', import.meta.url).href);
const { newPoint } = pointMod.namespace;
const { slice } = slicerMod.namespace;

function tri(a, b, c) {
    return [newPoint(...a), newPoint(...b), newPoint(...c)];
}

// run-09: zero-Z-span mesh returns { slices: [], ... } instead of {}
const flatOut = await slice(tri([0, 0, 0], [10, 0, 0], [0, 10, 0]), {});
assert.ok(Array.isArray(flatOut.slices), 'zero-Z-span output.slices must be an array');
assert.equal(flatOut.slices.length, 0);
assert.ok(Array.isArray(flatOut.zIndexes) && flatOut.zFlat && typeof flatOut.zFlat === 'object');

// fdm-38 case 1: zMin = -10, zMax = 0 produces populated slices
const negOnlyPts = [];
for (let z = -10; z < 0; z += 2) {
    negOnlyPts.push(...tri([0, 0, z], [10, 0, z], [0, 10, z + 2]));
}
const negSeen = [];
const negOut = await slice(negOnlyPts, {
    zMin: -10, zMax: 0, zInc: 2, bucketMin: 5, bucketMax: 5,
    async slicer(zs, pts, opt) {
        for (const z of zs) {
            negSeen.push(z);
            opt.each({ z });
        }
    },
});
assert.deepEqual(negOut.slices.map(s => s.z), [-10, -8, -6, -4, -2, 0]);

// fdm-38 case 2: mixed negative and positive Z retains all slices -10..10
const mixedPts = [];
for (let z = -10; z < 10; z += 2) {
    mixedPts.push(...tri([0, 0, z], [10, 0, z], [0, 10, z + 2]));
}
const mixedOut = await slice(mixedPts, {
    zMin: -10, zMax: 10, zInc: 2, bucketMin: 10, bucketMax: 10,
    async slicer(zs, pts, opt) {
        for (const z of zs) opt.each({ z });
    },
});
assert.deepEqual(mixedOut.slices.map(s => s.z), [-10, -8, -6, -4, -2, 0, 2, 4, 6, 8, 10]);

// fdm-38 case 3: triangle ending exactly on bucket boundary z = 5 enters bucket for slice z = 5
const boundaryPts = [];
for (let z = 0; z < 10; z++) {
    boundaryPts.push(...tri([0, 0, z], [10, 0, z], [0, 10, z + 1]));
}
let slice5Saw4to5 = false;
await slice(boundaryPts, {
    zMin: 0, zMax: 10, indices: [4, 5], bucketMin: 10, bucketMax: 10, overlap: 1,
    async slicer(zs, pts, opt) {
        if (zs.includes(5)) {
            for (let i = 0; i < pts.length; i += 3) {
                const zm = Math.min(pts[i].z, pts[i + 1].z, pts[i + 2].z);
                const zM = Math.max(pts[i].z, pts[i + 1].z, pts[i + 2].z);
                if (zm === 4 && zM === 5) slice5Saw4to5 = true;
            }
        }
        for (const z of zs) opt.each({ z });
    },
});
assert.equal(slice5Saw4to5, true, 'slice at z=5 must receive triangle spanning [4, 5]');

console.log('geo-slicer-z-buckets: all assertions passed');

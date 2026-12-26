// Run with: node --experimental-vm-modules test/geo-polygons-fill-union.mjs
// Verify fillArea covers parts wider than 1000 * spacing (geo-05)
// and unionFaces handles >1000 zero-span and single-cell polygons without NaN grid indices or unbounded recursion (geo-09).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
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
                for (const [key, value] of Object.entries(values)) this.setExport(key, value);
            });
            moduleCache.set(cacheKey, syn);
            return syn;
        }
        return loadModule(new URL(specifier, ref.identifier));
    });
    await mod.evaluate();
    return mod;
}

const polysMod = await loadReal(new URL('../src/geo/polygons.js', import.meta.url), {
    '../ext/earcut.js': { default: () => [] },
});
const polyMod = moduleCache.get(new URL('../src/geo/polygon.js', import.meta.url).href);
const { newPolygon } = polyMod.namespace;
const { fillArea, unionFaces } = polysMod.namespace;

// --- geo-05: 300x10 mm rectangle at 0 deg, 0.1 mm spacing spans -150..150 ---
const rect300 = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 300, 10);
const pts0 = fillArea([rect300], 0, 0.1);
assert.ok(pts0.length > 0, 'fillArea must produce points at 0 deg');
const minX = Math.min(...pts0.map(pt => pt.x));
const maxX = Math.max(...pts0.map(pt => pt.x));
assert.ok(minX <= -149.9, `expected minX near -150, got ${minX}`);
assert.ok(maxX >= 149.9, `expected maxX near 150, got ${maxX}`);

// 20x300 mm strip at 90 deg, 0.1 mm spacing spans -150..150
const strip300 = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 20, 300);
const pts90 = fillArea([strip300], 90, 0.1);
assert.ok(pts90.length > 0, 'fillArea must produce points at 90 deg');
const minY = Math.min(...pts90.map(pt => pt.y));
const maxY = Math.max(...pts90.map(pt => pt.y));
assert.ok(minY <= -149.9, `expected minY near -150, got ${minY}`);
assert.ok(maxY >= 149.9, `expected maxY near 150, got ${maxY}`);

// 300x10 mm strip rotated 45 deg, filled at 45 deg and 0.1 mm spacing spans beyond 1000 * 0.1 mm half-length
const strip45 = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 300, 10);
strip45.rotate(45);
const pts45 = fillArea([strip45], 45, 0.1);
assert.ok(pts45.length > 0, 'fillArea must produce points at 45 deg');
const diagProjected = pts45.map(pt => (pt.x + pt.y) / Math.SQRT2);
const minDiag = Math.min(...diagProjected);
const maxDiag = Math.max(...diagProjected);
assert.ok(minDiag <= -149.5, `expected min diagonal projection near -150, got ${minDiag}`);
assert.ok(maxDiag >= 149.5, `expected max diagonal projection near 150, got ${maxDiag}`);

// --- geo-09: >1000 zero-span and single-point polygons return valid arrays preserving bounds without throwing ---
// Pairwise union() with minarea=0 leaves non-merging degenerate polygons in the returned array.
const sameX = Array.from({ length: 1001 }, () => newPolygon().add(5, 0, 0).add(5, 1, 0).add(5, 2, 0));
const sameXResult = unionFaces(sameX);
assert.ok(Array.isArray(sameXResult), 'zero-X-span unionFaces must return an array');
assert.equal(sameXResult.length, 1001, 'degenerate zero-X-span polygons should remain 1001 entries');
for (const poly of sameXResult) {
    assert.equal(poly.bounds.minx, 5, 'zero-X-span minx must remain 5');
    assert.equal(poly.bounds.maxx, 5, 'zero-X-span maxx must remain 5');
    assert.equal(poly.bounds.miny, 0, 'zero-X-span miny must remain 0');
    assert.equal(poly.bounds.maxy, 2, 'zero-X-span maxy must remain 2');
}

const sameY = Array.from({ length: 1001 }, () => newPolygon().add(0, 5, 0).add(1, 5, 0).add(2, 5, 0));
const sameYResult = unionFaces(sameY);
assert.ok(Array.isArray(sameYResult), 'zero-Y-span unionFaces must return an array');
assert.equal(sameYResult.length, 1001, 'degenerate zero-Y-span polygons should remain 1001 entries');
for (const poly of sameYResult) {
    assert.equal(poly.bounds.minx, 0, 'zero-Y-span minx must remain 0');
    assert.equal(poly.bounds.maxx, 2, 'zero-Y-span maxx must remain 2');
    assert.equal(poly.bounds.miny, 5, 'zero-Y-span miny must remain 5');
    assert.equal(poly.bounds.maxy, 5, 'zero-Y-span maxy must remain 5');
}

const samePt = Array.from({ length: 1001 }, () => newPolygon().add(3, 3, 0).add(3, 3, 0).add(3, 3, 0));
const samePtResult = unionFaces(samePt);
assert.ok(Array.isArray(samePtResult), 'single-point unionFaces must return an array');
assert.equal(samePtResult.length, 1001, 'degenerate single-point polygons should remain 1001 entries');
for (const poly of samePtResult) {
    assert.equal(poly.bounds.minx, 3, 'single-point minx must remain 3');
    assert.equal(poly.bounds.maxx, 3, 'single-point maxx must remain 3');
    assert.equal(poly.bounds.miny, 3, 'single-point miny must remain 3');
    assert.equal(poly.bounds.maxy, 3, 'single-point maxy must remain 3');
}

// Non-zero span collapsing all 1001 centroids into grid cell [1][1] exercises the single-cell recursion guard
const allInOneCell = Array.from({ length: 1001 }, () =>
    newPolygon().add(0, 0, 0).add(1, 0, 0).add(1, 1, 0).add(0, 1, 0)
);
const singleCellResult = unionFaces(allInOneCell);
assert.ok(Array.isArray(singleCellResult), 'single-cell unionFaces must return an array');
assert.equal(singleCellResult.length, 1, '1001 identical unit squares must union to 1 polygon');
const singleBounds = singleCellResult[0].bounds;
assert.ok(Math.abs(singleBounds.minx - 0) < 1e-4, `expected minx 0, got ${singleBounds.minx}`);
assert.ok(Math.abs(singleBounds.maxx - 1) < 1e-4, `expected maxx 1, got ${singleBounds.maxx}`);
assert.ok(Math.abs(singleBounds.miny - 0) < 1e-4, `expected miny 0, got ${singleBounds.miny}`);
assert.ok(Math.abs(singleBounds.maxy - 1) < 1e-4, `expected maxy 1, got ${singleBounds.maxy}`);

// 1001 disjoint squares spread across cells keep cellResults.length === polys.length, exercising the non-shrinking guard
const disjointSquares = Array.from({ length: 1001 }, (_, i) => {
    const origin = i * 2;
    return newPolygon()
        .add(origin, origin, 0)
        .add(origin + 0.5, origin, 0)
        .add(origin + 0.5, origin + 0.5, 0)
        .add(origin, origin + 0.5, 0);
});
const disjointResult = unionFaces(disjointSquares);
assert.ok(Array.isArray(disjointResult), 'disjoint unionFaces must return an array');
assert.equal(disjointResult.length, 1001, '1001 disjoint squares must remain 1001 polygons');
const disjointMinX = Math.min(...disjointResult.map(poly => poly.bounds.minx));
const disjointMaxX = Math.max(...disjointResult.map(poly => poly.bounds.maxx));
const disjointMinY = Math.min(...disjointResult.map(poly => poly.bounds.miny));
const disjointMaxY = Math.max(...disjointResult.map(poly => poly.bounds.maxy));
assert.ok(Math.abs(disjointMinX - 0) < 1e-4, `expected minx 0, got ${disjointMinX}`);
assert.ok(Math.abs(disjointMaxX - 2000.5) < 1e-4, `expected maxx 2000.5, got ${disjointMaxX}`);
assert.ok(Math.abs(disjointMinY - 0) < 1e-4, `expected miny 0, got ${disjointMinY}`);
assert.ok(Math.abs(disjointMaxY - 2000.5) < 1e-4, `expected maxy 2000.5, got ${disjointMaxY}`);

console.log('geo-polygons-fill-union: all assertions passed');

// Run with: node --experimental-vm-modules test/geo-path-emit-bools-dist.mjs
// Verify poly2polyEmit deferred open reversal & opt.term (geo-17),
// Polygon boolean subject Z, hole-aware intersect, open tip2tipJoin bridge (geo-18),
// and Point.withinDist2 / zero-length distToLineSq & distToPolySegments (geo-26).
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

const polysMod = await loadReal(new URL('../src/geo/polygons.js', import.meta.url), {
    '../ext/earcut.js': { default: () => [] },
});
const polyMod = moduleCache.get(new URL('../src/geo/polygon.js', import.meta.url).href);
const pathsMod = moduleCache.get(new URL('../src/geo/paths.js', import.meta.url).href);
const pointMod = moduleCache.get(new URL('../src/geo/point.js', import.meta.url).href);
const { newPolygon } = polyMod.namespace;
const { poly2polyEmit, tip2tipJoin } = pathsMod.namespace;
const { newPoint } = pointMod.namespace;

// --- geo-17: poly2polyEmit emits winner on opt.term and leaves losing candidate unreversed ---
const openFar = newPolygon().setOpen().add(0, 0, 0).add(1, 0, 0);
const openNear = newPolygon().setOpen().add(10, 0, 0).add(10, 1, 0);
const emitted = [];
poly2polyEmit([openFar, openNear], newPoint(10, 0, 0), p => {
    emitted.push(p);
}, { term: true });
assert.equal(emitted.length, 1, 'opt.term must emit the winning polygon before breaking');
assert.equal(emitted[0], openNear, 'nearest polygon must win');
assert.deepEqual(
    openFar.points.map(p => [p.x, p.y]),
    [[0, 0], [1, 0]],
    'unchosen open candidate must not be reversed'
);

// Winner whose last point is closer IS reversed when swapdir !== false
const openWin = newPolygon().setOpen().add(0, 0, 0).add(5, 0, 0);
const openLose = newPolygon().setOpen().add(100, 0, 0).add(101, 0, 0);
let winner;
poly2polyEmit([openWin, openLose], newPoint(5, 0, 0), p => {
    winner = p;
}, { term: true });
assert.equal(winner, openWin);
assert.deepEqual(openWin.points.map(p => [p.x, p.y]), [[5, 0], [0, 0]]);

// --- geo-18: boolean ops preserve subject Z, intersect honors holes, tip2tipJoin marks bridge open ---
const subj = newPolygon().centerRectangle({ x: 0, y: 0, z: 5 }, 10, 10);
const mask = newPolygon().centerRectangle({ x: 2, y: 0, z: 99 }, 10, 10);
assert.equal(subj.diff(mask)[0].getZ(), 5, 'diff must preserve subject Z');
assert.equal(subj.xor(mask)[0].getZ(), 5, 'xor must preserve subject Z');
assert.equal(subj.intersect(mask)[0].getZ(), 5, 'intersect must preserve subject Z');
assert.equal(subj.union(mask).getZ(), 5, 'union must preserve subject Z');
assert.equal(subj.mask(mask)[0].getZ(), 5, 'mask control preserves subject Z');

const bigWithHole = newPolygon()
    .centerRectangle({ x: 0, y: 0, z: 0 }, 40, 40)
    .addInner(newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 20, 20));
const insideHole = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 5, 5);
assert.deepEqual(insideHole.intersect(bigWithHole), [], 'polygon inside hole must have empty intersection');

const joined = tip2tipJoin([
    newPolygon().setOpen().add(0, 0, 0).add(10, 0, 0),
    newPolygon().setOpen().add(10, 1, 0).add(0, 1, 0),
], newPoint(0, 0, 0), 5);
assert.equal(joined.length, 3);
assert.equal(joined[1].open, true, 'tip2tipJoin bridge must be marked open');
assert.equal(joined[1].length, 2);

// --- geo-26: withinDist2 midpoint accuracy and zero-length segment distToLineSq / distToPolySegments ---
assert.equal(
    newPoint(0.5, 0.89, 0).withinDist2(newPoint(0, 0, 0), newPoint(1, 0, 0), 0.81),
    true,
    'midpoint within true squared distance 0.7921 < 0.81 must return true'
);
assert.equal(
    newPoint(0, 0, 0).distToLineSq(newPoint(0, 0, 0), newPoint(0, 0, 0)),
    0,
    'zero-length segment distToLineSq must return 0, not NaN'
);
assert.equal(
    newPoint(0, 0, 0).withinDist2(newPoint(0, 0, 0), newPoint(0, 0, 0), 1),
    true,
    'point on zero-length segment must be within dist2=1'
);
const zeroSegPoly = newPolygon().add(0, 0, 0).add(0, 0, 0).add(5, 0, 0);
assert.equal(newPoint(0, 0, 0).distToPolySegments(zeroSegPoly), 0, 'distToPolySegments must not return NaN on zero segment');

console.log('geo-path-emit-bools-dist: all assertions passed');

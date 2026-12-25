// Run with: node --experimental-vm-modules test/geo-duplicate-lines.mjs
// Verify Line.isCollinear normalization and removeDuplicateLines dedup/self-loop fixes (geo-24).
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
const lineMod = moduleCache.get(new URL('../src/geo/line.js', import.meta.url).href);
const { newPoint } = pointMod.namespace;
const { newOrderedLine } = lineMod.namespace;
const { removeDuplicateLines } = slicerMod.namespace;

function mkLine(a, b, edge = false) {
    const line = newOrderedLine(newPoint(...a), newPoint(...b));
    line.edge = edge;
    return line;
}

// Tiny 0.008 mm 90-degree corner must NOT collapse into a diagonal
const p0 = newPoint(0, 0, 0);
const p1 = newPoint(0.008, 0, 0);
const p2 = newPoint(0.008, 0.008, 0);
const lA = newOrderedLine(p0, p1);
const lB = newOrderedLine(p1, p2);
assert.equal(lA.isCollinear(lB), false, 'tiny 90-degree corner must not register as collinear');
const cornerOut = removeDuplicateLines([lA, lB]);
assert.equal(cornerOut.length, 2, 'tiny 90-degree corner must keep both segments');

// Zero-length segment is not collinear
assert.equal(mkLine([0, 0, 0], [0, 0, 0]).isCollinear(mkLine([0, 0, 0], [1, 0, 0])), false);

// Duplicate edge=true lines collapse to 1 copy with no self-loop
const dupEdgeOut = removeDuplicateLines([
    mkLine([0, 0, 0], [10, 0, 0], true),
    mkLine([0, 0, 0], [10, 0, 0], true),
]);
assert.equal(dupEdgeOut.length, 1, 'duplicate edge=true lines must yield 1 segment');
assert.equal(dupEdgeOut[0].edge, true);
assert.notEqual(dupEdgeOut[0].p1.key, dupEdgeOut[0].p2.key, 'must not emit self-loop');

// Order-independent preservation of edge line against non-edge duplicate
for (const pair of [
    [mkLine([0, 0, 0], [5, 0, 0], false), mkLine([0, 0, 0], [5, 0, 0], true)],
    [mkLine([0, 0, 0], [5, 0, 0], true), mkLine([0, 0, 0], [5, 0, 0], false)],
]) {
    const out = removeDuplicateLines(pair);
    assert.equal(out.length, 1, 'edge + nonedge duplicate must keep 1 edge segment regardless of order');
    assert.equal(out[0].edge, true);
}

// Duplicate non-edge lines still cancel out
assert.equal(
    removeDuplicateLines([
        mkLine([0, 0, 0], [5, 0, 0], false),
        mkLine([0, 0, 0], [5, 0, 0], false),
    ]).length,
    0,
    'duplicate non-edge lines must cancel out'
);

// 3-line collinear overlap with edge line keeps single edge segment without self-loop
{
    const a = newPoint(0, 0, 0);
    const b = newPoint(1, 0, 0);
    const c = newPoint(2, 0, 0);
    const edge = newOrderedLine(a, c); edge.edge = true;
    const s1 = newOrderedLine(a, b); s1.edge = false;
    const s2 = newOrderedLine(b, c); s2.edge = false;
    const out = removeDuplicateLines([edge, s1, s2]);
    assert.equal(out.length, 1);
    assert.equal(out[0].edge, true);
    assert.notEqual(out[0].p1.key, out[0].p2.key);
}

console.log('geo-duplicate-lines: all assertions passed');

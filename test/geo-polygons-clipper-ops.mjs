// Run with: node --experimental-vm-modules test/geo-polygons-clipper-ops.mjs
// Verify cleanClipperTree hole/island recursion (geo-07), inset 0.1% area-delta threshold (geo-08),
// offset collapsed flat+open & dist non-mutation/WASM retry (geo-10), and xor nesting/empty/z (geo-11).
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
const baseMod = moduleCache.get(new URL('../src/geo/base.js', import.meta.url).href);
const { newPolygon } = polyMod.namespace;
const POLY = polysMod.namespace;
const { base } = baseMod.namespace;

function makeWobbleRect(cx, cy, w, h, z) {
    const x0 = cx - w / 2, x1 = cx + w / 2, y0 = cy - h / 2, y1 = cy + h / 2;
    const p = newPolygon().setZ(z);
    p.add(x0, y0, z);
    // Add 0.001 mm wobble vertices (below config.clipperClean = 0.0025 mm) along bottom edge
    for (let i = 1; i < 10; i++) {
        p.add(x0 + (w * i) / 10, y0 + (i % 2 === 0 ? 0.001 : -0.001), z);
    }
    p.add(x1, y0, z);
    p.add(x1, y1, z);
    p.add(x0, y1, z);
    return p;
}

// --- geo-07: cleanClipperTree cleans outer, hole (depth 2), and nested island (depth 3) ---
const outer = makeWobbleRect(0, 0, 40, 40, 0);
const hole = makeWobbleRect(0, 0, 20, 20, 0);
const island = makeWobbleRect(0, 0, 8, 8, 0);
outer.addInner(hole);
const disjoint = newPolygon().centerRectangle({ x: 100, y: 0, z: 0 }, 10, 10);
const resSub = [];
POLY.subtract([outer, island], [disjoint], resSub, null, 0);
const cleanedOuter = resSub.find(p => p.inner && p.inner.length > 0);
const cleanedIsland = resSub.find(p => !p.inner || p.inner.length === 0);
assert.ok(cleanedOuter, 'expected outer polygon with inner hole');
assert.equal(cleanedOuter.length, 4, `outer wobble must clean to 4, got ${cleanedOuter.length}`);
assert.equal(cleanedOuter.inner[0].length, 4, `hole wobble must clean to 4, got ${cleanedOuter.inner[0].length}`);
assert.ok(cleanedIsland, 'expected nested island polygon');
assert.equal(cleanedIsland.length, 4, `nested island wobble must clean to 4, got ${cleanedIsland.length}`);

// --- geo-08: inset uses relative 0.1% threshold without division by zero ---
// Collapsed inset (cref === 0) produces gap cleanly without NaN/Infinity issues
const thin = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 0.5, 5);
const thinLayers = POLY.inset([thin], 0.4, 1, 0, false);
assert.equal(thinLayers.length, 1);
assert.equal(thinLayers[0].off.length, 0);
assert.equal(thinLayers[0].gap.length, 1, 'fully collapsed inset (cref === 0) must keep full polygon as gap');

// Small polygon with a 1.0 x 0.6 mm tab (area 0.6 mm^2: > 0.1% of 100.6, < 0.999 mm^2).
// Insetting by 0.4 mm collapses the tab (0.6 < 2 * 0.4), leaving a real gap that the old
// ~0.999 mm^2 threshold falsely dropped.
const smallTabPoly = newPolygon()
    .add(0, 0, 0).add(10, 0, 0).add(10, 10, 0).add(0, 10, 0)
    .add(0, 4.6, 0).add(-1.0, 4.6, 0).add(-1.0, 4.0, 0).add(0, 4.0, 0);
const smallLayers = POLY.inset([smallTabPoly], 0.4, 1, 0, false);
assert.equal(smallLayers.length, 1);
assert.equal(smallLayers[0].off.length, 1, '10x10 body must survive 0.4 mm inset');
assert.ok(smallLayers[0].gap.length >= 1, 'real 0.6 mm^2 tab gap (>0.1% of 100.6, <0.999 mm^2) must be kept');
const smallGapArea = smallLayers[0].gap.reduce((sum, poly) => sum + poly.areaDeep(), 0);
assert.ok(smallGapArea > 0.4 && smallGapArea < 0.9, `expected tab gap area near 0.6 mm^2, got ${smallGapArea}`);

// Large polygon with a 2.5 x 0.6 mm tab (area 1.5 mm^2: > 0.999 mm^2, < 0.1% of 10001.5).
// Relative 0.1% threshold (~10 mm^2) must skip subtraction instead of emitting a gap.
const largeTabPoly = newPolygon()
    .add(0, 0, 0).add(100, 0, 0).add(100, 100, 0).add(0, 100, 0)
    .add(0, 50.6, 0).add(-2.5, 50.6, 0).add(-2.5, 50.0, 0).add(0, 50.0, 0);
const largeLayers = POLY.inset([largeTabPoly], 0.4, 1, 0, false);
assert.equal(largeLayers.length, 1);
assert.equal(largeLayers[0].gap.length, 0, '1.5 mm^2 delta (<0.1% of 10001.5) must be skipped by relative threshold');

// --- geo-10: offset handles collapsed flat+open and preserves caller dist array + WASM retry ---
const openSeg = newPolygon().setOpen().add(0, 0, 0).add(10, 0, 0);
const collapsed = POLY.offset([newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 1, 1), openSeg], -5, { flat: true, open: true, z: 0 });
assert.equal(collapsed.length, 1, 'collapsed flat+open offset must still return open path');
assert.equal(collapsed[0].open, true);
assert.equal(collapsed[0].getZ(), 0);

const distArg = [1, 2];
const multiOut = POLY.offset([newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 20, 20)], distArg, { count: 2, outs: [], flat: true });
assert.deepEqual(distArg, [1, 2], 'offset must not mutate caller dist array');
assert.equal(multiOut.length, 2, 'count: 2 must emit both offset rings');
const w1 = multiOut[0].bounds.maxx - multiOut[0].bounds.minx;
const w2 = multiOut[1].bounds.maxx - multiOut[1].bounds.minx;
assert.ok(Math.abs(w1 - 22) < 0.05 && Math.abs(w2 - 26) < 0.05, `expected successive offsets +1 then +2 (22, 26), got ${w1}, ${w2}`);

// Forced WASM error must retry in JS using the unshifted first offset (1) and preserve open paths
const origWasm = base.wasm;
const distWasm = [1, 2];
try {
    base.wasm = { js: { offset() { throw new Error('boom'); } } };
    const retryOpts = { count: 2, outs: [], flat: true, wasm: true };
    const retryOut = POLY.offset([newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 20, 20)], distWasm, retryOpts);
    assert.deepEqual(distWasm, [1, 2], 'WASM retry must not mutate caller dist array');
    assert.equal(retryOpts.wasm, true, 'WASM retry must not mutate caller opts.wasm');
    const rw1 = retryOut[0].bounds.maxx - retryOut[0].bounds.minx;
    const rw2 = retryOut[1].bounds.maxx - retryOut[1].bounds.minx;
    assert.ok(Math.abs(rw1 - 22) < 0.05 && Math.abs(rw2 - 26) < 0.05, `WASM retry dropped first offset: got ${rw1}, ${rw2}`);

    // WASM fallback with opts.open must retain open paths exactly once
    const openFallbackSeg = newPolygon().setOpen().add(0, 0, 0).add(10, 0, 0);
    const closedFallbackPoly = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 20, 20);
    const fallbackOut = POLY.offset([closedFallbackPoly, openFallbackSeg], 1, { flat: true, open: true, wasm: true, z: 0 });
    assert.equal(fallbackOut.filter(p => p.open).length, 1, 'WASM fallback must retain open path exactly once');
    assert.equal(fallbackOut.filter(p => !p.open).length, 1, 'WASM fallback must return offset closed polygon');

    // WASM success with opts.open must return open path exactly once (not duplicated into polys and rez)
    base.wasm = {
        js: {
            offset(closedPolys, offs, zed) {
                return closedPolys.map(p => p.clone(true).setZ(zed));
            },
        },
    };
    const openSuccessSeg = newPolygon().setOpen().add(0, 0, 0).add(10, 0, 0);
    const closedSuccessPoly = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 20, 20);
    const wasmOpenOpts = { count: 2, outs: [], flat: true, open: true, wasm: true, z: 0 };
    const successOut = POLY.offset([closedSuccessPoly, openSuccessSeg], [1, 2], wasmOpenOpts);
    assert.equal(successOut.filter(p => p.open).length, 1, 'WASM success must not duplicate open paths');
    assert.equal(successOut.filter(p => !p.open).length, 2, 'WASM success must keep both closed offset iterations');
} finally {
    base.wasm = origWasm;
}

// --- geo-11: xor handles empty input, nested hole creation, and explicit z = 0 ---
assert.deepEqual(POLY.xor([]), [], 'empty xor must return []');
const xOuter = newPolygon().centerRectangle({ x: 0, y: 0, z: 5 }, 20, 20);
const xInner = newPolygon().centerRectangle({ x: 0, y: 0, z: 9 }, 10, 10);
const nestedXor = POLY.xor([xOuter, xInner], 0);
assert.equal(nestedXor.length, 1, 'nested xor must return 1 ring polygon');
assert.equal(nestedXor[0].inner?.length, 1, 'nested xor must create 1 inner hole');
assert.equal(nestedXor[0].getZ(), 0, 'explicit z=0 must be preserved on outer');
assert.equal(nestedXor[0].inner[0].getZ(), 0, 'explicit z=0 must be preserved on hole');

const cA = newPolygon().centerRectangle({ x: 0, y: 0, z: 5 }, 10, 10);
const cB = newPolygon().centerRectangle({ x: 5, y: 0, z: 5 }, 10, 10);
const crossXor = POLY.xor([cA, cB], 0);
assert.ok(crossXor.length > 0 && crossXor.every(p => p.getZ() === 0), 'crossing xor must honor explicit z=0');

console.log('geo-polygons-clipper-ops: all assertions passed');

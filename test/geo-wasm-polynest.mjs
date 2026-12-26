// Run with: node --experimental-vm-modules test/geo-wasm-polynest.mjs
// Verify wasm polyNest handles concentric outer/hole/island stacks and concave L-shape notches (geo-19).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = globalThis;
await import('../src/add/class.js');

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
async function loadReal(url, overrides = {}) {
    const mod = await loadModule(url);
    await mod.link(async (specifier, referencingModule) => {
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
        return loadModule(new URL(specifier, referencingModule.identifier));
    });
    await mod.evaluate();
    return mod;
}

const overrides = {
    '../ext/earcut.js': { default: () => [] },
    '../ext/clip2.esm.js': { ClipperLib: { Clipper: {}, ClipType: {}, JoinType: {}, EndType: {}, PolyFillType: {}, PolyType: {} } },
};
const wasmMod = await loadReal(new URL('../src/geo/wasm.js', import.meta.url), overrides);
const baseMod = moduleCache.get(new URL('../src/geo/base.js', import.meta.url).href);
const polyMod = moduleCache.get(new URL('../src/geo/polygon.js', import.meta.url).href);
const factor = baseMod.namespace.config.clipper;
const { newPolygon } = polyMod.namespace;

// Mirror real src/geo/wasm.js heap type: DataView over WebAssembly memory buffer
const RESULT_OFFSET = 1024;
let heapView = new DataView(new ArrayBuffer(8192));
let lastWrittenCount = 0;

function writeEncodedPolys(view, offset, polyCoordsGroups) {
    const writer = new globalThis.DataWriter(view, offset);
    for (const group of polyCoordsGroups) {
        for (const coords of group) {
            writer.writeU16(coords.length, true);
            for (const [x, y] of coords) {
                writer.writeI32(Math.round(x * factor), true);
                writer.writeI32(Math.round(y * factor), true);
            }
        }
        writer.writeU16(0, true);
    }
}

function makeInputPoly(coords) {
    const poly = newPolygon();
    for (const [x, y] of coords) {
        poly.add(x, y, 0);
    }
    return poly;
}

function assertConcentric(result, label) {
    assert.equal(result.length, 2, `${label}: concentric A/B/C must yield 2 top-level solids (A and island C)`);
    const outerA = result.find(p => Math.abs(p.bounds.width() - 100) < 0.01);
    const islandC = result.find(p => Math.abs(p.bounds.width() - 40) < 0.01);
    assert.ok(outerA && islandC, `${label}: outer A and island C must both be top-level`);
    assert.equal(outerA.inner?.length, 1, `${label}: outer A must contain hole B`);
    assert.ok(Math.abs(outerA.inner[0].bounds.width() - 80) < 0.01, `${label}: hole B width must be 80`);
    assert.equal(outerA.inner[0].inner, null, `${label}: hole B must not own island C`);
    assert.equal(islandC.parent, null, `${label}: top-level island C must have parent === null`);
}

function assertConcave(result, label) {
    assert.equal(result.length, 2, `${label}: disjoint square in L-shape notch must stay top-level`);
    const lShape = result.find(p => Math.abs(p.bounds.width() - 100) < 0.01);
    const square = result.find(p => Math.abs(p.bounds.width() - 40) < 0.01);
    assert.ok(lShape && square, `${label}: L-shape and square must both be top-level`);
    assert.equal(lShape.inner, null, `${label}: L-shape must have 0 inner holes`);
    assert.equal(square.parent, null, `${label}: square must have parent === null`);
}

const concentricCoords = [
    [[0, 0], [100, 0], [100, 100], [0, 100]],
    [[10, 10], [90, 10], [90, 90], [10, 90]],
    [[30, 30], [70, 30], [70, 70], [30, 70]],
];
const concaveCoords = [
    [[0, 0], [100, 0], [100, 20], [20, 20], [20, 100], [0, 100]],
    [[40, 40], [80, 40], [80, 80], [40, 80]],
];

const inputOuter = makeInputPoly(concentricCoords[0]);
inputOuter.addInner(makeInputPoly(concentricCoords[1]));
const inputIsland = makeInputPoly(concentricCoords[2]);
const inputPolys = [inputOuter, inputIsland];

let mockGroups = [];
baseMod.namespace.base.wasm = {
    shared: 0,
    get heap() { return heapView; },
    fn: {
        union: (buffer, pcount) => {
            assert.equal(buffer, 0);
            lastWrittenCount = pcount;
            writeEncodedPolys(heapView, RESULT_OFFSET, mockGroups);
            return RESULT_OFFSET;
        },
        offset: (buffer, pcount) => {
            assert.equal(buffer, 0);
            lastWrittenCount = pcount;
            writeEncodedPolys(heapView, RESULT_OFFSET, mockGroups);
            return RESULT_OFFSET;
        },
        diff: (buffer, pcountA, pcountB) => {
            assert.equal(buffer, 0);
            lastWrittenCount = pcountA + pcountB;
            writeEncodedPolys(heapView, RESULT_OFFSET, mockGroups);
            return RESULT_OFFSET;
        },
    },
};

// Verify DataWriter serialized input outer + hole + island (3 rings) across all three entry points
mockGroups = [concentricCoords];
heapView = new DataView(new ArrayBuffer(8192));
const unionConcentric = wasmMod.namespace.polyUnion(inputPolys, 0);
assert.equal(lastWrittenCount, 3, 'polyUnion must serialize outer, hole, and island via DataWriter');
assertConcentric(unionConcentric, 'polyUnion');

// Confirm serialized input header at offset 0 matches the first ring written by DataWriter
const inputReader = new globalThis.DataReader(heapView, 0);
assert.equal(inputReader.readU16(true), 4, 'DataWriter must write 4-vertex outer ring');

mockGroups = [concaveCoords];
heapView = new DataView(new ArrayBuffer(8192));
const unionConcave = wasmMod.namespace.polyUnion([makeInputPoly(concaveCoords[0]), makeInputPoly(concaveCoords[1])], 0);
assert.equal(lastWrittenCount, 2, 'polyUnion must serialize concave L-shape and disjoint square');
assertConcave(unionConcave, 'polyUnion');

mockGroups = [concentricCoords];
heapView = new DataView(new ArrayBuffer(8192));
const offsetConcentric = wasmMod.namespace.polyOffset(inputPolys, 1, 0, true, false);
assert.equal(lastWrittenCount, 3, 'polyOffset must serialize outer, hole, and island via DataWriter');
assertConcentric(offsetConcentric, 'polyOffset');

mockGroups = [concentricCoords, concaveCoords];
heapView = new DataView(new ArrayBuffer(8192));
const abOut = [];
const baOut = [];
wasmMod.namespace.polyDiff(inputPolys, [makeInputPoly(concaveCoords[0])], 0, abOut, baOut);
assert.equal(lastWrittenCount, 4, 'polyDiff must serialize both A and B polygon sets via DataWriter');
assertConcentric(abOut, 'polyDiff.AB');
assertConcave(baOut, 'polyDiff.BA');

console.log('geo-wasm-polynest: all assertions passed');

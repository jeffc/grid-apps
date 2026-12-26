// Run with: node --experimental-vm-modules test/cam-contour-lathe-filter.mjs
// Verifies OpContour and OpLathe do not execute eval() on op.filter, box filters
// split polylines across excluded gaps, and missing/empty settings.origin defaults to 0 (cam-40).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class Poly {
    constructor(pts = []) { this.points = pts; this.open = false; }
    setOpen(v = true) { this.open = v; return this; }
}

async function loadModule(relPath, mocks) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

let mockSlices = [];
const { OpContour } = await loadModule('../src/kiri/mode/cam/work/op-contour.js', {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    '../core/tool.js': { Tool: class { fluteDiameter() { return 3; } getStepSize() { return 1.5; } } },
    './topo3.js': { generate: async ({ ondone }) => { ondone(mockSlices); return {}; } },
    './contour-holes.js': { cleanupContourSlices: s => s },
    '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../../../../geo/polygon.js': { newPolygon: (pts) => new Poly(pts) },
    '../../../core/slice.js': { newSlice: (z) => ({ z }) },
    '../../../../geo/paths.js': { tip2tipEmit: () => {} },
});

const { OpLathe } = await loadModule('../src/kiri/mode/cam/work/op-lathe.js', {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    './topo4.js': { generate: async ({ ondone }) => { ondone(mockSlices); return {}; } },
    '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
});

function makeSlice(z, camLines = []) {
    return {
        z,
        camLines,
        output() { return { setLayer() { return this; }, addPolys() { return this; } }; },
    };
}

// 1. Malicious eval payload must not execute in OpContour or OpLathe
delete globalThis.pwn;
{
    mockSlices = [makeSlice(0, [new Poly([{ x: 0, y: 0, z: 5 }, { x: 10, y: 0, z: 5 }])])];
    const contour = new OpContour(
        { color: 0, addSlices() {}, settings: { origin: { x: 0, y: 0, z: 0 } }, updateToolDiams() {} },
        { axis: 'x', tool: 1, step: 0.5, filter: ['(() => { globalThis.pwn = 1; return {}; })()'] },
    );
    await contour.slice(() => {});
    assert.equal(globalThis.pwn, undefined, 'OpContour must not execute arbitrary JS in op.filter');
}
{
    mockSlices = [makeSlice(0), makeSlice(1)];
    const lathe = new OpLathe(
        { color: 0, addSlices() {} },
        { filter: ['(() => { globalThis.pwn = 1; return {}; })()'] },
    );
    await lathe.slice(() => {});
    assert.equal(globalThis.pwn, undefined, 'OpLathe must not execute arbitrary JS in op.filter');
}

// 2. Box filter splits U-shaped profile into 2 separate polylines without bridging excluded gap
{
    mockSlices = [makeSlice(0, [new Poly([
        { x: 0, y: 0, z: 10 },
        { x: 2, y: 0, z: 10 },
        { x: 10, y: 0, z: 0 },
        { x: 18, y: 0, z: 10 },
        { x: 20, y: 0, z: 10 },
    ])])];
    let outSlices;
    const contour = new OpContour(
        { color: 0, addSlices(s) { outSlices = s; }, settings: { origin: { x: 0, y: 0, z: 0 } }, updateToolDiams() {} },
        { axis: 'x', tool: 1, step: 0.5, filter: ['{ box: { z: [5, 10] } }'] },
    );
    await contour.slice(() => {});
    assert.equal(outSlices.length, 1);
    assert.equal(outSlices[0].camLines.length, 2, 'gap must split polyline into two segments');
    assert.deepEqual(outSlices[0].camLines[0].points.map(p => p.x), [0, 2]);
    assert.deepEqual(outSlices[0].camLines[1].points.map(p => p.x), [18, 20]);
}

// 3. Missing or empty settings.origin defaults cleanly to { x: 0, y: 0, z: 0 } (no TypeError / NaN)
for (const origin of [undefined, {}]) {
    mockSlices = [makeSlice(0, [new Poly([{ x: 0, y: 0, z: 6 }, { x: 5, y: 0, z: 6 }])])];
    let outSlices;
    const contour = new OpContour(
        { color: 0, addSlices(s) { outSlices = s; }, settings: { origin }, updateToolDiams() {} },
        { axis: 'x', tool: 1, step: 0.5, filter: ['{"box":{"z":[5,10]}}'] },
    );
    await contour.slice(() => {});
    assert.equal(outSlices.length, 1, `origin=${JSON.stringify(origin)} should accept in-box slice`);
}

// 4. OpLathe declarative index list filter works without eval()
{
    mockSlices = [makeSlice(0), makeSlice(1), makeSlice(2)];
    const lathe = new OpLathe(
        { color: 0, addSlices() {} },
        { filter: ['{ slices: [0, 2] }'] },
    );
    await lathe.slice(() => {});
    assert.deepEqual(lathe.slices.map(s => s.z), [0, 2]);
}

console.log('cam-contour-lathe-filter: PASS');

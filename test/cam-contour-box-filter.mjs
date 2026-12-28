// Run with: node --experimental-vm-modules test/cam-contour-box-filter.mjs
// Verify OpContour preserves JS filter callbacks via eval(), splits box-filtered
// polylines across excluded gaps (X and Y axes), defaults missing/partial origin
// axes to 0, and normalizes partial/omitted box bounds safely.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { evaluateFilter } from '../src/kiri/mode/cam/core/vars.js';

class Poly {
    constructor(points = []) {
        this.points = points;
        this.open = false;
    }
    setOpen(flag) {
        this.open = Boolean(flag);
        return this;
    }
}

function makeSlice(z, camLines = [new Poly([{ x: 0, y: 0, z: 10 }, { x: 5, y: 0, z: 10 }])]) {
    return {
        z,
        camLines,
        output() {
            return {
                setLayer() { return this; },
                addPolys() { return this; },
            };
        },
    };
}

let mockSlices = [];

function synthetic(exportsMap) {
    const names = Object.keys(exportsMap);
    return new vm.SyntheticModule(names, function () {
        for (const name of names) {
            this.setExport(name, exportsMap[name]);
        }
    });
}

const contourSrc = await readFile(new URL('../src/kiri/mode/cam/work/op-contour.js', import.meta.url), 'utf8');
const contourMod = new vm.SourceTextModule(contourSrc);
await contourMod.link(spec => {
    if (spec === '../core/op.js') return synthetic({ CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } });
    if (spec === '../core/tool.js') return synthetic({ Tool: class { fluteDiameter() { return 6; } getStepSize() { return 1; } } });
    if (spec === './topo3.js') return synthetic({ generate: async ({ ondone }) => { ondone(mockSlices); return { tolerance: 0.1 }; } });
    if (spec === '../../../../geo/point.js') return synthetic({ newPoint: (x, y, z) => ({ x, y, z }) });
    if (spec === '../../../../geo/polygon.js') return synthetic({ newPolygon: (pts = []) => new Poly(pts) });
    if (spec === '../../../core/slice.js') return synthetic({ newSlice: z => makeSlice(z) });
    if (spec === '../../../../geo/paths.js') return synthetic({ tip2tipEmit() {} });
    if (spec === './contour-holes.js') return synthetic({ cleanupContourSlices: slices => slices });
    // Link the real evaluateFilter so JS slices() callbacks and box filters run through merged vars.js logic.
    if (spec === '../core/vars.js') return synthetic({ evaluateFilter });
    throw new Error(`Unexpected import: ${spec}`);
});
await contourMod.evaluate();
const { OpContour } = contourMod.namespace;

// 1. JS function callback via eval() keeps matching slices (indices 0 and 2)
{
    mockSlices = [makeSlice(0), makeSlice(1), makeSlice(2)];
    let outSlices;
    const contour = new OpContour(
        { color: 0, addSlices(s) { outSlices = s; }, settings: { origin: { x: 0, y: 0, z: 0 } }, updateToolDiams() {} },
        { axis: 'x', tool: 1, step: 0.5, filter: ['{ slices: (slice, index) => index % 2 === 0 }'] },
    );
    await contour.slice(() => {});
    assert.deepEqual(outSlices.map(s => s.z), [0, 2], 'eval() slices callback must keep indices 0 and 2');
}

// 2a. X-axis box filter splits U-shaped profile into 2 separate polylines without bridging excluded gap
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
    assert.equal(outSlices[0].camLines.length, 2, 'X-axis gap must split polyline into two segments');
    assert.deepEqual(outSlices[0].camLines[0].points.map(p => p.x), [0, 2]);
    assert.deepEqual(outSlices[0].camLines[1].points.map(p => p.x), [18, 20]);
    assert.equal(outSlices[0].camLines[0].open, true);
    assert.equal(outSlices[0].camLines[1].open, true);
}

// 2b. Y-axis box filter splits U-shaped profile into 2 separate polylines without bridging excluded gap
{
    mockSlices = [makeSlice(0, [new Poly([
        { x: 0, y: 0, z: 10 },
        { x: 0, y: 2, z: 10 },
        { x: 0, y: 10, z: 0 },
        { x: 0, y: 18, z: 10 },
        { x: 0, y: 20, z: 10 },
    ])])];
    let outSlices;
    const contour = new OpContour(
        { color: 0, addSlices(s) { outSlices = s; }, settings: { origin: { x: 0, y: 0, z: 0 } }, updateToolDiams() {} },
        { axis: 'y', tool: 1, step: 0.5, filter: ['{ box: { z: [5, 10] } }'] },
    );
    await contour.slice(() => {});
    assert.equal(outSlices.length, 1);
    assert.equal(outSlices[0].camLines.length, 2, 'Y-axis gap must split polyline into two segments');
    assert.deepEqual(outSlices[0].camLines[0].points.map(p => p.y), [0, 2]);
    assert.deepEqual(outSlices[0].camLines[1].points.map(p => p.y), [18, 20]);
}

// 3. Missing or empty settings.origin defaults cleanly to { x: 0, y: 0, z: 0 } (no TypeError / NaN)
for (const origin of [undefined, {}]) {
    mockSlices = [makeSlice(0, [new Poly([{ x: 0, y: 0, z: 6 }, { x: 5, y: 0, z: 6 }])])];
    let outSlices;
    const contour = new OpContour(
        { color: 0, addSlices(s) { outSlices = s; }, settings: { origin }, updateToolDiams() {} },
        { axis: 'x', tool: 1, step: 0.5, filter: ['{ box: { z: [5, 10] } }'] },
    );
    await contour.slice(() => {});
    assert.equal(outSlices.length, 1, `origin=${JSON.stringify(origin)} should accept in-box slice`);
}

// 4. Partial/omitted box bounds normalize to +/-Infinity safely
{
    mockSlices = [makeSlice(0, [new Poly([
        { x: -10, y: 0, z: 6 },
        { x: 5, y: 0, z: 6 },
        { x: 20, y: 0, z: 6 },
    ])])];
    let outSlices;
    const contour = new OpContour(
        { color: 0, addSlices(s) { outSlices = s; }, settings: { origin: { x: 0, y: 0, z: 0 } }, updateToolDiams() {} },
        { axis: 'x', tool: 1, step: 0.5, filter: ['{ box: { x: [null, 10] } }'] },
    );
    await contour.slice(() => {});
    assert.equal(outSlices.length, 1);
    assert.equal(outSlices[0].camLines.length, 1);
    assert.deepEqual(outSlices[0].camLines[0].points.map(p => p.x), [-10, 5]);
}

console.log('cam-contour-box-filter: PASS');

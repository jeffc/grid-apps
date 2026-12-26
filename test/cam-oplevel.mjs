// Run with: node --experimental-vm-modules test/cam-oplevel.mjs
// Verify OpLevel.prepare passes { shortCut: stepOver } and rapids on scanline starts (cam-42).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../src/kiri/mode/cam/work/op-level.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const mocks = {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    '../core/tool.js': { Tool: class {} },
    '../../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../../../geo/polygons.js': { polygons: {} },
    '../../../core/slice.js': { newSlice: () => ({}) },
    '../../../../geo/base.js': { util: {} },
    './spiral.js': { spiralizeLoops: loops => loops },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await mod.evaluate();
const { OpLevel } = mod.namespace;

function mkPoly(x0, x1, y) {
    const pts = [
        { x: x0, y, clone() { return { ...this }; } },
        { x: x1, y, clone() { return { ...this }; } },
    ];
    return {
        first: () => pts[0],
        last: () => pts[1],
        reverse: () => pts.reverse(),
        forEachPoint: fn => pts.forEach((p, i) => fn(p, i)),
    };
}

const op = new OpLevel({}, {});
op.stepOver = 2.5;
op.layers = [[mkPoly(0, 10, 0), mkPoly(20, 30, 0)]];
const calls = [];
op.prepare({
    printPoint: { x: 0, y: 0 },
    newLayer() {},
    tip2tipEmit(lines, pt, emit) {
        lines.forEach(line => emit(line, line.first, 1));
        return pt;
    },
    camOut(pt, emit, opts) {
        calls.push({ x: pt.x, emit, opts });
    },
}, () => {});

assert.deepEqual(calls, [
    { x: 0, emit: 0, opts: { shortCut: 2.5 } },
    { x: 10, emit: 1, opts: { shortCut: 2.5 } },
    { x: 20, emit: 0, opts: { shortCut: 2.5 } },
    { x: 30, emit: 1, opts: { shortCut: 2.5 } },
]);

console.log('cam-oplevel: all assertions passed');

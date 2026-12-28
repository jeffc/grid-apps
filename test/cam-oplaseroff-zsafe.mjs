// Run with: node --experimental-vm-modules test/cam-oplaseroff-zsafe.mjs
// Verifies OpLaserOff.prepare and OpContour.prepare read ops.zSafe instead of missing ops.zmax (cam-08).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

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

class Point {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    clone() { return new Point(this.x, this.y, this.z); }
    setZ(z) { this.z = z; return this; }
}

const CamOpStub = class { constructor(state, op) { this.state = state; this.op = op; } };

const { OpLaserOff } = await loadModule('../src/kiri/mode/cam/work/op-laser-off.js', {
    '../core/op.js': { CamOp: CamOpStub },
});

// 1. OpLaserOff.prepare emits a finite zSafe rapid retract and disables laser state
{
    const emitted = [];
    const gcodeCalls = [];
    const laseringCalls = [];
    const ops = {
        printPoint: new Point(10, 20, 2),
        zSafe: 25,
        addGCode(code) { gcodeCalls.push(code); },
        setLasering(enabled) { laseringCalls.push(enabled); },
        camOut(pt, emit) { emitted.push({ pt, emit }); },
    };
    const op = new OpLaserOff({}, { disable: ['M5'] });
    op.prepare(ops);

    assert.equal(op.op.silent, true, 'OpLaserOff must mark op silent');
    assert.deepEqual(gcodeCalls, [['M5']], 'OpLaserOff must forward op.disable to addGCode');
    assert.deepEqual(laseringCalls, [false], 'OpLaserOff must call setLasering(false)');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].emit, 0, 'OpLaserOff retract must be a rapid move (emit === 0)');
    assert.equal(Number.isFinite(emitted[0].pt.z), true, 'retract Z must be finite');
    assert.equal(emitted[0].pt.z, 25, 'OpLaserOff must retract to zSafe');
    assert.equal(emitted[0].pt.x, 10, 'OpLaserOff retract must preserve X');
    assert.equal(emitted[0].pt.y, 20, 'OpLaserOff retract must preserve Y');
}

// 2. OpContour.prepare seeds tip2tipEmit with finite ops.zSafe instead of missing ops.zmax
{
    let capturedStartPoint;
    let capturedDepthData;
    const { OpContour } = await loadModule('../src/kiri/mode/cam/work/op-contour.js', {
        '../core/op.js': { CamOp: CamOpStub },
        '../core/tool.js': { Tool: class {} },
        './topo3.js': { generate: async () => ({}) },
        './contour-holes.js': { cleanupContourSlices: s => s },
        '../core/vars.js': { evaluateFilter: () => ({ obj: null }) },
        '../../../../geo/point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
        '../../../../geo/polygon.js': { newPolygon: () => ({}) },
        '../../../core/slice.js': { newSlice: () => ({}) },
        '../../../../geo/paths.js': {
            tip2tipEmit(depthData, printPoint, onEmit) {
                capturedDepthData = depthData;
                capturedStartPoint = printPoint;
                for (const entry of depthData) {
                    onEmit(entry, entry.first);
                }
            },
        },
    });

    const p0 = new Point(0, 0, 5);
    const p1 = new Point(10, 0, 5);
    const samplePoly = {
        points: [p0, p1],
        clone() { return this; },
        annotate() { return this; },
        first() { return p0; },
        last() { return p1; },
        reverse() { this.points.reverse(); return this; },
    };
    const fakeCoastline = [{ points: [p0, p1] }];
    const contourOp = new OpContour(
        { settings: { process: { camFastFeedZ: 300 } } },
        { tool: 2, rate: 600 },
    );
    contourOp.sliceOut = [{ index: 0, camLines: [samplePoly] }];
    contourOp.toolStep = 2;
    contourOp.topo = { coastline: fakeCoastline };
    contourOp.tolerance = 0.05;

    const toolCalls = [];
    const contourCalls = [];
    const toleranceCalls = [];
    const emittedPolys = [];
    let layerCount = 0;

    contourOp.prepare({
        widget: { getBoundingBox: () => ({ min: { x: -12, y: -8, z: 0 }, max: { x: 12, y: 8, z: 10 } }) },
        zSafe: 30,
        setTool(...args) { toolCalls.push(args); },
        setContouring(...args) { contourCalls.push(args); },
        setTolerance(val) { toleranceCalls.push(val); },
        polyEmit(poly) { emittedPolys.push(poly); },
        newLayer() { layerCount += 1; },
    });

    assert.ok(capturedStartPoint, 'OpContour.prepare must pass an initial printPoint to tip2tipEmit');
    assert.equal(Number.isFinite(capturedStartPoint.z), true, 'OpContour initial printPoint Z must be finite');
    assert.equal(capturedStartPoint.z, 30, 'OpContour initial printPoint Z must equal ops.zSafe');
    assert.equal(capturedStartPoint.x, -12, 'OpContour initial printPoint X must equal bounds.min.x');
    assert.equal(capturedStartPoint.y, -8, 'OpContour initial printPoint Y must equal bounds.min.y');
    assert.equal(capturedDepthData.length, 1);
    assert.deepEqual(toolCalls, [[2, 600, 300]]);
    assert.deepEqual(contourCalls, [[true, 3, fakeCoastline]]);
    assert.deepEqual(toleranceCalls, [0.05]);
    assert.equal(emittedPolys.length, 1);
    assert.equal(layerCount, 1);
}

console.log('cam-oplaseroff-zsafe: PASS');

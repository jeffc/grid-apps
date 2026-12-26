// Run with: node --experimental-vm-modules test/cam-prepare-coastline-retracts.mjs
// Verifies coastlineMove emits feedRate/plungeRate instead of 0 (cam-06) and
// prepare_one retracts to zSafe while skipping retracts after raw G-code blocks (cam-23).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

class Point {
    constructor(x = 0, y = 0, z = 0, a) {
        this.x = x; this.y = y; this.z = z; this.a = a;
    }
    clone() { return new Point(this.x, this.y, this.z, this.a); }
    setZ(z) { this.z = z; return this; }
    setA(a) { this.a = a; return this; }
    annotate() { return this; }
    move(d) {
        this.x += d.x || 0;
        this.y += d.y || 0;
        this.z += d.z || 0;
        return this;
    }
    distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); }
    distTo3D(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z); }
    distToLine2D() { return 0; }
    inPolygon() { return false; }
    nearestPointOnLine() { return null; }
}
const newPoint = (x = 0, y = 0, z = 0, a) => new Point(x, y, z, a);

globalThis.self = { kiri_worker: { current: {} } };

const source = await readFile(new URL('../src/kiri/mode/cam/work/prepare.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
let currentFakePrint;
const mocks = {
    '../../../../geo/paths.js': { tip2tipEmit: () => {}, poly2polyEmit: () => {} },
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../../../geo/polygons.js': { polygons: { expand: () => [], union: p => p } },
    '../../../core/render.js': { render: { path: () => [] } },
    '../../../core/print.js': { newPrint: () => currentFakePrint },
    '../core/tool.js': {
        Tool: class {
            constructor(_s, id) { this.id = id; }
            fluteDiameter() { return 3; }
            getDiameter() { return 3; }
            getStepSize() { return 1.5; }
            getNumber() { return 1; }
            getName() { return 'endmill'; }
            getType() { return 'endmill'; }
            hasTaper() { return false; }
            getID() { return this.id; }
            isTaperMill() { return false; }
            traceOffset() { return 1.5; }
        },
    },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await mod.evaluate();
const { cam_prepare } = mod.namespace;

function makeSettings(processOverrides = {}, stock = { x: 40, y: 40, z: 40, center: { x: 0, y: 0, z: 0 } }) {
    return {
        stock,
        origin: { x: 0, y: 0, z: 0 },
        controller: {},
        device: { spindleMax: 10000 },
        process: {
            camZClearance: 1,
            camZTop: 0,
            camZAnchor: 'bottom',
            camFastFeed: 6000,
            camFastFeedZ: 500,
            camEaseAngle: 0,
            camEaseDown: false,
            camOriginCenter: true,
            camOriginOffX: 0,
            camOriginOffY: 0,
            camOriginOffZ: 0,
            camStockIndexed: false,
            camStockOffset: false,
            camStockX: stock.x,
            camStockY: stock.y,
            camStockZ: stock.z,
            camFullEngage: 1,
            ...processOverrides,
        },
    };
}

function makeWidget(camops) {
    return {
        id: 'w1',
        camops,
        slices: [],
        meta: {},
        isSynth: () => false,
        track: { pos: { x: 0, y: 0, z: 0 }, top: 20, box: { w: 40, h: 40, d: 40 } },
        getBoundingBox: () => ({ min: { x: -20, y: -20, z: -20 }, max: { x: 20, y: 20, z: 20 }, dim: { x: 40, y: 40, z: 40 } }),
    };
}

function makeFakePrint() {
    return {
        output: [],
        ready: async () => {},
        addOutput(layer, point, emit, speed, tool) {
            layer.push({ point: point.clone(), emit, speed, tool });
            return point;
        },
    };
}

// cam-23: indexed 40x40x40 cube retracts between ops and at end of widget to zSafe (29.28), not stockZClear (21)
{
    const settings = makeSettings({ camStockIndexed: true });
    const expectedZSafe = Math.hypot(40, 40) / 2 + 1;
    const ops = [
        {
            op: { type: 'rough', tool: 1, rate: 800, plunge: 200 },
            weight: () => 1,
            type: () => 'rough',
            async prepare(ctx) {
                ctx.setTool(1, 800, 200);
                ctx.camOut(newPoint(0, 0, 5), 1, 800);
            },
        },
        {
            op: { type: 'rough', tool: 1, rate: 800, plunge: 200 },
            weight: () => 1,
            type: () => 'rough',
            async prepare(ctx) {
                ctx.setTool(1, 800, 200);
                ctx.camOut(newPoint(5, 0, 5), 1, 800);
            },
        },
    ];
    const fakePrint = currentFakePrint = makeFakePrint();
    await cam_prepare([makeWidget(ops)], settings, () => {});
    const output = fakePrint.output;

    const moves = output.flat().filter(r => r.point);
    const retracts = moves.filter(r => r.emit === 0 && r.point.z > 10);
    assert.ok(retracts.length >= 2, 'expected between-op and end-of-widget retracts');
    for (const r of retracts) {
        assert.ok(Math.abs(r.point.z - expectedZSafe) < 1e-3, `expected retract Z=${expectedZSafe}, got ${r.point.z}`);
    }
}

// cam-23: ending with OpLathe/OpGCode raw G-code appends no trailing motion move
{
    const settings = makeSettings({ camStockIndexed: true });
    const ops = [
        {
            op: { type: 'lathe', tool: 1, rate: 800, plunge: 200 },
            weight: () => 1,
            type: () => 'lathe',
            async prepare(ctx) {
                ctx.setTool(1, 800, 200);
                ctx.camOut(newPoint(0, 0, 5), 1, 800);
                ctx.newLayer();
                ctx.addGCode(['G0 Z29.28', 'G92.4 A0 R0']);
            },
        },
    ];
    const fakePrint = currentFakePrint = makeFakePrint();
    await cam_prepare([makeWidget(ops)], settings, () => {});
    const lastLayer = fakePrint.output.at(-1);
    assert.ok(lastLayer.some(r => r.gcode), 'last layer must remain raw G-code');
    assert.equal(lastLayer.some(r => r.point), false, 'no motion move may follow raw G-code');
}

// cam-23: non-indexed setup with camZTop > stockZClear retracts between ops and at end to zSafe (35), not stockZClear (21)
{
    const stock = { x: 40, y: 40, z: 20, center: { x: 0, y: 0, z: 0 } };
    const settings = makeSettings({ camStockIndexed: false, camZTop: 35, camZClearance: 1 }, stock);
    const widget = makeWidget([
        {
            op: { type: 'rough', tool: 1, rate: 800, plunge: 200 },
            weight: () => 1,
            type: () => 'rough',
            async prepare(ctx) {
                ctx.setTool(1, 800, 200);
                ctx.camOut(newPoint(0, 0, 5), 1, 800);
            },
        },
        {
            op: { type: 'rough', tool: 1, rate: 800, plunge: 200 },
            weight: () => 1,
            type: () => 'rough',
            async prepare(ctx) {
                ctx.setTool(1, 800, 200);
                ctx.camOut(newPoint(5, 0, 5), 1, 800);
            },
        },
    ]);
    widget.track.top = 10;
    widget.track.box = { w: 40, h: 40, d: 20 };
    widget.getBoundingBox = () => ({ min: { x: -20, y: -20, z: -10 }, max: { x: 20, y: 20, z: 10 }, dim: { x: 40, y: 40, z: 20 } });
    const fakePrint = currentFakePrint = makeFakePrint();
    await cam_prepare([widget], settings, () => {});
    const retracts = fakePrint.output.flat().filter(r => r.point && r.emit === 0 && r.point.z > 10);
    assert.ok(retracts.length >= 2, 'expected between-op and end-of-widget retracts');
    for (const r of retracts) {
        assert.ok(Math.abs(r.point.z - 35) < 1e-3, `expected retract Z=35, got ${r.point.z}`);
    }
}

// cam-23: cop.type === 'gcode' suppresses between-op retract even without rec.gcode in the layer
{
    const settings = makeSettings({ camStockIndexed: false, camZTop: 35, camZClearance: 1 });
    let layerCountAfterGcodeOp = 0;
    let layerCountAtSecondOp = 0;
    let fakePrint;
    const ops = [
        {
            op: { type: 'gcode', tool: 1, rate: 800, plunge: 200 },
            weight: () => 1,
            type: () => 'gcode',
            async prepare(ctx) {
                ctx.setTool(1, 800, 200);
                ctx.camOut(newPoint(0, 0, 5), 1, 800);
                ctx.newLayer();
                layerCountAfterGcodeOp = fakePrint.output.length;
            },
        },
        {
            op: { type: 'rough', tool: 1, rate: 800, plunge: 200 },
            weight: () => 1,
            type: () => 'rough',
            async prepare(ctx) {
                layerCountAtSecondOp = fakePrint.output.length;
                ctx.setTool(1, 800, 200);
                ctx.camOut(newPoint(5, 0, 5), 1, 800);
            },
        },
    ];
    fakePrint = currentFakePrint = makeFakePrint();
    await cam_prepare([makeWidget(ops)], settings, () => {});
    const betweenOpMoves = fakePrint.output
        .slice(layerCountAfterGcodeOp, layerCountAtSecondOp)
        .flat()
        .filter(r => r.point);
    assert.equal(
        betweenOpMoves.length,
        0,
        `cop.type === gcode must not insert a between-op retract move, got ${JSON.stringify(betweenOpMoves)}`,
    );
    const lastLayer = fakePrint.output.at(-1);
    assert.ok(
        lastLayer.some(r => r.point && r.emit === 0 && Math.abs(r.point.z - 41) < 1e-3),
        'following rough op must still retract to zSafe (41) at end of widget',
    );
}

// cam-06: execute coastlineMove via prepare_one and verify level, ascending, and descending speeds
{
    const settings = makeSettings({ camStockIndexed: false, camZTop: 20, camZClearance: 1 });
    const boundaryPoints = [
        newPoint(0, 0, 10),
        newPoint(5, 0, 10),   // level segment -> feedRate (800)
        newPoint(10, 0, 6),   // descending segment -> plungeRate (200)
        newPoint(15, 0, 7),   // ascending segment -> feedRate (800)
        newPoint(20, 0, 5),   // descending segment -> plungeRate (200)
        newPoint(20, 40, 5),  // far back side so forward route is shorter
        newPoint(0, 40, 10),
    ];
    const coastlinePoly = {
        points: boundaryPoints,
        forEachSegment(callback) {
            for (let i = 0; i < boundaryPoints.length; i++) {
                callback(boundaryPoints[i], boundaryPoints[(i + 1) % boundaryPoints.length], i);
            }
        },
    };
    const ops = [
        {
            op: { type: 'contour', tool: 1, rate: 800, plunge: 200, step: 0.5 },
            weight: () => 1,
            type: () => 'contour',
            async prepare(ctx) {
                ctx.setTool(1, 800, 200);
                ctx.setContouring(true, 1, [coastlinePoly]);
                // Establish start point on the boundary, then issue a rapid move along it
                // so camOut routes through coastlineMove.
                ctx.camOut(newPoint(0, 0, 10), 1);
                ctx.camOut(newPoint(20, 0, 5), 0);
            },
        },
    ];
    const fakePrint = currentFakePrint = makeFakePrint();
    await cam_prepare([makeWidget(ops)], settings, () => {});
    const moves = fakePrint.output.flat().filter(r => r.point && r.emit === 1);
    const coastlineMoves = moves.filter(r => r.point.y === 0 && r.point.x >= 5 && r.point.x <= 20);
    // Pick the first 4 moves emitted by coastlineMove (level, descend, ascend, descend)
    assert.ok(coastlineMoves.length >= 4, `expected at least 4 coastline moves, got ${JSON.stringify(coastlineMoves)}`);
    const expected = [
        { x: 5, z: 10, speed: 800 },
        { x: 10, z: 6, speed: 200 },
        { x: 15, z: 7, speed: 800 },
        { x: 20, z: 5, speed: 200 },
    ];
    for (let i = 0; i < expected.length; i++) {
        const rec = coastlineMoves[i];
        const exp = expected[i];
        assert.equal(rec.emit, 1, `coastline move ${i} must emit cut (1)`);
        assert.equal(rec.point.x, exp.x, `coastline move ${i} x`);
        assert.equal(rec.point.z, exp.z, `coastline move ${i} z`);
        assert.equal(rec.speed, exp.speed, `coastline move ${i} speed must be ${exp.speed}, got ${rec.speed}`);
    }
}

console.log('cam-prepare-coastline-retracts: PASS');

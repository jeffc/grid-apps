// Run with: node --experimental-vm-modules test/cam-easedown-travel-taper.mjs
// Verifies camEaseDown preserves travelBounds past lastTravelBounds and restores
// toolDiamMove, and verifies setContouring computes finite toolDiamMove from
// op.over (and fallback 1) for tapered tools on direct area ops (cam-18).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

let intersectionChecks = 0;

class Point {
    constructor(x = 0, y = 0, z = 0, a) {
        this.x = x; this.y = y; this.z = z; this.a = a;
    }
    clone() { return new Point(this.x, this.y, this.z, this.a); }
    setZ(z) { this.z = z; return this; }
    setA(a) { this.a = a; return this; }
    annotate() { return this; }
    move(d) { this.x += d.x || 0; this.y += d.y || 0; this.z += d.z || 0; return this; }
    distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); }
    distTo3D(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z); }
    distToPolySegments() { return Infinity; }
    inPolygon() { return false; }
}
const newPoint = (x = 0, y = 0, z = 0, a) => new Point(x, y, z, a);

function segmentIntersection2D(a1, a2, b1, b2) {
    // Compute parametric intersection of segments a1->a2 and b1->b2 in XY.
    const dax = a2.x - a1.x;
    const day = a2.y - a1.y;
    const dbx = b2.x - b1.x;
    const dby = b2.y - b1.y;
    const denom = dax * dby - day * dbx;
    if (Math.abs(denom) < 1e-9) {
        return null;
    }
    const t = ((b1.x - a1.x) * dby - (b1.y - a1.y) * dbx) / denom;
    const u = ((b1.x - a1.x) * day - (b1.y - a1.y) * dax) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
        return newPoint(
            a1.x + t * dax,
            a1.y + t * day,
            a1.z + t * (a2.z - a1.z),
        );
    }
    return null;
}

class Poly {
    constructor(pts, closed = true) {
        this.points = pts;
        this.closed = closed;
    }
    isClosed() { return this.closed; }
    isOpen() { return !this.closed; }
    circularity() { return 0; }
    perimeter() {
        let total = 0;
        const count = this.closed ? this.points.length : Math.max(0, this.points.length - 1);
        for (let i = 0; i < count; i++) {
            total += this.points[i].distTo2D(this.points[(i + 1) % this.points.length]);
        }
        return total;
    }
    first() { return this.points[0]; }
    clone() { return new Poly(this.points.map(p => p.clone()), this.closed); }
    intersections(from, to) {
        intersectionChecks++;
        const hits = [];
        const count = this.closed ? this.points.length : Math.max(0, this.points.length - 1);
        for (let i = 0; i < count; i++) {
            const p1 = this.points[i];
            const p2 = this.points[(i + 1) % this.points.length];
            const hit = segmentIntersection2D(from, to, p1, p2);
            if (hit) {
                hits.push(hit);
            }
        }
        return hits;
    }
    get length() { return this.points.length; }
}

const toolModSrc = await readFile(new URL('../src/kiri/mode/cam/core/tool.js', import.meta.url), 'utf8');
const toolMod = new vm.SourceTextModule(toolModSrc);
await toolMod.link(specifier => {
    assert.fail(`unexpected import ${specifier} in tool.js`);
});
await toolMod.evaluate();
const { Tool } = toolMod.namespace;

const prepSrc = await readFile(new URL('../src/kiri/mode/cam/work/prepare.js', import.meta.url), 'utf8');
const prepMod = new vm.SourceTextModule(prepSrc);
let activePrint;
globalThis.self = { kiri_worker: { current: {} } };
await prepMod.link(specifier => {
    const mocks = {
        '../../../../geo/paths.js': { tip2tipEmit: () => {}, poly2polyEmit: () => {} },
        '../../../../geo/point.js': { newPoint },
        '../../../../geo/polygon.js': { newPolygon: () => new Poly([]) },
        '../../../../geo/polygons.js': { polygons: { expand: () => [], union: p => p, flatten: p => p } },
        '../../../core/render.js': { render: { path: () => [] } },
        '../../../core/print.js': { newPrint: () => activePrint },
        '../core/tool.js': { Tool },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await prepMod.evaluate();
const { cam_prepare } = prepMod.namespace;

function makeSettings() {
    return {
        // stock.z = 4 with camZClearance = 2 gives zSafe = 6; polys at z = 5 sit above
        // stock so rapid moves only retract to zSafe when bounds or contouring requires it.
        stock: { x: 40, y: 40, z: 4, center: { x: 0, y: 0, z: 0 } },
        origin: { x: 0, y: 0, z: 0 },
        controller: {},
        device: { spindleMax: 10000 },
        tools: [{
            id: 1, number: 1, name: 'taper', type: 'taperball', metric: true,
            flute_diam: 6, flute_len: 10, taper_tip: 0.4, shaft_diam: 6, shaft_len: 10,
        }],
        process: {
            camZClearance: 2,
            camZTop: 0,
            camZAnchor: 'bottom',
            camFastFeed: 3000,
            camFastFeedZ: 500,
            camEaseAngle: 10,
            camEaseDown: true,
            camOriginCenter: true,
            camOriginOffX: 0,
            camOriginOffY: 0,
            camOriginOffZ: 0,
            camStockIndexed: false,
            camStockOffset: false,
            camStockX: 40,
            camStockY: 40,
            camStockZ: 4,
            camFullEngage: 1,
        },
    };
}

function makeFakePrint() {
    return {
        output: [],
        ready: async () => {},
        addOutput(layer, point, emit, speed, tool) {
            layer.push({ point: point?.clone(), emit, speed, tool });
            return point;
        },
    };
}

function makeWidget(camops) {
    return {
        id: 'w1',
        meta: {},
        isSynth: () => false,
        slices: [],
        track: { pos: { x: 0, y: 0, z: 0 }, top: 4, box: { w: 20, h: 20, d: 4 } },
        getBoundingBox: () => ({ min: { x: -10, y: -10, z: 0 }, max: { x: 10, y: 10, z: 4 }, dim: { x: 20, y: 20, z: 4 } }),
        camops,
    };
}

function flatMoves(print) {
    return print.output.flat().filter(rec => rec.point);
}

// 1. travelBounds persists past lastTravelBounds on a 3rd polyEmit and emits a zSafe retract
{
    intersectionChecks = 0;
    const settings = makeSettings();
    const boundary = [new Poly([
        newPoint(-5, -5, 5),
        newPoint(15, -5, 5),
        newPoint(15, 15, 5),
        newPoint(-5, 15, 5),
    ])];
    const polyInside = new Poly([
        newPoint(0, 0, 5),
        newPoint(10, 0, 5),
        newPoint(10, 10, 5),
        newPoint(0, 10, 5),
    ]);
    const polyOutside = new Poly([
        newPoint(20, 0, 5),
        newPoint(30, 0, 5),
        newPoint(30, 10, 5),
        newPoint(20, 10, 5),
    ]);
    const polyBackInside = new Poly([
        newPoint(0, 0, 5),
        newPoint(8, 0, 5),
        newPoint(8, 8, 5),
        newPoint(0, 8, 5),
    ]);

    let checksBeforeThird = 0;
    let movesBeforeThird = 0;
    let movesAfterThird = 0;
    let checksAfterThird = 0;
    let endPt;
    const print = activePrint = makeFakePrint();
    const widget = makeWidget([{
        op: { type: 'area', tool: 1, over: 0.4, rate: 500, plunge: 200 },
        weight: () => 1,
        type: () => 'area',
        async prepare(ctx) {
            ctx.setTool(1, 500, 200);
            ctx.setTravelBoundary(boundary);
            // 1st polyEmit copies travelBounds into lastTravelBounds during ease-down.
            ctx.polyEmit(polyInside);
            // 2nd polyEmit crosses x=15 and clears lastTravelBounds.
            ctx.polyEmit(polyOutside);
            ctx.newLayer();
            checksBeforeThird = intersectionChecks;
            movesBeforeThird = flatMoves(print).length;
            // 3rd polyEmit crosses x=15 back; only a restored travelBounds catches it.
            endPt = ctx.polyEmit(polyBackInside);
            ctx.newLayer();
            movesAfterThird = flatMoves(print).length;
            checksAfterThird = intersectionChecks;
        },
    }]);

    await cam_prepare([widget], settings, () => {});
    assert.ok(
        checksAfterThird > checksBeforeThird,
        `3rd polyEmit must still check travelBounds after lastTravelBounds is cleared (${checksBeforeThird} -> ${checksAfterThird})`,
    );
    const thirdMoves = flatMoves(print).slice(movesBeforeThird, movesAfterThird);
    assert.ok(
        thirdMoves.some(rec => rec.emit === 0 && Math.abs(rec.point.z - 6) < 1e-6),
        `3rd polyEmit crossing boundary must retract to zSafe=6, got ${JSON.stringify(thirdMoves)}`,
    );
    assert.ok(Number.isFinite(endPt.x) && Number.isFinite(endPt.y) && Number.isFinite(endPt.z));
}

// 2. Direct area op with over=0.4 (no step) computes finite toolDiamMove=0.8 inside prepare.js
{
    const settings = makeSettings();
    let movesBeforeRapid = 0;
    let movesAfterRapid = 0;
    const print = activePrint = makeFakePrint();
    const widget = makeWidget([{
        op: { type: 'area', tool: 1, over: 0.4, rate: 500, plunge: 200 },
        weight: () => 1,
        type: () => 'area',
        async prepare(ctx) {
            ctx.setTool(1, 500, 200);
            ctx.setContouring(true);
            ctx.camOut(newPoint(0, 0, 5), 1);
            ctx.newLayer();
            movesBeforeRapid = flatMoves(print).length;
            // deltaXY = 1.0 > 0.8 (from over=0.4) retracts to zSafe=6;
            // NaN (missing step) or 2.0 (ignoring over) falls through to a planar cut.
            ctx.camOut(newPoint(1.0, 0, 5), 0);
            ctx.newLayer();
            movesAfterRapid = flatMoves(print).length;
        },
    }]);

    await cam_prepare([widget], settings, () => {});
    const rapidMoves = flatMoves(print).slice(movesBeforeRapid, movesAfterRapid);
    assert.ok(
        rapidMoves.some(rec => rec.emit === 0 && Math.abs(rec.point.z - 6) < 1e-6),
        `contouring rapid of 1.0 mm with over=0.4 (toolDiamMove=0.8) must retract to zSafe=6, got ${JSON.stringify(rapidMoves)}`,
    );
}

// 3. Direct area op omitting both step and over falls back to opStep=1 (toolDiamMove=2.0)
{
    const settings = makeSettings();
    let movesBeforeRapid = 0;
    let movesAfterRapid = 0;
    const print = activePrint = makeFakePrint();
    const widget = makeWidget([{
        op: { type: 'area', tool: 1, rate: 500, plunge: 200 },
        weight: () => 1,
        type: () => 'area',
        async prepare(ctx) {
            ctx.setTool(1, 500, 200);
            ctx.setContouring(true);
            ctx.camOut(newPoint(0, 0, 5), 1);
            ctx.newLayer();
            movesBeforeRapid = flatMoves(print).length;
            // deltaXY = 2.5 > 2.0 retracts to zSafe=6; NaN would skip the retract.
            ctx.camOut(newPoint(2.5, 0, 5), 0);
            ctx.newLayer();
            movesAfterRapid = flatMoves(print).length;
        },
    }]);

    await cam_prepare([widget], settings, () => {});
    const rapidMoves = flatMoves(print).slice(movesBeforeRapid, movesAfterRapid);
    assert.ok(
        rapidMoves.some(rec => rec.emit === 0 && Math.abs(rec.point.z - 6) < 1e-6),
        `contouring rapid of 2.5 mm with fallback opStep=1 (toolDiamMove=2.0) must retract to zSafe=6, got ${JSON.stringify(rapidMoves)}`,
    );
}

// 4. ease-down restores saved toolDiamMove (2.0) rather than leaving ease-down step (0.8) or NaN
{
    const settings = makeSettings();
    const poly = new Poly([
        newPoint(0, 0, 5),
        newPoint(10, 0, 5),
        newPoint(10, 10, 5),
        newPoint(0, 10, 5),
    ]);
    let movesBeforeShort = 0;
    let movesAfterShort = 0;
    const print = activePrint = makeFakePrint();
    const widget = makeWidget([{
        op: { type: 'area', tool: 1, over: 0.4, rate: 500, plunge: 200 },
        weight: () => 1,
        type: () => 'area',
        async prepare(ctx) {
            ctx.setTool(1, 500, 200);
            ctx.setContouring(false, 2.0);
            const lastOut = ctx.polyEmit(poly);
            ctx.newLayer();
            movesBeforeShort = flatMoves(print).length;
            // deltaXY = 1.5 sits strictly between 0.8 (ease-down op.over*2) and 2.0 (savedDiamMove).
            // Only a restored savedDiamMove converts this short move to a cut (emit === 1).
            ctx.camOut(lastOut.clone().move({ x: 1.5 }), 0);
            ctx.newLayer();
            movesAfterShort = flatMoves(print).length;
        },
    }]);

    await cam_prepare([widget], settings, () => {});
    const shortMoves = flatMoves(print).slice(movesBeforeShort, movesAfterShort);
    assert.equal(shortMoves.length, 1, `expected single short move, got ${JSON.stringify(shortMoves)}`);
    assert.equal(
        shortMoves[0].emit,
        1,
        '1.5 mm planar move after ease-down must convert to a cut using restored savedDiamMove=2.0',
    );
}

// Confirm real Tool.getStepSize(0.4) matches the 0.8 mm move threshold used above
const taper = new Tool(makeSettings(), 1);
assert.equal(taper.getStepSize(0.4) * 2, 0.8);

console.log('cam-easedown-travel-taper: PASS');

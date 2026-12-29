// Run with: node --experimental-vm-modules test/cam-stock-top-rapid-retract.mjs
// Verifies CAM stock-top and below-clearance rapid moves retract cleanly to zSafe:
//   - Float32 stockZ drift at stock top (Math.fround(12.7) vs rounded 12.7)
//   - Empty setTravelBoundary([]) normalization to undefined
//   - Non-crossing long rapid inside non-empty travelBounds
//   - Below-clearance rapid above stockZ vs move already at zSafe
//   - Rapid plunge guard from zSafe and from mid-clearance height down to stock top
//   - polyEmit preserving setNextIsMove(true), camOut honoring forceUpAndOver before shortcuts,
//     and OpArea.prepare() forcing setNextIsMove(true) between distinct selected areas
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

class Point {
    constructor(x = 0, y = 0, z = 0, a) {
        this.x = x;
        this.y = y;
        this.z = z;
        this.a = a;
    }
    clone() { return new Point(this.x, this.y, this.z, this.a); }
    setZ(z) { this.z = z; return this; }
    setA(a) { this.a = a; return this; }
    annotate() { return this; }
    move(delta) {
        this.x += delta.x || 0;
        this.y += delta.y || 0;
        this.z += delta.z || 0;
        return this;
    }
    distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); }
    distTo3D(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z); }
    distToPolySegments() { return Infinity; }
}

const newPoint = (x = 0, y = 0, z = 0, a) => new Point(x, y, z, a);

class FakePoly {
    constructor(points = [], open = false) {
        this.points = points;
        this.open = open;
    }
    isClosed() { return !this.open; }
    isOpen() { return this.open; }
    area() { return 100; }
    clone() { return new FakePoly(this.points.map(pt => pt.clone()), this.open); }
    intersections() { return []; }
    findClosestPointTo(target) {
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < this.points.length; i++) {
            const dist = this.points[i].distTo2D(target);
            if (dist < bestDist) {
                bestDist = dist;
                bestIdx = i;
            }
        }
        return { poly: this, index: bestIdx, point: this.points[bestIdx], distance: bestDist };
    }
}

const POLY = {
    flatten(items) {
        if (!items) return [];
        return Array.isArray(items) ? items.flat(Infinity).filter(Boolean) : [items];
    },
    setWinding() {},
    nest(polys) { return polys; },
};

const TOOL_DIAM = 3.175;
const FEED_RATE = 800;
const PLUNGE_RATE = 150;
const STOCK_Z = Math.fround(12.7); // 12.699999809265137 (matches STL Float32 storage)
const CLEARANCE = 10;
const Z_SAFE = STOCK_Z + CLEARANCE; // 22.699999809265137
const Z_EPS = 1e-3;

globalThis.self = {
    kiri_worker: { current: {} },
    ClipperLib: { ClipType: {}, PolyType: {}, PolyFillType: {}, JoinType: {} },
};

async function linkWithMocks(mod, mocks) {
    await mod.link(specifier => {
        const values = mocks[specifier];
        if (!values) {
            throw new Error(`Unexpected import ${specifier}`);
        }
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) {
                this.setExport(key, value);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

const prepareSrc = await readFile(new URL('../src/kiri/mode/cam/work/prepare.js', import.meta.url), 'utf8');
const prepareMod = new vm.SourceTextModule(prepareSrc);
const { prepare_one } = await linkWithMocks(prepareMod, {
    '../../../../geo/paths.js': {
        tip2tipEmit: () => {},
        poly2polyEmit: (polys, start, emitter) => {
            let last = start;
            let count = 0;
            for (const poly of polys) {
                count++;
                last = emitter(poly, 0, count) || last;
            }
            return last;
        },
    },
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygon.js': { newPolygon: (pts = []) => new FakePoly(pts) },
    '../../../../geo/polygons.js': { polygons: POLY },
    '../../../core/render.js': { render: { path: () => [] } },
    '../../../core/print.js': { newPrint: () => makePrint() },
    '../core/tool.js': {
        Tool: class {
            constructor(_settings, id) { this.id = id; }
            fluteDiameter() { return TOOL_DIAM; }
            getDiameter() { return TOOL_DIAM; }
            getStepSize(step) { return TOOL_DIAM * step; }
            getNumber() { return 7; }
            getName() { return 'Endmill 3.175mm'; }
            getType() { return 'endmill'; }
            hasTaper() { return false; }
            getID() { return this.id; }
            isTaperMill() { return false; }
            traceOffset() { return TOOL_DIAM / 2; }
        },
    },
});

const areaSrc = await readFile(new URL('../src/kiri/mode/cam/work/op-area.js', import.meta.url), 'utf8');
const areaMod = new vm.SourceTextModule(areaSrc);
const areaMocks = {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    '../core/tool.js': { Tool: class {} },
    '../../../core/slice.js': { newSlice: () => ({}) },
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygon.js': { newPolygon: (pts = []) => new FakePoly(pts) },
    '../../../../geo/polygons.js': { polygons: POLY },
    '../../../../geo/base.js': { base: {}, util: {} },
    '../../../../geo/paths.js': { tip2tipJoin: polys => polys },
    './init-work.js': { CAM: {} },
    // Optional branch-specific imports present on integration/feature branches.
    './fillet.js': { DropCutter: class {}, generateFilletPaths: () => [] },
    './spiral.js': { spiralizeLoops: polys => polys },
    './contour-holes.js': { prunePolysInHoles: polys => polys },
};
const { OpArea } = await linkWithMocks(areaMod, areaMocks);

function makeSettings(processOverrides = {}) {
    return {
        stock: { x: 235, y: 119, z: STOCK_Z, center: { x: 0, y: 0, z: STOCK_Z / 2 } },
        origin: { x: -115, y: 57, z: 12.7 },
        controller: { alignTop: false },
        device: { spindleMax: 18000 },
        process: {
            camArcEnabled: false,
            camArcResolution: 5,
            camArcTolerance: 0.006,
            camDepthFirst: true,
            camEaseAngle: 5,
            camEaseDown: false,
            camFastFeed: 2000,
            camFastFeedZ: 500,
            camForceZMax: false,
            camFullEngage: 0.75,
            camInnerFirst: false,
            camOriginCenter: false,
            camOriginOffX: 2.5,
            camOriginOffY: 2.5,
            camOriginOffZ: 12.7,
            camStockIndexed: false,
            camStockOffset: true,
            camStockX: 5,
            camStockY: 5,
            camStockZ: 0,
            camZClearance: CLEARANCE,
            camZTop: 0,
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
        track: { pos: { x: 0, y: 0, z: 0 }, top: STOCK_Z, box: { w: 230, h: 114, d: STOCK_Z } },
        getBoundingBox: () => ({
            min: { x: -115, y: -57, z: 0 },
            max: { x: 115, y: 57, z: STOCK_Z },
            dim: { x: 230, y: 114, z: STOCK_Z },
        }),
    };
}

function makePrint() {
    return {
        output: [],
        ready: async () => {},
        addOutput(layer, point, emit, speed, tool) {
            layer.push({ point: point.clone(), emit, speed, tool });
            return point;
        },
    };
}

async function runPrepare(prepareFn, processOverrides = {}) {
    const print = makePrint();
    const op = {
        op: { type: 'pocket', tool: 7, rate: FEED_RATE, plunge: PLUNGE_RATE, step: 0.35, spindle: 11000 },
        weight: () => 1,
        type: () => 'pocket',
        prepare: async ops => { await prepareFn(ops); },
    };
    await prepare_one(makeWidget([op]), makeSettings(processOverrides), print, undefined, () => {});
    return print.output.flat().filter(rec => rec && rec.point);
}

function assertClose(actual, expected, label, eps = 1e-4) {
    assert.ok(Math.abs(actual - expected) <= eps, `${label}: expected ${expected}, got ${actual}`);
}

// 1. Float32 stockZ (12.6999998...) with rounded stock-top coordinates (12.7) and no travelBounds:
// long rapid move must retract to zSafe, traverse XY at zSafe, rapid-approach stockZ + 0.1, then plunge.
{
    const records = await runPrepare(ops => {
        ops.camOut(newPoint(0, 0, 12.7), 1);
        ops.camOut(newPoint(5, 0, 12.7), 1);
        ops.camOut(newPoint(55, 0, 12.7), 0);
    });
    const travel = records.filter(r => r.point.x === 55 && r.emit === 0);
    assert.ok(travel.some(r => Math.abs(r.point.z - Z_SAFE) <= Z_EPS), 'stock-top rapid must traverse XY at zSafe');
    assert.ok(travel.some(r => Math.abs(r.point.z - (STOCK_Z + 0.1)) <= Z_EPS), 'stock-top upAndOver must rapid-approach stockZ + 0.1');
    const plunge = records.find(r => r.point.x === 55 && Math.abs(r.point.z - 12.7) <= Z_EPS);
    assert.ok(plunge, 'expected final move at (55, 0, 12.7)');
    assert.equal(plunge.emit, 1, 'plunge to stock top after approach must be a cut (emit=1)');
    assert.equal(plunge.speed, PLUNGE_RATE, 'plunge to stock top must use plungeRate');
    assert.ok(
        !records.some((r, i) => i > 0 && r.emit === 0 && records[i - 1].point.distTo2D(r.point) > 10 && Math.min(records[i - 1].point.z, r.point.z) < Z_SAFE - Z_EPS),
        'no long rapid move may travel below zSafe'
    );
}

// 2. Empty setTravelBoundary([]) must normalize to undefined (not stay truthy as []).
{
    // 2a: Long rapid at stock top after setTravelBoundary([]) retracts to zSafe.
    const longRecs = await runPrepare(ops => {
        ops.camOut(newPoint(0, 0, 12.7), 1);
        ops.setTravelBoundary([]);
        ops.camOut(newPoint(55, 0, 12.7), 0);
    });
    assert.ok(
        longRecs.some(r => r.point.x === 55 && r.emit === 0 && Math.abs(r.point.z - Z_SAFE) <= Z_EPS),
        'setTravelBoundary([]) must still retract long rapid moves at stock top to zSafe'
    );

    // 2b: Short planar move after setTravelBoundary([]) takes the !hasBounds shortcut (emit=1).
    // (When travelBounds stays truthy as [], the hasBounds branch enters and keeps emit=0 for deltaXY=3
    //  or differs from !hasBounds when checking shortCut with deltaZ <= -tolerance.)
    const shortRecs = await runPrepare(ops => {
        ops.camOut(newPoint(0, 0, 12.7), 1);
        ops.setTravelBoundary([]);
        // deltaXY = 3 <= shortCut (6.35), deltaZ = -0.005 (absDeltaZ < 0.01):
        // !hasBounds converts this to emit=1; truthy [] with deltaZ < -0.001 enters Z-hop on some branches.
        // Test deltaXY = 3, deltaZ = 0, tolerance = 0.001: !hasBounds sets emit=1 while
        // on rel-next truthy [] enters hasBounds (no shortcut) and leaves emit=0.
        ops.camOut(newPoint(3, 0, 12.7), 0);
    });
    const shortTarget = shortRecs.find(r => r.point.x === 3 && r.point.y === 0);
    assert.ok(shortTarget, 'expected short planar move record at x=3');
    assert.equal(shortTarget.emit, 1, 'empty setTravelBoundary([]) must behave as !hasBounds and convert short planar move to emit=1');
}

// 3. Non-crossing long rapid inside non-empty travelBounds at stock top (12.7) and inside stock (8.0).
for (const testZ of [12.7, 8.0]) {
    const records = await runPrepare(ops => {
        const box = new FakePoly([
            newPoint(-100, -100, testZ),
            newPoint(100, -100, testZ),
            newPoint(100, 100, testZ),
            newPoint(-100, 100, testZ),
        ]);
        ops.setTravelBoundary([box]);
        ops.camOut(newPoint(0, 0, testZ), 1);
        ops.camOut(newPoint(5, 0, testZ), 1);
        ops.camOut(newPoint(60, 0, testZ), 0);
    });
    const atTarget = records.filter(r => r.point.x === 60 && r.emit === 0);
    assert.ok(atTarget.some(r => Math.abs(r.point.z - Z_SAFE) <= Z_EPS), `non-crossing rapid inside travelBounds at z=${testZ} must retract to zSafe`);
    assert.ok(atTarget.some(r => Math.abs(r.point.z - (STOCK_Z + 0.1)) <= Z_EPS), `non-crossing rapid inside travelBounds at z=${testZ} must stop at stockZ + 0.1`);
    const plunge = records.find(r => r.point.x === 60 && Math.abs(r.point.z - testZ) <= Z_EPS);
    assert.equal(plunge.emit, 1, `plunge at z=${testZ} must be emit=1`);
    assert.equal(plunge.speed, PLUNGE_RATE, `plunge at z=${testZ} must use plungeRate`);
}

// 4. Below-clearance move above stockZ (z=13.5 < zSafe=22.7) retracts without dipping to stockZ + 0.1;
//    move already at zSafe (22.7 -> 22.7) emits no redundant retract.
{
    const midRecs = await runPrepare(ops => {
        ops.camOut(newPoint(0, 0, 13.5), 1);
        ops.camOut(newPoint(5, 0, 13.5), 1);
        ops.camOut(newPoint(55, 0, 13.5), 0);
    });
    const midTravel = midRecs.filter(r => r.point.x === 55 && r.emit === 0);
    assert.ok(midTravel.some(r => Math.abs(r.point.z - Z_SAFE) <= Z_EPS), 'below-clearance move at z=13.5 must retract to zSafe');
    assert.ok(!midTravel.some(r => Math.abs(r.point.z - (STOCK_Z + 0.1)) <= Z_EPS), 'move ending at z=13.5 above stockZTop must not drop to stockZ + 0.1');

    const safeRecs = await runPrepare(ops => {
        ops.camOut(newPoint(0, 0, Z_SAFE), 0);
        ops.camOut(newPoint(55, 0, Z_SAFE), 0);
        // Trailing end-of-op retract lands on x=60, isolating the x=55 rapid records.
        ops.camOut(newPoint(60, 0, Z_SAFE), 0);
    });
    const movesTo55 = safeRecs.filter(r => r.point.x === 55);
    assert.equal(movesTo55.length, 1, 'rapid already at zSafe must emit a single direct move without redundant retract');
    assertClose(movesTo55[0].point.z, Z_SAFE, 'safe rapid Z');
}

// 5. Rapid plunge guard when descending to stock top (12.7 with Float32 stockZ):
//    5a: From zSafe (22.7) to (50, 0, 12.7) with non-empty travelBounds.
{
    const records = await runPrepare(ops => {
        const box = new FakePoly([
            newPoint(-100, -100, 12.7),
            newPoint(100, -100, 12.7),
            newPoint(100, 100, 12.7),
            newPoint(-100, 100, 12.7),
        ]);
        ops.setTravelBoundary([box]);
        ops.camOut(newPoint(0, 0, Z_SAFE), 0);
        ops.camOut(newPoint(50, 0, 12.7), 0);
    });
    const idxAt50Safe = records.findIndex(r => r.point.x === 50 && r.emit === 0 && Math.abs(r.point.z - Z_SAFE) <= Z_EPS);
    const idxAt50Top = records.findIndex(r => r.point.x === 50 && Math.abs(r.point.z - 12.7) <= Z_EPS);
    assert.ok(idxAt50Safe >= 0 && idxAt50Top > idxAt50Safe, 'rapid plunge from zSafe to stock top must move XY at zSafe before descending');
    assert.equal(records[idxAt50Top].emit, 1, 'descent to stock top must convert to cutting move');
    assert.equal(records[idxAt50Top].speed, PLUNGE_RATE, 'descent to stock top must use plungeRate');
    assert.ok(
        !records.some(r => r.point.x === 50 && Math.abs(r.point.z - (STOCK_Z + 0.1)) <= Z_EPS),
        'rapid plunge guard must handle zSafe->stockTop directly instead of falling through to upAndOver approach'
    );
    assert.ok(!records.some(r => r.point.z > Z_SAFE + Z_EPS), 'rapid plunge must never Z-hop above zSafe (e.g. zSafe + 0.1)');
}

//    5b: From mid-clearance (z=15.0, below zSafe but above stockZTop) to (50, 0, 12.7).
{
    const records = await runPrepare(ops => {
        ops.camOut(newPoint(0, 0, 15.0), 0);
        ops.camOut(newPoint(50, 0, 12.7), 0);
    });
    const idxAt15 = records.findIndex(r => r.point.x === 0 && Math.abs(r.point.z - 15.0) <= Z_EPS);
    assert.ok(idxAt15 >= 0, 'expected initial positioning at (0, 0, 15.0)');
    const after15 = records.slice(idxAt15 + 1);
    const idxLift = after15.findIndex(r => r.point.x === 0 && r.emit === 0 && Math.abs(r.point.z - Z_SAFE) <= Z_EPS);
    const idxTravel = after15.findIndex(r => r.point.x === 50 && r.emit === 0 && Math.abs(r.point.z - Z_SAFE) <= Z_EPS);
    const idxPlunge = after15.findIndex(r => r.point.x === 50 && Math.abs(r.point.z - 12.7) <= Z_EPS);
    assert.ok(idxLift === 0, `rapid plunge from mid-clearance (z=15.0) must immediately lift vertically to zSafe, got first move ${JSON.stringify(after15[0])}`);
    assert.ok(idxTravel > idxLift, 'XY travel must occur at zSafe after vertical lift');
    assert.ok(idxPlunge > idxTravel, 'plunge to stock top must occur after XY travel at zSafe');
    assert.equal(after15[idxPlunge].emit, 1, 'plunge from zSafe to stock top must be a cut');
    assert.equal(after15[idxPlunge].speed, PLUNGE_RATE, 'plunge must use plungeRate');
}

// 6. polyEmit preserves setNextIsMove(true), camOut honors forceUpAndOver on short moves,
//    and OpArea.prepare() forces setNextIsMove(true) between distinct selected areas.
{
    // 6a: Direct mock test confirming OpArea.prepare() calls setNextIsMove(true) only between areas.
    const events = [];
    const areaOp = new OpArea({ workarea: { top_stock: STOCK_Z, top_z: STOCK_Z }, settings: makeSettings() }, {
        direction: 'conventional',
        clearing: 'offset',
    });
    areaOp.surfaces = [];
    areaOp.fillets = [];
    areaOp.areas = [
        [{ camLines: [new FakePoly([newPoint(0, 0, 12.7), newPoint(2, 0, 12.7), newPoint(2, 2, 12.7), newPoint(0, 2, 12.7)])] }],
        [{ camLines: [new FakePoly([newPoint(5, 0, 12.7), newPoint(7, 0, 12.7), newPoint(7, 2, 12.7), newPoint(5, 2, 12.7)])] }],
    ];
    areaOp.prepare({
        newLayer() {},
        pocket() { events.push('pocket'); },
        polyEmit() {},
        poly2polyEmit() {},
        printPoint: newPoint(0, 0, 12.7),
        tip2tipEmit() {},
        camOut() {},
        getLastPoint: () => newPoint(0, 0, 12.7),
        setContouring() {},
        setNextIsMove(safe) { events.push(`move:${Boolean(safe)}`); },
        setTolerance() {},
        setTravelBoundary() {},
    }, () => {});
    assert.deepEqual(events, ['pocket', 'move:true', 'pocket'], 'OpArea.prepare must call setNextIsMove(true) between distinct areas');

    // 6b: End-to-end through real prepare_one: two separate pockets 3 mm apart (< shortCut=6.35).
    const areaA = new FakePoly([newPoint(0, 0, 12.7), newPoint(2, 0, 12.7), newPoint(2, 2, 12.7), newPoint(0, 2, 12.7)]);
    const areaB = new FakePoly([newPoint(5, 0, 12.7), newPoint(7, 0, 12.7), newPoint(7, 2, 12.7), newPoint(5, 2, 12.7)]);
    const records = await runPrepare(ops => {
        const realArea = new OpArea({ workarea: { top_stock: STOCK_Z, top_z: STOCK_Z }, settings: makeSettings() }, {
            direction: 'conventional',
            clearing: 'offset',
        });
        realArea.surfaces = [];
        realArea.fillets = [];
        realArea.areas = [
            [{ camLines: [areaA], tool_shadow: [] }],
            [{ camLines: [areaB], tool_shadow: [] }],
        ];
        realArea.prepare(ops, () => {});
    });
    // Between finishing areaA (x in [0,2]) and starting areaB (x in [5,7]), there must be a retract to zSafe.
    let sawAreaA = false;
    let sawSafeBetween = false;
    let sawAreaB = false;
    for (const rec of records) {
        if (rec.emit === 1 && rec.point.x >= 0 && rec.point.x <= 2 && Math.abs(rec.point.z - 12.7) <= Z_EPS) {
            sawAreaA = true;
        } else if (sawAreaA && !sawAreaB && rec.emit === 0 && Math.abs(rec.point.z - Z_SAFE) <= Z_EPS) {
            sawSafeBetween = true;
        } else if (sawAreaA && rec.emit === 1 && rec.point.x >= 5 && rec.point.x <= 7 && Math.abs(rec.point.z - 12.7) <= Z_EPS) {
            sawAreaB = true;
            break;
        }
    }
    assert.ok(sawAreaA && sawAreaB, 'expected cuts in both areaA and areaB');
    assert.ok(sawSafeBetween, 'short transition (3 mm < shortCut) between distinct areas must retract to zSafe');

    // 6c: Direct check that forceUpAndOver short-circuits before shortcut/over-before-descend
    //     when deltaXY < shortCut and deltaZ < 0 (no low XY rapid at z=12.7 before retracting to zSafe).
    const shortSafeRecs = await runPrepare(ops => {
        ops.camOut(newPoint(0, 0, 12.7), 1);
        ops.setNextIsMove(true);
        ops.camOut(newPoint(2, 0, 10.7), 1);
    });
    const startIdx = shortSafeRecs.findIndex(r => r.point.x === 0 && Math.abs(r.point.z - 12.7) <= Z_EPS);
    const afterStart = shortSafeRecs.slice(startIdx + 1);
    assert.equal(afterStart[0].point.x, 0, 'setNextIsMove(true) must lift straight up before moving XY');
    assert.ok(Math.abs(afterStart[0].point.z - Z_SAFE) <= Z_EPS, 'setNextIsMove(true) must lift directly to zSafe');
    assert.equal(afterStart[1].point.x, 2, 'second move must traverse XY at zSafe');
    assert.ok(Math.abs(afterStart[1].point.z - Z_SAFE) <= Z_EPS, 'second move must stay at zSafe');
}

console.log('PASS: cam-stock-top-rapid-retract');

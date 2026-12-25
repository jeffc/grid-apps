// Run with: node --experimental-vm-modules test/cam-easedown-closed-loop.mjs
// Verifies camEaseDown rotates unclosed loop vertices before appending the closing
// vertex and before running detectArcs, eliminating mid-loop duplicates and uncut gaps (cam-19).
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
    move(d) { this.x += d.x || 0; this.y += d.y || 0; this.z += d.z || 0; return this; }
    distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); }
    distTo3D(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z); }
    inPolygon() { return false; }
}
const newPoint = (x = 0, y = 0, z = 0, a) => new Point(x, y, z, a);

let detectedInputs = [];
class Poly {
    constructor(pts = []) { this.points = pts; this.open = false; }
    isClosed() { return !this.open; }
    isOpen() { return this.open; }
    setOpenValue(v) { this.open = v; return this; }
    circularity() { return 0; }
    perimeter() { return 40; }
    first() { return this.points[0]; }
    clone() { return new Poly(this.points.map(p => p.clone())); }
    detectArcs() {
        detectedInputs.push(this.points.map(p => [p.x, p.y]));
        return this;
    }
    get length() { return this.points.length; }
}

const prepSrc = await readFile(new URL('../src/kiri/mode/cam/work/prepare.js', import.meta.url), 'utf8');
const prepMod = new vm.SourceTextModule(prepSrc);
let fakePrint;
globalThis.self = { kiri_worker: { current: {} } };
await prepMod.link(specifier => {
    const mocks = {
        '../../../../geo/paths.js': { tip2tipEmit: () => {}, poly2polyEmit: () => {} },
        '../../../../geo/point.js': { newPoint },
        '../../../../geo/polygon.js': { newPolygon: (pts) => new Poly(pts) },
        '../../../../geo/polygons.js': { polygons: { expand: () => [], union: p => p, flatten: p => p } },
        '../../../core/render.js': { render: { path: () => [] } },
        '../../../core/print.js': { newPrint: () => fakePrint },
        '../core/tool.js': {
            Tool: class {
                constructor(_s, id) { this.id = id; }
                fluteDiameter() { return 3; }
                getDiameter() { return 3; }
                getStepSize(f) { return 3 * (f ?? 1); }
                getNumber() { return 1; }
                getName() { return 'endmill'; }
                getType() { return 'endmill'; }
                hasTaper() { return false; }
                getID() { return this.id; }
            },
        },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await prepMod.evaluate();
const { cam_prepare } = prepMod.namespace;

async function runCase({ camArcEnabled }) {
    detectedInputs = [];
    fakePrint = {
        output: [],
        ready: async () => {},
        addOutput(layer, point, emit, speed, tool) {
            layer.push({ point: point?.clone(), emit, speed, tool });
            return point;
        },
    };
    // Closed 10x10 square; with zStart=20 (stockZClear=22) -> z=18? Actually start at z=20,
    // ramp at 45 deg (easeDzPerMm = 1) down to z=5 -> drops 15mm = 1.5 sides, ends at ii=2.
    const square = new Poly([
        newPoint(0, 0, 5),
        newPoint(10, 0, 5),
        newPoint(10, 10, 5),
        newPoint(0, 10, 5),
    ]);
    const settings = {
        stock: { x: 40, y: 40, z: 20, center: { x: 0, y: 0, z: 0 } },
        origin: { x: 0, y: 0, z: 0 },
        controller: {},
        device: { spindleMax: 10000 },
        process: {
            camZClearance: 2,
            camZTop: 0,
            camZAnchor: 'bottom',
            camFastFeed: 3000,
            camFastFeedZ: 500,
            camEaseAngle: 45,
            camEaseDown: true,
            camArcEnabled,
            camArcTolerance: 0.1,
            camArcResolution: 1,
            camOriginCenter: true,
            camOriginOffX: 0,
            camOriginOffY: 0,
            camOriginOffZ: 0,
            camStockIndexed: false,
            camStockOffset: false,
            camStockX: 40,
            camStockY: 40,
            camStockZ: 20,
            camFullEngage: 1,
        },
    };
    const widget = {
        id: 'w1',
        meta: {},
        isSynth: () => false,
        slices: [],
        track: { pos: { x: 0, y: 0, z: 0 }, top: 10, box: { w: 20, h: 20, d: 10 } },
        getBoundingBox: () => ({ min: { x: -10, y: -10, z: 0 }, max: { x: 10, y: 10, z: 10 }, dim: { x: 20, y: 20, z: 10 } }),
        camops: [{
            op: { type: 'outline', tool: 1, step: 0.4, rate: 500, plunge: 200 },
            weight: () => 1,
            type: () => 'outline',
            async prepare(ctx) {
                ctx.setTool(1, 500, 200);
                ctx.polyEmit(square);
            },
        }],
    };
    await cam_prepare([widget], settings, () => {});
    // Original polygon points array must remain unmutated (still 4 unique vertices)
    assert.equal(square.points.length, 4, 'polyEmit must not mutate poly.points');
    const cuts = fakePrint.output.flat().filter(r => r.point && r.emit === 1 && Math.abs(r.point.z - 5) < 1e-6);
    // Final full-depth cutting pass must have 5 points (4 unique + closing repeat of first)
    const fullPass = cuts.slice(-5).map(r => [r.point.x, r.point.y]);
    assert.deepEqual(fullPass[0], fullPass[4], 'closed loop must return to its start point with gapDist === 0');
    for (let i = 0; i < fullPass.length - 1; i++) {
        assert.notDeepEqual(fullPass[i], fullPass[i + 1], `unexpected duplicate consecutive vertex at index ${i}`);
    }
    if (camArcEnabled) {
        assert.equal(detectedInputs.length, 1, 'detectArcs must run once after ease-down rotation');
        assert.deepEqual(detectedInputs[0][0], detectedInputs[0][4], 'detectArcs must receive a closed rotated loop');
        for (let i = 0; i < 4; i++) {
            assert.notDeepEqual(detectedInputs[0][i], detectedInputs[0][i + 1], 'detectArcs input must have no mid-loop duplicate');
        }
    }
}

await runCase({ camArcEnabled: false });
await runCase({ camArcEnabled: true });

console.log('cam-easedown-closed-loop: PASS');

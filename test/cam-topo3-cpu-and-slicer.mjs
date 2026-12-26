// Run with: node --experimental-vm-modules test/cam-topo3-cpu-and-slicer.mjs
// Verifies slicer-topo honors 0 shard bounds (cam-27), Trace.push_point preserves smooth
// curves without slope drift (cam-49), and Topo.contour resolves when pcount === 0 (cam-50).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

class Point {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
}
class Poly {
    constructor() { this.points = []; this.open = false; }
    setOpen() { this.open = true; return this; }
    push(p) { this.points.push(p); return this; }
    get length() { return this.points.length; }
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

// cam-27: slicer-topo honors min=0 and max=0 shard boundaries
{
    const { Slicer } = await loadModule('../src/kiri/mode/cam/work/slicer-topo.js', {
        '../../../../geo/point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
        '../../../../geo/line.js': { newLine: () => ({}) },
        '../../../../geo/slicer.js': {
            checkOverUnderOn() {},
            makeZLine: () => ({}),
            removeDuplicateLines: l => l,
            intersectPoints: () => [],
        },
    });
    const verts = new Float32Array([
        0, 0, -20, 1, 0, -15, 0, 1, -10,
        0, 0, -10, 1, 0, -5, 0, 1, 0,
        0, 0, 0, 1, 0, 5, 0, 1, 10,
        0, 0, 10, 1, 0, 15, 0, 1, 20,
    ]);
    const s1 = new Slicer(0).setFromArray(verts, { min: -10, max: 0 });
    const s2 = new Slicer(0).setFromArray(verts, { min: 0, max: 10 });
    assert.equal(s1.min, -10);
    assert.equal(s1.max, 0);
    assert.equal(s1.points.length, 9, 'max=0 must exclude triangle [10, 20]');
    assert.equal(s1.points.some(point => point.z === 20), false, 's1 must omit z=20 vertex');
    assert.equal(s2.min, 0);
    assert.equal(s2.max, 10);
    assert.equal(s2.points.length, 9, 'min=0 must exclude triangle [-20, -10]');
    assert.equal(s2.points.some(point => point.z === -20), false, 's2 must omit z=-20 vertex');

    const pts = [];
    for (let i = 0; i < verts.length; i += 3) pts.push(new Point(verts[i], verts[i + 1], verts[i + 2]));
    const p1 = new Slicer(0).setFromPoints(pts, { min: -10, max: 0 });
    const p2 = new Slicer(0).setFromPoints(pts, { min: 0, max: 10 });
    assert.equal(p1.min, -10);
    assert.equal(p1.max, 0);
    assert.equal(p1.points.length, 9, 'setFromPoints max=0 must exclude triangle [10, 20]');
    assert.equal(p1.points.some(point => point.z === 20), false, 'p1 must omit z=20 vertex');
    assert.equal(p2.min, 0);
    assert.equal(p2.max, 10);
    assert.equal(p2.points.length, 9, 'setFromPoints min=0 must exclude triangle [-20, -10]');
    assert.equal(p2.points.some(point => point.z === -20), false, 'p2 must omit z=-20 vertex');
}

// cam-49 + cam-50: load topo3.js
const topo3Mod = await loadModule('../src/kiri/mode/cam/work/topo3.js', {
    '../../../core/codec.js': { codec: {} },
    '../../../../geo/point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
    '../../../../geo/polygon.js': { newPolygon: () => new Poly() },
    '../../../../geo/polygons.js': { polygons: {} },
    '../../../../geo/slicer.js': { sliceConnect: () => {} },
    '../../../core/slice.js': { newSlice: (z) => ({ z }) },
    '../core/tool.js': { Tool: class {} },
    './slicer-topo.js': { Slicer: class {} },
    './contour-radial.js': { generateRadialCPU: () => [], generateRadialGPU: async () => ({ slices: [], coastline: [] }) },
    './contour-holes.js': { capThroughHolesInGrid() {}, filterCurvesWithJoinDist: s => s, omitMatchingHoles: p => p },
    '../../../../geo/base.js': { util: { round: n => n } },
});

// cam-49: R=200 mm dome arc with flatness=0.002 stays close to true arc instead of collapsing into a 26.8 mm chord
{
    const trace = new topo3Mod.Trace({ toolAtZ: () => 0, zAtXY: () => 0 }, {
        stepsX: 1001, stepsY: 1, boundsX: 200, boundsY: 1,
        minX: 0, minY: 0, zMin: 0, resolution: 0.2,
        flatness: 0.002, maxangle: 90, curvesOnly: false,
        contourX: true, contourY: false, leave: 0, tabsOn: false,
    });
    trace.newslice();
    trace.newtrace();
    const R = 200;
    for (let i = 0; i <= 1000; i++) {
        const x = i * 0.2;
        const z = Math.sqrt(Math.max(0, R * R - x * x));
        trace.push_point(x, 0, z);
    }
    trace.end_poly();
    const outPts = trace.slice.flatMap(p => p.points);
    let maxChordErr = 0;
    let maxDxJump = 0;
    for (let i = 0; i < outPts.length - 1; i++) {
        const a = outPts[i], b = outPts[i + 1];
        const mx = (a.x + b.x) / 2;
        const mz = (a.z + b.z) / 2;
        maxDxJump = Math.max(maxDxJump, b.x - a.x);
        if (mx <= 190) {
            const trueZ = Math.sqrt(Math.max(0, R * R - mx * mx));
            maxChordErr = Math.max(maxChordErr, Math.abs(trueZ - mz));
        }
    }
    assert.ok(maxDxJump < 2, `expected short chord steps on R=200 dome, got ${maxDxJump}`);
    assert.ok(maxChordErr < 0.05, `expected small chord error for x<=190, got ${maxChordErr}`);
}

// cam-49: curvesOnly steep-angle split starts post-split polyline at newP without poisoning lastSlope
{
    const trace = new topo3Mod.Trace({ toolAtZ: () => 0, zAtXY: () => 0 }, {
        stepsX: 10, stepsY: 1, boundsX: 10, boundsY: 1,
        minX: 0, minY: 0, zMin: 0, resolution: 1,
        flatness: 0.01, maxangle: 45, curvesOnly: true,
        contourX: true, contourY: false, leave: 0, tabsOn: false,
    });
    trace.newslice();
    trace.newtrace();
    // Initial gentle climb (11.3 deg), then two steep steps (78.7 deg > 45 deg), then gentle climb again.
    // Without returning early after end_poly(), the first steep slope poisons lastSlope so the second steep
    // point is buffered as latent and emitted into the post-split polyline.
    trace.push_point(0, 0, 0.0);
    trace.push_point(1, 0, 0.2);
    trace.push_point(2, 0, 5.2);
    trace.push_point(3, 0, 10.2);
    trace.push_point(4, 0, 10.4);
    trace.push_point(5, 0, 10.6);
    trace.end_poly();

    assert.equal(trace.slice.length, 2, 'expected gentle segment before and after steep cliff');
    assert.deepEqual(
        trace.slice[0].points.map(point => [point.x, point.z]),
        [[0, 0.0], [1, 0.2]],
    );
    assert.deepEqual(
        trace.slice[1].points.map(point => [point.x, point.z]),
        [[3, 10.2], [4, 10.4], [5, 10.6]],
    );
}

// cam-50: Topo.contour resolves immediately when concurrent > 0 and no scanline intersects topo.box
{
    const previousThree = globalThis.THREE;
    const previousSelf = globalThis.self;
    globalThis.THREE = {
        Vector3: class { constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; } },
    };
    globalThis.self = {
        kiri_worker: {
            minions: { running: 4, broadcast() {}, queue() { throw new Error('no tasks should dispatch'); } },
        },
    };
    try {
        const topo = new topo3Mod.Topo();
        topo.trace = {
            init() {},
            cleanup() {},
            crossX_sync() { throw new Error('no sync scanlines should run'); },
            crossY_sync() { throw new Error('no sync scanlines should run'); },
        };
        const emptyBox = {
            min: { x: Infinity, y: Infinity },
            max: { x: -Infinity, y: -Infinity },
            clone() { return this; },
            expandByVector() { return this; },
        };
        let done = false;
        await topo.contour({
            stepsX: 10, stepsY: 10, boundsX: 10, boundsY: 10,
            minX: 0, minY: 0, maxX: 10, maxY: 10,
            zMin: 10, zBottom: 10, resolution: 1, toolStep: 1, partOff: 0,
            density: 1, flatness: 0.01, maxangle: 90, curvesOnly: false,
            contourX: true, contourY: false, leave: 0, gridDelta: 0,
            clipTo: [], clipTab: [], clipTabZ: 0, tabHeight: 0, newslices: [],
            box: emptyBox,
        }, () => {}).then(() => { done = true; });
        assert.equal(done, true, 'contour must resolve immediately when pcount === 0');
    } finally {
        if (previousThree === undefined) delete globalThis.THREE; else globalThis.THREE = previousThree;
        if (previousSelf === undefined) delete globalThis.self; else globalThis.self = previousSelf;
    }
}

console.log('cam-topo3-cpu-and-slicer: PASS');

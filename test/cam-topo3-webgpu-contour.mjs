// Run with: node --experimental-vm-modules test/cam-topo3-webgpu-contour.mjs
// Verifies WebGPU contour applies contour.leave to scanlines and coastline (cam-44),
// clamps off-part z=-1 samples when poly.length === 1 and zBottom === 0 (cam-45),
// clamps sub-epsilon negative samples (-0.0005) when contour.bottom is true and zBottom === 0,
// applies leave on the contourY XY-swap path, and converts world settings.stock.center to
// widget-local coordinates when building contour.clipto.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

class Point {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    clone() { return new Point(this.x, this.y, this.z); }
    swapXY() { const t = this.x; this.x = this.y; this.y = t; return this; }
    isEqual2D(o) { return this.x === o.x && this.y === o.y; }
}
class Poly {
    constructor(pts = []) { this.points = pts; this.open = false; }
    get length() { return this.points.length; }
    setOpen() { this.open = true; return this; }
    push(p) { this.points.push(p); return this; }
    first() { return this.points[0]; }
    last() { return this.points[this.points.length - 1]; }
    centerRectangle(center, dx, dy) {
        const hx = dx / 2;
        const hy = dy / 2;
        this.points = [
            new Point(center.x - hx, center.y - hy, center.z),
            new Point(center.x + hx, center.y - hy, center.z),
            new Point(center.x + hx, center.y + hy, center.z),
            new Point(center.x - hx, center.y + hy, center.z),
        ];
        return this;
    }
    fromArray(arr) {
        const pts = [];
        for (let i = 1; i < arr.length; i += 3) {
            pts.push(new Point(arr[i], arr[i + 1], arr[i + 2]));
        }
        this.points = pts;
        return this;
    }
}

globalThis.THREE = {
    Box3: class {
        constructor() { this.min = { x: 0, y: 0, z: 0 }; this.max = { x: 10, y: 10, z: 10 }; }
        clone() { return this; }
        expandByPoint() { return this; }
        expandByVector() { return this; }
    },
};

let activePathData = new Float32Array([5, -1, 5]);
let capturedLayers = {};

globalThis.self = {
    navigator: { gpu: {} },
    get_raster_gpu: async () => {
        const gpu = {
            mode: 'scan',
            async loadTool() {},
            async loadTerrain() {
                return { gridWidth: 3, positions: new Float32Array([5, 5, 5]) };
            },
            async generateToolpaths() {
                if (gpu.mode === 'tracing') {
                    return { paths: [[1, 2, 1, 10, 4, 2]] };
                }
                return {
                    numScanlines: 1,
                    pointsPerLine: activePathData.length,
                    pathData: activePathData,
                };
            },
            terminate() {},
        };
        return gpu;
    },
};

const src = await readFile(new URL('../src/kiri/mode/cam/work/topo3.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(src);
await mod.link(specifier => {
    const mocks = {
        '../../../core/codec.js': { codec: {} },
        '../../../../geo/point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
        '../../../../geo/polygon.js': { newPolygon: () => new Poly() },
        '../../../../geo/polygons.js': { polygons: { flatten: p => p, offset: p => p, expand: p => p, trimTo: (a, b) => [...a, ...b] } },
        '../../../../geo/slicer.js': { sliceConnect: () => {} },
        '../../../core/slice.js': {
            newSlice: (z) => ({
                z,
                output() {
                    let activeLayer = '';
                    return {
                        setLayer(name) { activeLayer = name; return this; },
                        addPolys(polys) { capturedLayers[activeLayer] = polys; return this; },
                    };
                },
            }),
        },
        '../core/tool.js': {
            Tool: class {
                hasTaper() { return false; }
                fluteDiameter() { return 2; }
                traceOffset() { return 1; }
                unitScale() { return 1; }
                generateProfile() { this.profile = [0, 0, 0]; return { profile: this.profile }; }
                get profileDim() { return { maxo: 1 }; }
            },
        },
        './slicer-topo.js': { Slicer: class {} },
        './contour-radial.js': { generateRadialCPU: () => [], generateRadialGPU: async () => ({ slices: [], coastline: [] }) },
        './contour-holes.js': { capThroughHolesInGrid() {}, filterCurvesWithJoinDist: s => s, omitMatchingHoles: p => p },
        '../../../../geo/base.js': { util: { round: n => n } },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await mod.evaluate();
const { generate } = mod.namespace;

const makeState = (overrides = {}) => ({
    widget: {
        id: 'w1',
        track: { pos: { x: 0, y: 0, z: 0 } },
        getBoundingBox: () => new THREE.Box3(),
        getGeoVertices: () => new Float32Array(),
        getTabVertices: () => [],
        ...(overrides.widget || {}),
    },
    settings: {
        controller: { webGPU: true, animesh: 100 },
        process: {},
        ...(overrides.settings || {}),
    },
    shadow: { base: [new Poly([new Point(0, 0, 0), new Point(10, 0, 0), new Point(10, 10, 0)])] },
    tabs: [],
    color: 0,
    zBottom: 0,
    workarea: { bottom_z: 0, top_z: 10 },
});

// 1. cam-45: bottom=false, leave=0, zBottom=0 -> no point in [5, -1, 5] may have z < 0
{
    activePathData = new Float32Array([5, -1, 5]);
    capturedLayers = {};
    let doneSlices;
    await generate({
        state: makeState(),
        contour: { axis: 'x', tool: 1, tolerance: 1, step: 0.5, leave: 0, bottom: false, inside: false, curves: false },
        onupdate() {},
        ondone(s) { doneSlices = s; },
    });
    const zs = doneSlices.flatMap(s => s.camLines.flatMap(p => p.points.map(pt => pt.z)));
    assert.ok(zs.length > 0, 'expected emitted GPU contour points');
    assert.ok(zs.every(z => z >= 0), `found unclamped point below 0: ${JSON.stringify(zs)}`);
}

// 2. cam-44: leave=2.0 raises both emitted scanline Zs and coastline Zs by +2.0
{
    activePathData = new Float32Array([5, -1, 5]);
    capturedLayers = {};
    let doneSlices;
    const topo = await generate({
        state: makeState(),
        contour: { axis: 'x', tool: 1, tolerance: 1, step: 0.5, leave: 2, bottom: false, inside: false, curves: false },
        onupdate() {},
        ondone(s) { doneSlices = s; },
    });
    const zs = doneSlices.flatMap(s => s.camLines.flatMap(p => p.points.map(pt => pt.z)));
    assert.ok(zs.every(z => z >= 2), `expected all scanline Zs >= 2 with leave=2, got ${JSON.stringify(zs)}`);
    assert.ok(zs.includes(7), `expected peak Z=7 (5 + leave=2), got ${JSON.stringify(zs)}`);
    assert.deepEqual(topo.coastline[0].points.map(p => p.z), [3, 4], 'coastline Zs must add leave=2');
}

// 3. cam-45: bottom=true, zBottom=0, leave=2.0 clamps sub-epsilon sample (-0.0005) to 0 before adding leave
{
    // -0.0005 is inside (-epsilon, 0) where epsilon=10e-4, so only the contour.bottom clamp catches it.
    activePathData = new Float32Array([5, -0.0005, 5]);
    capturedLayers = {};
    let doneSlices;
    await generate({
        state: makeState(),
        contour: { axis: 'x', tool: 1, tolerance: 1, step: 0.5, leave: 2, bottom: true, inside: false, curves: false },
        onupdate() {},
        ondone(s) { doneSlices = s; },
    });
    const zs = doneSlices.flatMap(s => s.camLines.flatMap(p => p.points.map(pt => pt.z)));
    assert.deepEqual(zs, [7, 2, 7], 'sub-epsilon negative Z must clamp to 0 before adding leave=2');
}

// 4. contourY XY-swap path preserves leave=2 on both coastline and scanlines
{
    activePathData = new Float32Array([5, 3, 5]);
    capturedLayers = {};
    let doneSlices;
    const topo = await generate({
        state: makeState(),
        contour: { axis: 'y', tool: 1, tolerance: 1, step: 0.5, leave: 2, bottom: true, inside: false, curves: false },
        onupdate() {},
        ondone(s) { doneSlices = s; },
    });
    const coastPts = topo.coastline[0].points;
    assert.deepEqual(coastPts.map(p => [p.x, p.y, p.z]), [[2, 1, 3], [4, 10, 4]], 'contourY coastline must swap XY and add leave');
    const scanZs = doneSlices.flatMap(s => s.camLines.flatMap(p => p.points.map(pt => pt.z)));
    assert.deepEqual(scanZs, [7, 5, 7], 'contourY scanlines must add leave=2');
}

// 5. contour.clipto converts world settings.stock.center into widget-local coords via widget.track.pos
{
    activePathData = new Float32Array([5, 5, 5]);
    capturedLayers = {};
    const state = makeState({
        widget: { track: { pos: { x: 40, y: -25 } } },
        settings: {
            controller: { webGPU: true, animesh: 100 },
            process: {},
            stock: { center: { x: 45, y: -20, z: 5 }, x: 20, y: 10 },
        },
    });
    await generate({
        state,
        contour: { axis: 'x', tool: 1, tolerance: 1, step: 0.5, leave: 0, bottom: false, inside: false, curves: false, clipto: true },
        onupdate() {},
        ondone() {},
    });
    const clipToPolys = capturedLayers['clip.to'];
    assert.ok(clipToPolys && clipToPolys.length === 2, 'clip.to must include shadow base and stock rectangle passed to trimTo');
    const stockRect = clipToPolys[1];
    const xs = stockRect.points.map(p => p.x);
    const ys = stockRect.points.map(p => p.y);
    const centerX = (Math.min(...xs) + Math.max(...xs)) / 2;
    const centerY = (Math.min(...ys) + Math.max(...ys)) / 2;
    assert.equal(centerX, 5, 'stock clip rectangle X center must be widget-local (45 - 40)');
    assert.equal(centerY, 5, 'stock clip rectangle Y center must be widget-local (-20 - (-25))');
    assert.equal(stockRect.points[0].z, 5, 'stock clip rectangle Z must preserve stock.center.z');
}

console.log('cam-topo3-webgpu-contour: PASS');

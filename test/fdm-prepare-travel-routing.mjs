// Run with: node --experimental-vm-modules test/fdm-prepare-travel-routing.mjs
// Verify spiral start zmax (fdm-04), outputFills linear distance units (fdm-29),
// routeAround per-call hit counts without mutating cached polygons (fdm-30),
// and pretract wipe frame matching using the previous slice offset (fdm-31).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

if (!Number.prototype.round) {
    Number.prototype.round = function (digits) {
        const scale = 10 ** (digits || 0);
        return Math.round(this * scale) / scale;
    };
}
if (!Object.clone) {
    Object.clone = obj => structuredClone(obj);
}

function makePoint(x, y, z = 0) {
    return {
        x, y, z,
        index: 0,
        del: false,
        clone() { return makePoint(this.x, this.y, this.z); },
        add(o) { return makePoint(this.x + (o.x || 0), this.y + (o.y || 0), this.z + (o.z || 0)); },
        sub(o) { return makePoint(this.x - (o.x || 0), this.y - (o.y || 0), this.z - (o.z || 0)); },
        distTo2D(o) { return Math.hypot(this.x - o.x, this.y - o.y); },
        distToSq2D(o) { return (this.x - o.x) ** 2 + (this.y - o.y) ** 2; },
        midPointTo(o) { return makePoint((this.x + o.x) / 2, (this.y + o.y) / 2, (this.z + o.z) / 2); },
        followTo(target, dist) {
            const total = this.distTo2D(target);
            if (!total) return this.clone();
            const frac = Math.min(1, dist / total);
            return makePoint(this.x + (target.x - this.x) * frac, this.y + (target.y - this.y) * frac, this.z);
        },
        inPolygon(poly) {
            return this.x >= poly.bounds.minx && this.x <= poly.bounds.maxx
                && this.y >= poly.bounds.miny && this.y <= poly.bounds.maxy;
        },
    };
}

function makeSquarePoly(minx, miny, maxx, maxy, z = 0.2) {
    const pts = [
        makePoint(minx, miny, z),
        makePoint(maxx, miny, z),
        makePoint(maxx, maxy, z),
        makePoint(minx, maxy, z),
    ];
    const poly = {
        points: pts,
        bounds: {
            minx, miny, maxx, maxy,
            center: () => makePoint((minx + maxx) / 2, (miny + maxy) / 2, z),
        },
        get length() { return this.points.length; },
        center() { return this.bounds.center(); },
        isClockwise() { return true; },
        innerShells() { return []; },
        findClosestPointTo(pt) { return { distance: pts[0].distTo2D(pt), point: pts[0] }; },
        forEachSegment(fn) {
            for (let i = 0; i < pts.length; i++) {
                fn(pts[i], pts[(i + 1) % pts.length]);
            }
        },
        clone() { return makeSquarePoly(minx, miny, maxx, maxy, z); },
        setZ(nz) { return makeSquarePoly(minx, miny, maxx, maxy, nz); },
        area() { return (maxx - minx) * (maxy - miny); },
    };
    // Match production Polygon vertices by attaching the owning polygon reference to each point.
    for (const pt of pts) {
        pt.poly = poly;
    }
    return poly;
}

// Compute exact 2D segment intersection matching the shape routeAround() reads from util.intersect.
function intersectSegments2D(p1, p2, s1, s2) {
    const dx1 = p2.x - p1.x;
    const dy1 = p2.y - p1.y;
    const dx2 = s2.x - s1.x;
    const dy2 = s2.y - s1.y;
    const denom = dx1 * dy2 - dy1 * dx2;
    if (Math.abs(denom) < 1e-9) {
        return null;
    }
    const t = ((s1.x - p1.x) * dy2 - (s1.y - p1.y) * dx2) / denom;
    const u = ((s1.x - p1.x) * dy1 - (s1.y - p1.y) * dx1) / denom;
    if (t < 0 || t > 1 || u < 0 || u > 1) {
        return null;
    }
    const ix = p1.x + t * dx1;
    const iy = p1.y + t * dy1;
    const ip = makePoint(ix, iy, p1.z);
    ip.dist = p1.distTo2D(ip);
    ip.key = `${ix.toFixed(3)}:${iy.toFixed(3)}`;
    ip.p1 = s1;
    ip.p2 = s2;
    return ip;
}

const source = await readFile(new URL('../src/kiri/mode/fdm/work/prepare.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);

let capturedPrint = null;
const startPointsSeen = [];
const addedOutputs = [];
const wipeCalls = [];
let intersectCall = 0;

function createPrint(settings) {
    capturedPrint = {
        settings,
        output: [],
        tools: {},
        async ready() {},
        setType() {},
        setWidget() {},
        addPrintPoints(src, dst) { dst.push(...src); },
        addOutput(layer, point, emit, rate, tool) {
            const rec = {
                point, emit, rate, tool,
                set_retract() { this.retract = true; return this; },
            };
            layer.push(rec);
            addedOutputs.push(rec);
            if (emit === null && rate === null) wipeCalls.push(point);
            return rec;
        },
        polyPrintPath(poly, startPoint, layer, opts = {}) {
            startPointsSeen.push(startPoint);
            if (opts.onfirst) opts.onfirst(poly.points[0], layer);
            const pt = poly.points[0].clone();
            this.addOutput(layer, pt, 1, opts.rate || 40, opts.tool || 0);
            pt.layer_time = 1;
            return pt;
        },
    };
    return capturedPrint;
}

const mocks = {
    './init-work.js': { FDM: {} },
    '../../../../geo/base.js': {
        base: { config: {}, key: { SEGINT: 'segint' } },
        util: {
            numOrDefault: (v, d) => v ?? d,
            orderClosest: (pts) => pts || [],
            intersect: (p1, p2, s1, s2) => {
                intersectCall++;
                return intersectSegments2D(p1, p2, s1, s2);
            },
        },
    },
    '../../../../geo/paths.js': { poly2polyEmit: (_p, s) => s, tip2tipEmit: (_p, s) => s },
    '../../../../geo/bounds.js': { newBounds: () => ({ minx: 0, miny: 0, maxx: 0, maxy: 0, merge() {} }) },
    '../../../../geo/point.js': { newPoint: makePoint, Point: class {} },
    '../../../../geo/polygon.js': { newPolygon: () => makeSquarePoly(-1, -1, 1, 1), Polygon: class {} },
    '../../../../geo/polygons.js': {
        polygons: { nest: p => p, setZ: p => p, union: p => p, expand: p => p, subtract() {}, offset: p => p, fill: () => [], outer: p => p },
        fillArea: () => [],
    },
    '../../../core/print.js': { newPrint: createPrint },
    '../../../core/slice.js': { newSlice: z => ({ z, tops: [] }) },
    '../../../core/widget.js': { newWidget: () => ({ slices: [] }) },
    '../../../core/render.js': { render: { path: () => ({}) } },
    '../core/params.js': { getRangeParameters: p => p },
};

await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await module.evaluate();

const { fdm_prepare } = module.namespace;

// Test 1: fdm-04 spiral start populates print.zmax and emits finite startPoints.
startPointsSeen.length = 0;
globalThis.self = { kiri_worker: { current: {} } };
const sq = makeSquarePoly(-10, -10, 10, 10, 1.0);
const sliceA = {
    z: 1.0, index: 0, height: 0.2, extruder: 0,
    tops: [{ poly: sq, shells: [sq], fill_lines: [], fill_sparse: [], thin_fill: [], simple: sq, innerShells: () => [] }],
    findClosestPointTo: () => ({ distance: 1, point: makePoint(0, 0, 1.0) }),
    topPolys: () => [sq], topShells: () => [sq], topInfill: () => [], topSimples: () => [sq], topPolysFlat: () => [], topRouteFlat: () => [],
};
const sliceB = {
    z: 2.0, index: 1, height: 0.2, extruder: 0,
    tops: [{ poly: sq, shells: [sq], fill_lines: [], fill_sparse: [], thin_fill: [], simple: sq, innerShells: () => [] }],
    findClosestPointTo: () => ({ distance: 1, point: makePoint(0, 0, 2.0) }),
    topPolys: () => [sq], topShells: () => [sq], topInfill: () => [], topSimples: () => [sq], topPolysFlat: () => [], topRouteFlat: () => [],
};
await fdm_prepare([{
    id: 'w1', mesh: {}, group: [], anno: { extruder: 0 },
    track: { ignore: false, pos: { x: 25, y: 0, z: 0 }, box: { w: 20, h: 20, d: 2 } },
    meta: { disabled: false }, slices: [sliceA, sliceB],
}], {
    device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.4 }] },
    controller: { lineType: 'line' },
    bounds: { min: { x: 15, y: -10, z: 0 }, max: { x: 35, y: 10, z: 2 } },
    process: {
        sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60, outputSeekrate: 100,
        sliceLayerStart: 'spiral', outputRetractWipe: 2, outputPurgeTower: 0, sliceSupportType: 'disabled',
        sliceSupportNozzle: 0, outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
    },
}, () => {});
assert.equal(capturedPrint.zmax, 2.0);
assert.ok(startPointsSeen.length >= 2);
for (const p of startPointsSeen) {
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `non-finite spiral start point: ${JSON.stringify(p)}`);
}

// Test 2: fdm-29 execute outputFills() with linear distances where distToSq2D crosses thresholds.
// With extNozzle = 0.6: retractDist = 3.0 and thinWall = 1.05.
// Move (5,0) -> (5,2): distTo2D = 2.0 <= 3.0 (no retract), distToSq2D = 4.0 > 3.0 (false retract).
// Segment (0,2.4) -> (0,3.43): dist = 0.4 <= 1.05 and len = 1.03 <= 1.05 (midpoint collapse), len^2 = 1.0609 > 1.05.
addedOutputs.length = 0;
const fillPoly = makeSquarePoly(-10, -10, 10, 10, 0.2);
const seg0a = Object.assign(makePoint(0, 0, 0.2), { index: 0 });
const seg0b = Object.assign(makePoint(5, 0, 0.2), { index: 0 });
const seg1a = Object.assign(makePoint(5, 2, 0.2), { index: 1 });
const seg1b = Object.assign(makePoint(0, 2, 0.2), { index: 1 });
const seg2a = Object.assign(makePoint(0, 2.4, 0.2), { index: 2 });
const seg2b = Object.assign(makePoint(0, 3.43, 0.2), { index: 2 });
const fillWidget = {
    id: 'wfill', mesh: {}, group: [], anno: { extruder: 0 },
    track: { ignore: false, pos: { x: 0, y: 0, z: 0 }, box: { w: 20, h: 20, d: 0.2 } },
    meta: { disabled: false },
    slices: [{
        z: 0.2, index: 0, height: 0.2, extruder: 0,
        tops: [{ poly: fillPoly, shells: [], fill_lines: [seg0a, seg0b, seg1a, seg1b, seg2a, seg2b], fill_sparse: [], thin_fill: [], simple: fillPoly, innerShells: () => [] }],
        findClosestPointTo: () => ({ distance: 0, point: makePoint(0, 0, 0.2) }),
        topPolys: () => [fillPoly], topShells: () => [], topInfill: () => [], topSimples: () => [fillPoly], topPolysFlat: () => [], topRouteFlat: () => [],
    }],
};
await fdm_prepare([fillWidget], {
    device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.6 }] },
    controller: { lineType: 'line' },
    bounds: { min: { x: -10, y: -10, z: 0 }, max: { x: 10, y: 10, z: 0.2 } },
    process: {
        sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60, outputSeekrate: 100,
        outputRetractWipe: 0, outputRetractDist: 1, zHopDistance: 0.4, outputFillMult: 1,
        outputPurgeTower: 0, sliceSupportType: 'disabled', sliceSupportNozzle: 0,
        outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
    },
}, () => {});
const seg0EndRec = addedOutputs.find(rec => rec.point.x === 5 && rec.point.y === 0 && rec.emit);
assert.ok(seg0EndRec, 'expected output at end of first fill segment (5,0)');
assert.equal(seg0EndRec.retract, undefined, '2.0 mm gap must not trigger retract when retractDist is 3.0');
const collapsedRec = addedOutputs.find(rec => Math.abs(rec.point.x - 0) < 1e-6 && Math.abs(rec.point.y - 2.915) < 1e-3 && rec.emit);
assert.ok(collapsedRec, '1.03 mm segment within thinWall (1.05 mm) must collapse to its midpoint');

// Test 3: fdm-30 execute routeAround() twice across a cached polygon with poly-linked vertices.
// Route order under near=true: r0 (0,-3)->(0,-5), r1 (0,3)->(0,5) [crossing #1], r2 (4,5)->(4,3), r3 (4,-3)->(4,-5) [crossing #2].
// Both crossings span 4 mm across routePoly (> retractDist 3.0), so both must route around without retracting.
addedOutputs.length = 0;
intersectCall = 0;
const routePoly = makeSquarePoly(-10, -2, 10, 2, 0.2);
// Use 1-based line indices because outputFills() treats startPoint.index === 0 as unset.
const r0a = Object.assign(makePoint(0, -3, 0.2), { index: 1 });
const r0b = Object.assign(makePoint(0, -5, 0.2), { index: 1 });
const r1a = Object.assign(makePoint(0, 3, 0.2), { index: 2 });
const r1b = Object.assign(makePoint(0, 5, 0.2), { index: 2 });
const r2a = Object.assign(makePoint(4, 5, 0.2), { index: 3 });
const r2b = Object.assign(makePoint(4, 3, 0.2), { index: 3 });
const r3a = Object.assign(makePoint(4, -3, 0.2), { index: 4 });
const r3b = Object.assign(makePoint(4, -5, 0.2), { index: 4 });
const routeWidget = {
    id: 'wroute', mesh: {}, group: [], anno: { extruder: 0 },
    track: { ignore: false, pos: { x: 0, y: 0, z: 0 }, box: { w: 20, h: 12, d: 0.2 } },
    meta: { disabled: false },
    slices: [{
        z: 0.2, index: 0, height: 0.2, extruder: 0,
        tops: [{ poly: routePoly, shells: [], fill_lines: [r0a, r0b, r1a, r1b, r2a, r2b, r3a, r3b], fill_sparse: [], thin_fill: [], simple: routePoly, innerShells: () => [] }],
        findClosestPointTo: () => ({ distance: 0, point: makePoint(0, -3, 0.2) }),
        topPolys: () => [routePoly], topShells: () => [], topInfill: () => [], topSimples: () => [routePoly],
        topPolysFlat: () => [routePoly], topRouteFlat: () => [routePoly],
    }],
};
await fdm_prepare([routeWidget], {
    device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.6 }] },
    controller: { lineType: 'line' },
    bounds: { min: { x: -10, y: -5, z: 0 }, max: { x: 10, y: 5, z: 0.2 } },
    process: {
        sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60, outputSeekrate: 100,
        outputRetractWipe: 0, outputRetractDist: 1, outputAvoidGaps: true, zHopDistance: 0, outputFillMult: 1,
        outputPurgeTower: 0, sliceSupportType: 'disabled', sliceSupportNozzle: 0,
        outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
    },
}, () => {});
assert.ok(intersectCall >= 8, `expected real segment intersections across both crossings, got ${intersectCall}`);
assert.equal(routePoly.hits, undefined, 'cached polygon hits property must not be mutated');
const crossingStarts = addedOutputs.filter(rec =>
    ((rec.point.x === 0 && rec.point.y === -5) || (rec.point.x === 4 && rec.point.y === 3)) && rec.emit
);
assert.equal(crossingStarts.length, 2, 'expected both fill-gap departure points');
for (const rec of crossingStarts) {
    assert.equal(rec.retract, undefined, `routeAround must avoid retract at (${rec.point.x},${rec.point.y})`);
}
const routeAroundCorners = addedOutputs.filter(rec => rec.emit === 0 && Math.abs(rec.point.x) === 10 && Math.abs(rec.point.y) === 2);
assert.ok(routeAroundCorners.length >= 4, `expected both crossings to emit route-around perimeter corners, got ${routeAroundCorners.length}`);

// Test 4: fdm-31 pretract wipe compares in lastPoly's local frame using X, Y, and Z offsets.
const prevPoly = makeSquarePoly(-10, -10, 10, 10, 0.2);
const nextPoly = makeSquarePoly(-10, -10, 10, 10, 0.2);
const wLeft = {
    id: 'wl', mesh: {}, group: [], anno: { extruder: 0 },
    track: { ignore: false, pos: { x: -25, y: 15, z: 0.4 }, box: { w: 20, h: 20, d: 1 } },
    meta: { disabled: false },
    slices: [{
        z: 0.2, index: 0, height: 0.2, extruder: 0,
        tops: [{ poly: prevPoly, shells: [prevPoly], fill_lines: [], fill_sparse: [], thin_fill: [], simple: prevPoly, innerShells: () => [] }],
        findClosestPointTo: () => ({ distance: 1, point: makePoint(-25, 15, 0.6) }),
        topPolys: () => [prevPoly], topShells: () => [prevPoly], topInfill: () => [], topSimples: () => [prevPoly], topPolysFlat: () => [], topRouteFlat: () => [],
    }],
};
const wRight = {
    id: 'wr', mesh: {}, group: [], anno: { extruder: 0 },
    track: { ignore: false, pos: { x: 25, y: -10, z: 0.2 }, box: { w: 20, h: 20, d: 1 } },
    meta: { disabled: false },
    slices: [{
        z: 0.4, index: 1, height: 0.2, extruder: 0,
        tops: [{ poly: nextPoly, shells: [nextPoly], fill_lines: [], fill_sparse: [], thin_fill: [], simple: nextPoly, innerShells: () => [] }],
        findClosestPointTo: () => ({ distance: 50, point: makePoint(25, -10, 0.6) }),
        topPolys: () => [nextPoly], topShells: () => [nextPoly], topInfill: () => [], topSimples: () => [nextPoly], topPolysFlat: () => [nextPoly], topRouteFlat: () => [],
    }],
};
wipeCalls.length = 0;
await fdm_prepare([wLeft, wRight], {
    device: { bedBelt: false, bedWidth: 200, bedDepth: 200, extruders: [{ extNozzle: 0.4 }] },
    controller: { lineType: 'line' },
    bounds: { min: { x: -35, y: -20, z: 0 }, max: { x: 35, y: 25, z: 1 } },
    process: {
        sliceHeight: 0.2, firstSliceHeight: 0.2, firstLayerRate: 20, outputFeedrate: 60, outputSeekrate: 100,
        outputRetractWipe: 2, outputRetractDist: 1, outputPurgeTower: 0, sliceSupportType: 'disabled',
        sliceSupportNozzle: 0, outputRaft: false, outputBrimCount: 0, outputDraftShield: false, ranges: [],
    },
}, () => {});
assert.ok(wipeCalls.length >= 1, 'expected pretract wipe point on offset widget');
assert.ok(wipeCalls[0].x >= -35 && wipeCalls[0].x <= -15, `expected wipe inside left widget X [-35,-15], got x=${wipeCalls[0].x}`);
assert.ok(wipeCalls[0].x > -35, `expected wipe to move inward toward x=-25, got x=${wipeCalls[0].x}`);
assert.ok(wipeCalls[0].y >= 5 && wipeCalls[0].y <= 25, `expected wipe inside left widget Y [5,25], got y=${wipeCalls[0].y}`);
assert.ok(wipeCalls[0].y > 5, `expected wipe to move inward toward y=15, got y=${wipeCalls[0].y}`);
assert.ok(Math.abs(wipeCalls[0].z - 0.2) < 1e-6, `expected wipe Z to preserve local slice Z 0.2, got z=${wipeCalls[0].z}`);
assert.equal(prevPoly.hits, undefined, 'cached polygon hits property must not be mutated');

console.log('fdm-prepare-travel-routing: all checks passed');

// Run with: node --experimental-vm-modules test/fdm-thin-wall.mjs
// Verify basic thin-wall angleDiff (fdm-16), adaptive thin-wall trace close guard (fdm-17),
// and centers() keeping short open centerlines open (fdm-37).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.THREE = {
    Vector3: class Vector3 {
        constructor(x = 0, y = 0, z = 0) {
            this.x = x;
            this.y = y;
            this.z = z;
        }
    }
};
globalThis.self = globalThis;

globalThis.ClipperLib = {
    JoinType: { jtRound: 1 },
};

const { base } = await import('../src/geo/base.js');
const { Point, newPoint } = await import('../src/geo/point.js');
const { Slope, newSlope } = await import('../src/geo/slope.js');
const { Polygon, newPolygon } = await import('../src/geo/polygon.js');

// fdm-16: opposing parallel walls (~175-180 deg apart) yield |angleDiff| >= 160 when sign=false,
// whereas sign=true returns negative values (-180..-160) that fail `diff < deltaBig`.
const s0 = newSlope(null, null, 1, 0);
const s1 = newSlope(null, null, -1, -0.05);
assert.ok(s0.angleDiff(s1, true) < 0, 'signed angleDiff wraps negative for opposing slightly tilted walls');
assert.ok(s0.angleDiff(s1, false) >= 160, 'unsigned angleDiff reports opposing wall delta >= 160 deg');

// Build a thin slightly tapered CCW wall (~0.3mm wide) so opposite edges have signed angleDiff ~ -178 deg.
const wallPoly = newPolygon().addPoints([
    newPoint(0, 0, 0.2),
    newPoint(10, 0, 0.2),
    newPoint(10, 0.25, 0.2),
    newPoint(0, 0.35, 0.2),
]);

// Mutable hook so adaptive thin-wall tests can supply controlled medial axis segments.
let mockMedialAxis = [];
// post.js imports ext/jspoly.js for its global JSPoly side effect.
globalThis.JSPoly = {
    construct_medial_axis: () => mockMedialAxis,
};
let mockOffsetFn = (polys, dists, opt) => {
    if (opt && opt.call) {
        opt.outs.push(...polys);
        opt.call(polys, 0);
    }
    return polys;
};

const postSrc = await readFile(new URL('../src/kiri/mode/fdm/work/post.js', import.meta.url), 'utf8');
const postMod = new vm.SourceTextModule(postSrc);
await postMod.link(specifier => {
    const mocks = {
        '../../../../ext/jspoly.js': {},
        '../../../../geo/base.js': { base },
        '../../../../geo/polygon.js': { newPolygon, Polygon },
        '../../../../geo/polygons.js': {
            polygons: {
                flatten: (arr, out = []) => {
                    for (const poly of arr) {
                        out.push(poly);
                        if (poly.inner) {
                            for (const innerPoly of poly.inner) out.push(innerPoly);
                        }
                    }
                    return out;
                },
                nest: arr => arr,
                renest: arr => arr,
                setZ: (arr, z) => {
                    for (const poly of arr) {
                        if (poly && typeof poly.setZ === 'function') poly.setZ(z);
                    }
                    return arr;
                },
                subtract: (setA) => setA,
                offset: (polys, dists, opt) => mockOffsetFn(polys, dists, opt),
            },
            fillArea: () => [],
        },
        '../core/params.js': { getRangeParameters: p => p },
        '../../../../geo/slicer.js': { slicer: { slicePost: {} } },
        '../../../../geo/point.js': { Point },
        '../../../../geo/slope.js': { Slope },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected post.js import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await postMod.evaluate();

const { layerProcessTop } = postMod.namespace;
const top = { poly: wallPoly };
layerProcessTop(0.2, top, 1, 0.4, 0.4, 0.4, { thinType: 'basic' });
assert.ok(
    top.shells.length > 0 && top.shells.some(p => p.points.some(pt => pt.moved !== undefined)),
    'basic thin-wall detection must merge opposing slightly tapered walls'
);

// fdm-17: execute adaptive thin-wall trace_noodle() across three jump cases:
// (a) multi-point trace with endpoints within maxR closes on jump,
// (b) single-point trace popped empty on jump does not throw or push undefined,
// (c) multi-point trace with endpoints farther than maxR stays open on jump.
// Use offsetN=1.0, count=1 => midR=0.5, minR=0.375, maxR=0.75, dstep=0.09375, noodleWidth=1.0.
function runAdaptiveCase(medialSegments, polyWidth = 0.6, polyHeight = 2.0) {
    const scale = 1000;
    const rectPoly = newPolygon().addPoints([
        newPoint(0, 0, 0.2),
        newPoint(polyWidth, 0, 0.2),
        newPoint(polyWidth, polyHeight, 0.2),
        newPoint(0, polyHeight, 0.2),
    ]);
    rectPoly.depth = 0;
    rectPoly.noodle = () => ({ noodle: [rectPoly], remain: [] });
    mockMedialAxis = medialSegments.map(([x0, y0, x1, y1]) => ({
        point0: { x: x0 * scale, y: y0 * scale, radius: 0.4 * scale },
        point1: { x: x1 * scale, y: y1 * scale, radius: 0.4 * scale },
    }));
    mockOffsetFn = (polys) => polys;
    const adaptiveTop = { poly: rectPoly };
    layerProcessTop(0.2, adaptiveTop, 1, 1.0, 1.0, 0, { thinType: 'adaptive' });
    return adaptiveTop.thin_wall;
}

// Case (a): polyWidth=0.8 with minR=0.375 splits bottom edge into two segments (0..0.4, 0.4..0.8),
// giving hits at (0.2, 0.4) and (0.6, 0.4) (dist=0.4 <= maxR=0.75). Top edge jumps to y=1.6 (dist=1.2 > maxR).
// First trace must close by repeating trace[0].
const closedJumpTraces = runAdaptiveCase([
    [0.0, 0.4, 0.8, 0.4],
    [0.0, 1.6, 0.8, 1.6],
], 0.8, 2.0);
assert.equal(closedJumpTraces.length, 2, 'expected two traces split by jump');
assert.equal(closedJumpTraces[0].length, 3, 'closeable trace must append trace[0] after pop');
assert.equal(closedJumpTraces[0][2], closedJumpTraces[0][0], 'closed trace end must reference trace[0]');

// Case (b): bottom edge gets only one hit (0.0..0.25), leaving a single-element trace [P0] after jump pop.
// pointDist(ltpo, trace[0]) is 0 <= maxR, so the fixed guard closes it to [P0, P0] with valid points.
const singleHitJumpTraces = runAdaptiveCase([
    [0.0, 0.4, 0.25, 0.4],
    [0.0, 1.6, 0.8, 1.6],
], 0.8, 2.0);
assert.equal(singleHitJumpTraces.length, 2, 'expected split traces for single-hit jump case');
assert.equal(singleHitJumpTraces[0].length, 2, 'single-hit trace closes to [P0, P0] on jump');
assert.equal(singleHitJumpTraces[0][1], singleHitJumpTraces[0][0], 'single-hit trace closes to itself');
assert.ok(
    singleHitJumpTraces[1].every(point => point && Number.isFinite(point.x) && Number.isFinite(point.y)),
    'subsequent trace after single-hit jump must contain only valid points'
);

// Case (c): bottom edge spans 1.6mm (4 segments of 0.4mm), so endpoints are 1.2mm apart (> maxR=0.75).
// First trace must stay open on jump.
const openJumpTraces = runAdaptiveCase([
    [0.0, 0.4, 1.6, 0.4],
    [0.0, 1.6, 1.6, 1.6],
], 1.6, 2.0);
assert.equal(openJumpTraces.length, 2, 'expected two traces for wide open jump case');
assert.notEqual(
    openJumpTraces[0][openJumpTraces[0].length - 1],
    openJumpTraces[0][0],
    'trace with endpoint gap exceeding maxR must remain open'
);

// fdm-37: short open thin wall stays open when endpoint gap > 0.01 (even if <= max=1.6).
const thin = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 0.5, 1.0);
const openCenters = thin.centers(0.2, 0, 0.3, 1.6);
assert.equal(openCenters.length, 1, 'expected one centerline for 0.5x1.0 rectangle');
assert.equal(openCenters[0].open, true, 'short open centerline must remain open');

// fdm-37: closed loop centerline with >2 points and endpoint gap <= 0.01mm must close.
const outerRing = newPolygon().centerCircle({ x: 0, y: 0, z: 0 }, 1.0, 64);
const innerRing = newPolygon().centerCircle({ x: 0, y: 0, z: 0 }, 0.9, 64);
outerRing.addInner(innerRing);
const ringCenters = outerRing.centers(0.004, 0, 0.05, 0.3, { mindist: 0.04 });
const closedLoops = ringCenters.filter(poly => !poly.open);
assert.ok(closedLoops.length > 0, 'expected at least one closed centerline for thin circular ring');
assert.ok(
    closedLoops.every(poly => poly.length > 2 && poly.last().distTo2D(poly.first()) <= 0.01),
    'every closed centerline must have >2 points and endpoints within 0.01mm'
);

console.log('fdm-thin-wall: all checks passed');

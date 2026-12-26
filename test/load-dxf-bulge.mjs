// Run with: node --experimental-vm-modules test/load-dxf-bulge.mjs
// Verify DXF LWPOLYLINE and POLYLINE bulge (code 42) arc expansion, reflex arcs,
// Z interpolation, and stitched open-polyline reversal (load-09).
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

const { parse } = await import('../src/load/dxf.js');

// Case 1: 2-vertex closed LWPOLYLINE circle with bulge=1 centered at (5,0), radius=5.
// Verify both the first segment (lower semicircle) and wrap-around segment (upper semicircle).
const circleDxf = `0\nSECTION\n2\nENTITIES\n0\nLWPOLYLINE\n70\n1\n10\n0\n20\n0\n42\n1\n10\n10\n20\n0\n42\n1\n0\nENDSEC\n0\nEOF\n`;
const [circle] = parse(circleDxf, { flat: true, segmentSize: 1 });
assert.equal(circle.open, false, 'closed bulged LWPOLYLINE circle must stay closed');
assert.ok(circle.points.length > 20, `expected smooth circle, got ${circle.points.length} pts`);
let minY = Infinity;
let maxY = -Infinity;
let minX = Infinity;
let maxX = -Infinity;
for (const p of circle.points) {
    const r = Math.hypot(p.x - 5, p.y);
    assert.ok(Math.abs(r - 5) < 1e-5, `point (${p.x}, ${p.y}) deviates from radius 5 (r=${r})`);
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
}
assert.ok(minY < -4.5, `expected lower semicircle points (minY < -4.5), got ${minY}`);
assert.ok(maxY > 4.5, `expected upper semicircle points (maxY > 4.5), got ${maxY}`);
assert.ok(minX < 0.5 && maxX > 9.5, `expected horizontal span [0..10], got [${minX}..${maxX}]`);

// Case 2: CCW and CW quarter-arcs via POLYLINE VERTEX code 42 and LWPOLYLINE code 42.
const b = Math.tan(Math.PI / 8); // +0.41421356
const ccwDxf = `0\nSECTION\n2\nENTITIES\n0\nPOLYLINE\n70\n0\n0\nVERTEX\n10\n0\n20\n0\n42\n${b}\n0\nVERTEX\n10\n10\n20\n10\n0\nSEQEND\n0\nENDSEC\n0\nEOF\n`;
const [ccw] = parse(ccwDxf, { flat: true, segmentSize: 1 });
assert.equal(ccw.open, true);
assert.ok(ccw.points.length > 5);
// CCW quarter-arc from (0,0) to (10,10) has center (0,10) and bows through x > y.
const ccwMid = ccw.points[Math.floor(ccw.points.length / 2)];
assert.ok(ccwMid.x > ccwMid.y, `expected CCW arc to bow right/down, got (${ccwMid.x}, ${ccwMid.y})`);
for (const p of ccw.points) {
    assert.ok(Math.abs(Math.hypot(p.x - 0, p.y - 10) - 10) < 1e-4);
}

const cwDxf = `0\nSECTION\n2\nENTITIES\n0\nLWPOLYLINE\n70\n0\n10\n0\n20\n0\n42\n${-b}\n10\n10\n20\n10\n0\nENDSEC\n0\nEOF\n`;
const [cw] = parse(cwDxf, { flat: true, segmentSize: 1 });
assert.equal(cw.open, true);
const cwMid = cw.points[Math.floor(cw.points.length / 2)];
assert.ok(cwMid.y > cwMid.x, `expected CW arc to bow left/up, got (${cwMid.x}, ${cwMid.y})`);
for (const p of cw.points) {
    assert.ok(Math.abs(Math.hypot(p.x - 10, p.y - 0) - 10) < 1e-4);
}

// Case 3: Reflex arcs (|bulge| > 1) on chord (0,0) -> (10,0).
// bulge = +2 has center (5, -3.75), radius 6.25, and sweeps CCW past (5, -10).
const posReflexDxf = `0\nSECTION\n2\nENTITIES\n0\nLWPOLYLINE\n70\n0\n10\n0\n20\n0\n42\n2\n10\n10\n20\n0\n0\nENDSEC\n0\nEOF\n`;
const [posReflex] = parse(posReflexDxf, { flat: true, segmentSize: 1 });
assert.ok(posReflex.points.length > 20, `expected smooth reflex arc, got ${posReflex.points.length} pts`);
let posReflexMinY = Infinity;
for (const p of posReflex.points) {
    assert.ok(Math.abs(Math.hypot(p.x - 5, p.y + 3.75) - 6.25) < 1e-4);
    if (p.y < posReflexMinY) posReflexMinY = p.y;
}
assert.ok(posReflexMinY < -9.5, `expected CCW reflex arc past y=-10, got minY=${posReflexMinY}`);

// bulge = -2 mirrors across the chord: center (5, 3.75), radius 6.25, sweeps CW past (5, 10).
const negReflexDxf = `0\nSECTION\n2\nENTITIES\n0\nLWPOLYLINE\n70\n0\n10\n0\n20\n0\n42\n-2\n10\n10\n20\n0\n0\nENDSEC\n0\nEOF\n`;
const [negReflex] = parse(negReflexDxf, { flat: true, segmentSize: 1 });
let negReflexMaxY = -Infinity;
for (const p of negReflex.points) {
    assert.ok(Math.abs(Math.hypot(p.x - 5, p.y - 3.75) - 6.25) < 1e-4);
    if (p.y > negReflexMaxY) negReflexMaxY = p.y;
}
assert.ok(negReflexMaxY > 9.5, `expected CW reflex arc past y=10, got maxY=${negReflexMaxY}`);

// Case 4: Linear Z interpolation along a 3D POLYLINE bulge arc from z=0 to z=10.
// Polygon.clean() runs 2D Clipper and flattens Z to points[0].z, so run the real
// dxf.js module with a Z-preserving Polygon shim to verify expandBulgePoints() Z output.
const dxfSource = await readFile(new URL('../src/load/dxf.js', import.meta.url), 'utf8');
const zModule = new vm.SourceTextModule(dxfSource);
await zModule.link(specifier => {
    const mocks = {
        '../geo/polygon.js': {
            newPolygon: () => ({
                points: [],
                open: false,
                addPoints(list) { this.points.push(...list); return this; },
                clean() { return this; },
                setOpen(val = true) { this.open = val; return this; },
                appearsClosed() { return false; },
                isEquivalent() { return false; },
            }),
        },
        '../geo/point.js': { newPoint: (x, y, z = 0) => ({ x, y, z }) },
        '../geo/polygons.js': { polygons: { nest: polys => polys } },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await zModule.evaluate();
const zArcDxf = `0\nSECTION\n2\nENTITIES\n0\nPOLYLINE\n70\n0\n0\nVERTEX\n10\n0\n20\n0\n30\n0\n42\n1\n0\nVERTEX\n10\n10\n20\n0\n30\n10\n0\nSEQEND\n0\nENDSEC\n0\nEOF\n`;
const [zArc] = zModule.namespace.parse(zArcDxf, { flat: true, segmentSize: 1 });
assert.ok(zArc.points.length > 10);
assert.ok(Math.abs(zArc.points[0].z - 0) < 1e-6);
assert.ok(Math.abs(zArc.points[zArc.points.length - 1].z - 10) < 1e-6);
const zMid = zArc.points[Math.floor(zArc.points.length / 2)];
assert.ok(Math.abs(zMid.z - 5) < 0.75, `expected midpoint z near 5, got ${zMid.z}`);
for (let i = 1; i < zArc.points.length; i++) {
    assert.ok(zArc.points[i].z >= zArc.points[i - 1].z - 1e-9, 'z must increase monotonically along arc');
    assert.ok(Math.abs(Math.hypot(zArc.points[i].x - 5, zArc.points[i].y) - 5) < 1e-4);
}

// Case 5: Stitch an open multi-bulge LWPOLYLINE in reverse order so reverseEntity()
// must relocate and negate each segment bulge and convertEntityToPoints() expands them.
// Initial LINE ends at (0,10), matching the LWPOLYLINE's end vertex (0,10):
//   seg 0: (10,0) -> (10,10) with bulge +1 (CCW semicircle centered at (10,5), bows right to (15,5))
//   seg 1: (10,10) -> (0,10) with bulge -0.5 (CW arc centered at (5,13.75), r=6.25, dips down to (5,7.5))
const reversedStitchDxf = [
    0, 'SECTION', 2, 'ENTITIES',
    0, 'LINE', 10, 0, 20, 0, 30, 0, 11, 0, 21, 10, 31, 0,
    0, 'LWPOLYLINE', 70, 0,
    10, 10, 20, 0, 42, 1,
    10, 10, 20, 10, 42, -0.5,
    10, 0, 20, 10,
    0, 'LINE', 10, 10, 20, 0, 30, 0, 11, 0, 21, 0, 31, 0,
    0, 'ENDSEC', 0, 'EOF',
].join('\n');
const reversedStitched = parse(reversedStitchDxf, { flat: true, soup: false, segmentSize: 1 });
assert.equal(reversedStitched.length, 1, `expected 1 stitched loop, got ${reversedStitched.length}`);
assert.equal(reversedStitched[0].open, false, 'reversed bulged stitched loop must be closed');
const revPts = reversedStitched[0].points;
assert.ok(revPts.length > 25, `expected expanded arcs in stitched loop, got ${revPts.length} pts`);
assert.ok(revPts.some(p => p.x > 14.5 && Math.abs(p.y - 5) < 1), 'missing outward right bulge near (15,5)');
assert.ok(revPts.some(p => Math.abs(p.x - 5) < 1 && p.y < 7.8 && p.y > 7.2), 'missing inward top bulge near (5,7.5)');
for (const p of revPts) {
    if (p.x > 10.1) {
        assert.ok(Math.abs(Math.hypot(p.x - 10, p.y - 5) - 5) < 1e-4, `right arc drifted: (${p.x},${p.y})`);
    }
    if (p.x > 0.1 && p.x < 9.9 && p.y > 5) {
        assert.ok(Math.abs(Math.hypot(p.x - 5, p.y - 13.75) - 6.25) < 1e-4, `top arc drifted: (${p.x},${p.y})`);
    }
    assert.ok(p.y <= 10.01, `top arc bowed upward instead of downward: (${p.x},${p.y})`);
}

// Case 6: Forward (non-reversed) stitching exercises convertEntityToPoints() directly.
const forwardStitchDxf = [
    0, 'SECTION', 2, 'ENTITIES',
    0, 'LINE', 10, 0, 20, 0, 30, 0, 11, 10, 21, 0, 31, 0,
    0, 'LWPOLYLINE', 70, 0,
    10, 10, 20, 0, 42, b,
    10, 0, 20, 10,
    0, 'LINE', 10, 0, 20, 10, 30, 0, 11, 0, 21, 0, 31, 0,
    0, 'ENDSEC', 0, 'EOF',
].join('\n');
const forwardStitched = parse(forwardStitchDxf, { flat: true, soup: false, segmentSize: 1 });
assert.equal(forwardStitched.length, 1);
assert.equal(forwardStitched[0].open, false);
assert.ok(
    forwardStitched[0].points.some(p => p.x > 6.5 && p.y > 6.5 && Math.abs(Math.hypot(p.x, p.y) - 10) < 1e-4),
    'forward stitched bulged LWPOLYLINE must preserve outward quarter-arc'
);

console.log('load-dxf-bulge: all checks passed');

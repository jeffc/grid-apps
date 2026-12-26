// Run with: node --experimental-vm-modules test/load-dxf-spline.mjs
// Verify DXF SPLINE rational weights, short knot-vector guard, fit-point fallback
// and unit scaling, and forward/reversed open-spline stitching (load-10).
import assert from 'node:assert/strict';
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

// 1. Rational degree-2 quarter-circle arc has every point at radius 10.0 (midpoint ~7.071, 7.071).
const w = Math.SQRT1_2;
const rationalDxf = `0\nSECTION\n2\nENTITIES
0\nSPLINE\n70\n0\n71\n2\n72\n6\n73\n3
40\n0\n40\n0\n40\n0\n40\n1\n40\n1\n40\n1
41\n1\n41\n${w}\n41\n1
10\n10\n20\n0\n30\n0
10\n10\n20\n10\n30\n0
10\n0\n20\n10\n30\n0
0\nENDSEC\n0\nEOF\n`;
const [arc] = parse(rationalDxf, { flat: true, segmentSize: 1 });
assert.ok(arc.points.length >= 10);
const mid = arc.points[Math.floor(arc.points.length / 2)];
assert.ok(Math.abs(Math.hypot(mid.x, mid.y) - 10) < 1e-4, `expected midpoint radius 10, got ${Math.hypot(mid.x, mid.y)}`);
for (const p of arc.points) {
    assert.ok(Math.abs(Math.hypot(p.x, p.y) - 10) < 1e-4);
}

// 2. Short knot vector falls back to control points instead of collapsing to (0, 0).
const shortKnotDxf = `0\nSECTION\n2\nENTITIES
0\nSPLINE\n70\n0\n71\n3\n72\n2\n73\n4
40\n0\n40\n1
10\n0\n20\n0\n30\n0
10\n5\n20\n10\n30\n0
10\n15\n20\n10\n30\n0
10\n20\n20\n0\n30\n0
0\nENDSEC\n0\nEOF\n`;
const [fallback] = parse(shortKnotDxf, { flat: true });
assert.equal(fallback.points.length, 4);
assert.ok(Math.abs(fallback.points[1].x - 5) < 1e-4);
assert.ok(Math.abs(fallback.points[1].y - 10) < 1e-4);

// 3. Fit-point-only spline (codes 11/21/31) preserves exact coordinates and scales under inch units.
const fitDxf = `0\nSECTION\n2\nHEADER\n9\n$INSUNITS\n70\n1\n0\nENDSEC
0\nSECTION\n2\nENTITIES
0\nSPLINE\n70\n0\n71\n3
11\n0\n21\n0\n31\n0
11\n1\n21\n0.5\n31\n0
11\n2\n21\n0\n31\n0
0\nENDSEC\n0\nEOF\n`;
const fitPolys = parse(fitDxf, { flat: true });
assert.equal(fitPolys.length, 1);
assert.equal(fitPolys[0].points.length, 3);
assert.ok(Math.abs(fitPolys[0].points[0].x - 0) < 1e-4 && Math.abs(fitPolys[0].points[0].y - 0) < 1e-4);
assert.ok(Math.abs(fitPolys[0].points[1].x - 25.4) < 1e-4 && Math.abs(fitPolys[0].points[1].y - 12.7) < 1e-4);
assert.ok(Math.abs(fitPolys[0].points[2].x - 50.8) < 1e-4 && Math.abs(fitPolys[0].points[2].y - 0) < 1e-4);

// 4. Open SPLINE stitches forward with LINE segments into a closed curved loop.
const stitchedDxf = `0\nSECTION\n2\nENTITIES
0\nSPLINE\n70\n0\n71\n2\n72\n6\n73\n3
40\n0\n40\n0\n40\n0\n40\n1\n40\n1\n40\n1
41\n1\n41\n${w}\n41\n1
10\n10\n20\n0\n30\n0
10\n10\n20\n10\n30\n0
10\n0\n20\n10\n30\n0
0\nLINE\n10\n0\n20\n10\n30\n0\n11\n0\n21\n0\n31\n0
0\nLINE\n10\n0\n20\n0\n30\n0\n11\n10\n21\n0\n31\n0
0\nENDSEC\n0\nEOF\n`;
const stitched = parse(stitchedDxf, { flat: true, soup: false, segmentSize: 2 });
assert.equal(stitched.length, 1, `expected 1 stitched closed loop, got ${stitched.length}`);
assert.equal(stitched[0].open, false, 'stitched spline+line loop must be closed');
assert.ok(stitched[0].points.length >= 10, `expected curved spline points, got ${stitched[0].points.length}`);
assert.ok(
    stitched[0].points.some(p => p.x > 6 && p.y > 6 && Math.abs(Math.hypot(p.x, p.y) - 10) < 1e-3),
    'forward stitched loop must retain rational circular arc points'
);

// 5. Open SPLINE connected at its end vertex triggers reverseEntity() and entity.reversed sampling.
// Initial LINE runs (0,0) -> (0,10), matching the SPLINE end (0,10) rather than start (10,0).
const reversedStitchedDxf = `0\nSECTION\n2\nENTITIES
0\nLINE\n10\n0\n20\n0\n30\n0\n11\n0\n21\n10\n31\n0
0\nSPLINE\n70\n0\n71\n2\n72\n6\n73\n3
40\n0\n40\n0\n40\n0\n40\n1\n40\n1\n40\n1
41\n1\n41\n${w}\n41\n1
10\n10\n20\n0\n30\n0
10\n10\n20\n10\n30\n0
10\n0\n20\n10\n30\n0
0\nLINE\n10\n10\n20\n0\n30\n0\n11\n0\n21\n0\n31\n0
0\nENDSEC\n0\nEOF\n`;
const revStitched = parse(reversedStitchedDxf, { flat: true, soup: false, segmentSize: 2 });
assert.equal(revStitched.length, 1, `expected 1 reversed stitched closed loop, got ${revStitched.length}`);
assert.equal(revStitched[0].open, false, 'reversed stitched spline+line loop must be closed');
const revPts = revStitched[0].points;
assert.ok(revPts.length >= 10, `expected curved spline points in reversed loop, got ${revPts.length}`);
// Every curved point (away from the axes) must lie on radius 10 and step smoothly without jumping across the chord.
const arcPts = revPts.filter(p => p.x > 0.1 && p.y > 0.1);
assert.ok(arcPts.length >= 6, `expected interior arc samples, got ${arcPts.length}`);
for (const p of arcPts) {
    assert.ok(Math.abs(Math.hypot(p.x, p.y) - 10) < 1e-3, `arc point (${p.x},${p.y}) off radius 10`);
}
for (let i = 1; i < revPts.length; i++) {
    const prev = revPts[i - 1];
    const curr = revPts[i];
    if (prev.x > 0.1 && prev.y > 0.1 && curr.x > 0.1 && curr.y > 0.1) {
        assert.ok(curr.x >= prev.x - 1e-6 && curr.y <= prev.y + 1e-6, 'reversed spline points must walk smoothly from (0,10) toward (10,0)');
    }
    if ((prev.x > 0.1 && prev.y > 0.1) || (curr.x > 0.1 && curr.y > 0.1)) {
        const step = Math.hypot(curr.x - prev.x, curr.y - prev.y);
        assert.ok(step < 4, `unexpected chord jump of ${step} between (${prev.x},${prev.y}) and (${curr.x},${curr.y})`);
    }
}

// 6. Closed SPLINE is emitted once without being duplicated by stitchPaths().
const closedSplineDxf = `0\nSECTION\n2\nENTITIES
0\nSPLINE\n70\n1\n71\n2\n72\n6\n73\n3
40\n0\n40\n0\n40\n0\n40\n1\n40\n1\n40\n1
41\n1\n41\n${w}\n41\n1
10\n10\n20\n0\n30\n0
10\n10\n20\n10\n30\n0
10\n0\n20\n10\n30\n0
0\nENDSEC\n0\nEOF\n`;
const closedPolys = parse(closedSplineDxf, { flat: true, soup: false, segmentSize: 2 });
assert.equal(closedPolys.length, 1, `expected 1 closed spline, got ${closedPolys.length}`);

console.log('load-dxf-spline: all checks passed');

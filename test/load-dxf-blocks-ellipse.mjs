// Run with: node --experimental-vm-modules test/load-dxf-blocks-ellipse.mjs
// Verify DXF loader parses BLOCKS/INSERT (nested, scaled/rotated, mirrored, uniform
// negative scale, non-mm unit tessellation density, and self/mutual recursion) and
// ELLIPSE entities (full, rotated, partial, and reversed stitched arcs) (load-11).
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

function polyBounds(poly) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of poly.points) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
    }
    return { minX, maxX, minY, maxY };
}

function near(a, b, tol = 0.05) {
    return Math.abs(a - b) <= tol;
}

// 1. Self-contained fixture: INSERT of 10x10 BOX at (20,20) + full ELLIPSE centered at (50,20), rx=10, ry=5.
const fixtureDxf = [
    0, 'SECTION', 2, 'BLOCKS',
    0, 'BLOCK', 2, 'BOX', 10, 0, 20, 0,
    0, 'LWPOLYLINE', 70, 1,
    10, 0, 20, 0, 10, 10, 20, 0, 10, 10, 20, 10, 10, 0, 20, 10,
    0, 'ENDBLK',
    0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES',
    0, 'INSERT', 2, 'BOX', 10, 20, 20, 20,
    0, 'ELLIPSE', 10, 50, 20, 20, 11, 10, 21, 0, 40, 0.5, 41, 0, 42, Math.PI * 2,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const fixturePolys = parse(fixtureDxf, { flat: true, soup: false });
assert.equal(fixturePolys.length, 2, `expected 2 polygons (INSERT box + ELLIPSE), got ${fixturePolys.length}`);
const fixtureBounds = fixturePolys.map(polyBounds);
assert.ok(
    fixtureBounds.some(b => near(b.minX, 20) && near(b.maxX, 30) && near(b.minY, 20) && near(b.maxY, 30)),
    `expected BOX at [20..30, 20..30], got ${JSON.stringify(fixtureBounds)}`
);
assert.ok(
    fixtureBounds.some(b => near(b.minX, 40) && near(b.maxX, 60) && near(b.minY, 15) && near(b.maxY, 25)),
    `expected ELLIPSE at [40..60, 15..25], got ${JSON.stringify(fixtureBounds)}`
);

// 2. Nested INSERT with scale (2, 1), rotation (90 deg), base point offset, and sibling reuse.
const nestedDxf = [
    0, 'SECTION', 2, 'BLOCKS',
    0, 'BLOCK', 2, 'INNER', 10, 1, 20, 1,
    0, 'LWPOLYLINE', 70, 1,
    10, 1, 20, 1, 10, 5, 20, 1, 10, 5, 20, 3, 10, 1, 20, 3,
    0, 'ENDBLK',
    0, 'BLOCK', 2, 'OUTER', 10, 0, 20, 0,
    0, 'INSERT', 2, 'INNER', 10, 10, 20, 0, 41, 2, 42, 1, 50, 0,
    0, 'ENDBLK',
    0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES',
    // Rotate OUTER 90 deg CCW around origin, translate to (100, 50):
    // INNER local [0..4, 0..2] -> scaled [0..8, 0..2] -> offset (10,0) = [10..18, 0..2]
    // -> rot +90 deg = [-2..0, 10..18] -> translate (100,50) = [98..100, 60..68].
    0, 'INSERT', 2, 'OUTER', 10, 100, 20, 50, 50, 90,
    // Sibling reuse of INNER at (0, 0) unrotated -> [0..4, 0..2].
    0, 'INSERT', 2, 'INNER', 10, 0, 20, 0,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const nestedPolys = parse(nestedDxf, { flat: true, soup: false });
assert.equal(nestedPolys.length, 2, `expected 2 polygons from nested+sibling INSERT, got ${nestedPolys.length}`);
const nestedBounds = nestedPolys.map(polyBounds);
assert.ok(
    nestedBounds.some(b => near(b.minX, 98) && near(b.maxX, 100) && near(b.minY, 60) && near(b.maxY, 68)),
    `expected transformed nested block at [98..100, 60..68], got ${JSON.stringify(nestedBounds)}`
);
assert.ok(
    nestedBounds.some(b => near(b.minX, 0) && near(b.maxX, 4) && near(b.minY, 0) && near(b.maxY, 2)),
    `expected sibling INNER block at [0..4, 0..2], got ${JSON.stringify(nestedBounds)}`
);

// 3. Self-referential block (SELF -> SELF) terminates cleanly.
const selfCyclicDxf = [
    0, 'SECTION', 2, 'BLOCKS',
    0, 'BLOCK', 2, 'SELF', 10, 0, 20, 0,
    0, 'LINE', 10, 0, 20, 0, 11, 5, 21, 0,
    0, 'INSERT', 2, 'SELF', 10, 10, 20, 0,
    0, 'ENDBLK',
    0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES',
    0, 'INSERT', 2, 'SELF', 10, 1, 20, 2,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const selfCyclicPolys = parse(selfCyclicDxf, { flat: true, soup: false });
assert.equal(selfCyclicPolys.length, 1, 'self-recursive block must emit its own line once and stop');

// 4. Mutually recursive blocks (A -> B -> A) terminate cleanly.
const mutualCyclicDxf = [
    0, 'SECTION', 2, 'BLOCKS',
    0, 'BLOCK', 2, 'BLOCK_A', 10, 0, 20, 0,
    0, 'LINE', 10, 0, 20, 0, 11, 4, 21, 0,
    0, 'INSERT', 2, 'BLOCK_B', 10, 10, 20, 0,
    0, 'ENDBLK',
    0, 'BLOCK', 2, 'BLOCK_B', 10, 0, 20, 0,
    0, 'LINE', 10, 0, 20, 0, 11, 0, 21, 3,
    0, 'INSERT', 2, 'BLOCK_A', 10, 20, 20, 0,
    0, 'ENDBLK',
    0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES',
    0, 'INSERT', 2, 'BLOCK_A', 10, 0, 20, 0,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const mutualPolys = parse(mutualCyclicDxf, { flat: true, soup: false });
assert.equal(mutualPolys.length, 2, `expected 2 lines from mutually recursive A->B->A, got ${mutualPolys.length}`);
const mutualBounds = mutualPolys.map(polyBounds);
assert.ok(mutualBounds.some(b => near(b.minX, 0) && near(b.maxX, 4) && near(b.minY, 0) && near(b.maxY, 0)));
assert.ok(mutualBounds.some(b => near(b.minX, 10) && near(b.maxX, 10) && near(b.minY, 0) && near(b.maxY, 3)));

// 5. Uniform negative scale (-1, -1) on ARC shifts angles by +Math.PI (0..90 deg -> 180..270 deg).
const negScaleArcDxf = [
    0, 'SECTION', 2, 'BLOCKS',
    0, 'BLOCK', 2, 'QARC', 10, 0, 20, 0,
    0, 'ARC', 10, 0, 20, 0, 40, 10, 50, 0, 51, 90,
    0, 'ENDBLK',
    0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES',
    0, 'INSERT', 2, 'QARC', 10, 0, 20, 0, 41, -1, 42, -1,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const [negArc] = parse(negScaleArcDxf, { flat: true, soup: false, segmentSize: 1 });
assert.equal(negArc.open, true);
assert.ok(near(negArc.points[0].x, -10, 1e-3) && near(negArc.points[0].y, 0, 1e-3), `expected start (-10,0), got (${negArc.points[0].x},${negArc.points[0].y})`);
const negLast = negArc.points[negArc.points.length - 1];
assert.ok(near(negLast.x, 0, 1e-3) && near(negLast.y, -10, 1e-3), `expected end (0,-10), got (${negLast.x},${negLast.y})`);
for (const p of negArc.points) {
    assert.ok(near(Math.hypot(p.x, p.y), 10, 1e-3), `arc point (${p.x},${p.y}) off radius 10`);
    assert.ok(p.x <= 1e-3 && p.y <= 1e-3, `uniform (-1,-1) ARC must lie in third quadrant, got (${p.x},${p.y})`);
}

// Uniform (-1, -1) combined with +90 deg rotation moves 0..90 deg into 270..360 deg: (0,-10) -> (10,0).
const negRotArcDxf = [
    0, 'SECTION', 2, 'BLOCKS',
    0, 'BLOCK', 2, 'QARC', 10, 0, 20, 0,
    0, 'ARC', 10, 0, 20, 0, 40, 10, 50, 0, 51, 90,
    0, 'ENDBLK',
    0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES',
    0, 'INSERT', 2, 'QARC', 10, 0, 20, 0, 41, -1, 42, -1, 50, 90,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const [negRotArc] = parse(negRotArcDxf, { flat: true, soup: false, segmentSize: 1 });
assert.ok(near(negRotArc.points[0].x, 0, 1e-3) && near(negRotArc.points[0].y, -10, 1e-3));
const negRotLast = negRotArc.points[negRotArc.points.length - 1];
assert.ok(near(negRotLast.x, 10, 1e-3) && near(negRotLast.y, 0, 1e-3));

// 6. Inch-unit DXF blocks must tessellate mirrored ARCs and mirrored/non-uniform ELLIPSEs at mm resolution.
const inchBlockDxf = [
    0, 'SECTION', 2, 'HEADER', 9, '$INSUNITS', 70, 1, 0, 'ENDSEC',
    0, 'SECTION', 2, 'BLOCKS',
    0, 'BLOCK', 2, 'INCH_ARC', 10, 0, 20, 0,
    0, 'ARC', 10, 0, 20, 0, 40, 1, 50, 0, 51, 90,
    0, 'ENDBLK',
    0, 'BLOCK', 2, 'INCH_ELLIPSE', 10, 0, 20, 0,
    0, 'ELLIPSE', 10, 0, 20, 0, 11, 1, 21, 0, 40, 0.5, 41, 0, 42, Math.PI * 2,
    0, 'ENDBLK',
    0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES',
    0, 'INSERT', 2, 'INCH_ARC', 10, 0, 20, 0, 41, -1, 42, 1,
    0, 'INSERT', 2, 'INCH_ELLIPSE', 10, 10, 20, 0, 41, 1, 42, -1,
    0, 'INSERT', 2, 'INCH_ELLIPSE', 10, 20, 20, 0, 41, 2, 42, 1,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const inchPolys = parse(inchBlockDxf, { flat: true, soup: false, segmentSize: 1 });
assert.equal(inchPolys.length, 3);
// Mirrored 1-inch quarter-arc (radius 25.4 mm, arc length 39.9 mm) needs ~40 segments at 1mm resolution.
const inchArc = inchPolys.find(p => p.open);
assert.ok(inchArc, 'expected open mirrored inch ARC');
assert.ok(inchArc.points.length >= 38, `inch mirrored ARC tessellated too coarsely: ${inchArc.points.length} pts`);
assert.ok(near(inchArc.points[0].x, -25.4, 0.01) && near(inchArc.points[0].y, 0, 0.01));
assert.ok(near(inchArc.points[inchArc.points.length - 1].x, 0, 0.01) && near(inchArc.points[inchArc.points.length - 1].y, 25.4, 0.01));

// Mirrored and non-uniformly scaled 1-inch ellipses (circumference >= 123 mm) need >= 100 pts at 1mm resolution.
const inchClosed = inchPolys.filter(p => !p.open);
assert.equal(inchClosed.length, 2);
const mirroredEllipse = inchClosed.find(p => near(polyBounds(p).maxX, 279.4, 0.2));
const scaledEllipse = inchClosed.find(p => near(polyBounds(p).maxX, 558.8, 0.2));
assert.ok(mirroredEllipse && mirroredEllipse.points.length >= 100, `mirrored inch ELLIPSE too coarse: ${mirroredEllipse?.points.length}`);
assert.ok(scaledEllipse && scaledEllipse.points.length >= 100, `non-uniform inch ELLIPSE too coarse: ${scaledEllipse?.points.length}`);

// 7. Non-uniformly scaled CIRCLE inside INSERT turns into an exact ELLIPSE.
const scaledCircleDxf = [
    0, 'SECTION', 2, 'BLOCKS',
    0, 'BLOCK', 2, 'CIRC', 10, 0, 20, 0,
    0, 'CIRCLE', 10, 0, 20, 0, 40, 10,
    0, 'ENDBLK',
    0, 'ENDSEC',
    0, 'SECTION', 2, 'ENTITIES',
    0, 'INSERT', 2, 'CIRC', 10, 0, 20, 0, 41, 2, 42, 0.5,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const [scaledCircle] = parse(scaledCircleDxf, { flat: true, soup: false, segmentSize: 1 });
assert.equal(scaledCircle.open, false);
const scBounds = polyBounds(scaledCircle);
assert.ok(near(scBounds.minX, -20, 0.1) && near(scBounds.maxX, 20, 0.1));
assert.ok(near(scBounds.minY, -5, 0.1) && near(scBounds.maxY, 5, 0.1));
for (const p of scaledCircle.points) {
    assert.ok(Math.abs((p.x / 20) ** 2 + (p.y / 5) ** 2 - 1) < 1e-3, `scaled circle point off ellipse: (${p.x},${p.y})`);
}

// 8. Rotated major-axis ELLIPSE (45 degrees) keeps every point on the rotated ellipse equation.
const c45 = Math.SQRT1_2;
const rotEllipseDxf = [
    0, 'SECTION', 2, 'ENTITIES',
    0, 'ELLIPSE', 10, 5, 20, -3, 11, 10 * c45, 21, 10 * c45, 40, 0.5, 41, 0, 42, Math.PI * 2,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const [rotEllipse] = parse(rotEllipseDxf, { flat: true, soup: false, segmentSize: 1 });
assert.equal(rotEllipse.open, false);
for (const p of rotEllipse.points) {
    const dx = p.x - 5;
    const dy = p.y + 3;
    const u = dx * c45 + dy * c45;
    const v = -dx * c45 + dy * c45;
    assert.ok(Math.abs((u / 10) ** 2 + (v / 5) ** 2 - 1) < 1e-3, `rotated ellipse point off curve: (${p.x},${p.y})`);
}

// 9. Open partial elliptical arc stays open with exact endpoints and midpoint.
const arcEllipseDxf = [
    0, 'SECTION', 2, 'ENTITIES',
    0, 'ELLIPSE', 10, 0, 20, 0, 11, 10, 21, 0, 40, 0.5, 41, 0, 42, Math.PI,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const arcPolys = parse(arcEllipseDxf, { flat: true, soup: false, segmentSize: 1 });
assert.equal(arcPolys.length, 1, 'expected 1 open elliptical arc');
assert.equal(arcPolys[0].open, true, 'partial ELLIPSE must remain open');
assert.ok(near(arcPolys[0].points[0].x, 10, 1e-3) && near(arcPolys[0].points[0].y, 0, 1e-3));
const aeLast = arcPolys[0].points[arcPolys[0].points.length - 1];
assert.ok(near(aeLast.x, -10, 1e-3) && near(aeLast.y, 0, 1e-3));
assert.ok(arcPolys[0].points.some(p => Math.abs(p.x) < 1 && p.y > 4.9));

// 10. Reversed stitching of an open partial ELLIPSE with LINE segments closes cleanly.
const stitchEllipseDxf = [
    0, 'SECTION', 2, 'ENTITIES',
    0, 'LINE', 10, -10, 20, -5, 11, -10, 21, 0,
    0, 'ELLIPSE', 10, 0, 20, 0, 11, 10, 21, 0, 40, 0.5, 41, 0, 42, Math.PI,
    0, 'LINE', 10, 10, 20, 0, 11, 10, 21, -5,
    0, 'LINE', 10, 10, 20, -5, 11, -10, 21, -5,
    0, 'ENDSEC',
    0, 'EOF',
].join('\n');
const stitchedEllipse = parse(stitchEllipseDxf, { flat: true, soup: false, segmentSize: 1 });
assert.equal(stitchedEllipse.length, 1, `expected 1 stitched ellipse loop, got ${stitchedEllipse.length}`);
assert.equal(stitchedEllipse[0].open, false, 'stitched ellipse+lines loop must be closed');
const sePts = stitchedEllipse[0].points;
assert.ok(sePts.some(p => Math.abs(p.x) < 1 && p.y > 4.9), 'missing upper elliptical apex near (0,5)');
for (const p of sePts) {
    if (p.y > 0.1) {
        assert.ok(Math.abs((p.x / 10) ** 2 + (p.y / 5) ** 2 - 1) < 1e-3, `stitched ellipse drifted: (${p.x},${p.y})`);
    }
}

console.log('load-dxf-blocks-ellipse: all checks passed');

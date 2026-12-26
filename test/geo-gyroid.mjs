// Run with: node --experimental-vm-modules test/geo-gyroid.mjs
// Verify gyroid.slice() builds exact rez x rez grids without seam points (fdm-39),
// and gyroid.filter() uses normalized 1/rez threshold and retains the final vertex (fdm-40).
import assert from 'node:assert/strict';

if (!Number.prototype.round) {
    Number.prototype.round = function (digits) {
        const scale = 10 ** (digits || 0);
        return Math.round(this * scale) / scale;
    };
}

const { slice, filter } = await import('../src/geo/gyroid.js');

// fdm-39: standard resolutions and floating-point (1 - 0.8) * 500 must build exact rez x rez grids.
for (const rez of [99, 100, 200, 300, 350, 400]) {
    const res = slice(0.5, rez);
    assert.equal(res.edge.length, rez, `expected ${rez} rows, got ${res.edge.length}`);
    for (const row of res.edge) {
        assert.equal(row.length, rez, `expected ${rez} cols, got ${row.length}`);
    }
    for (const poly of res.polys) {
        for (const pt of poly) {
            assert.ok(pt.x >= 0 && pt.x < 1, `point x out of [0,1): ${pt.x}`);
            assert.ok(pt.y >= 0 && pt.y < 1, `point y out of [0,1): ${pt.y}`);
        }
    }
}

// Verify Math.round handles (1 - 0.8) * 500 = 99.99999999999997 -> 100.
const floatRes = slice(0.25, (1 - 0.8) * 500);
assert.equal(floatRes.edge.length, 100, 'expected rounded resolution 100 for (1 - 0.8) * 500');

// fdm-40: filter keeps all non-collinear points in order including the final vertex.
const input = [
    { x: 0, y: 0 },
    { x: 0.1, y: 0.2 },
    { x: 0.3, y: 0.5 },
    { x: 0.6, y: 0.7 },
    { x: 0.9, y: 0.8 },
];
assert.deepEqual(filter(input, 0), input, 'filter must retain all 5 points in order with final vertex');

// Collinear run followed by distinct final vertex keeps midpoint AND final vertex.
const withRun = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 0.1 },
    { x: 1, y: 0.2 },
    { x: 2, y: 3 },
];
assert.deepEqual(
    filter(withRun, 0),
    [{ x: 0, y: 0 }, { x: 1, y: 0.1 }, { x: 2, y: 3 }],
    'filter must merge collinear run and retain final distinct vertex'
);

// Normalized 1/rez threshold (0.02 at res=50) must NOT collapse points spaced 0.05 apart
// (old radian inc = 2*pi/50 = 0.1256 would collapse them).
const denseSlice = slice(0.3, 50);
let maxDropCheckPassed = false;
for (const poly of denseSlice.polys) {
    if (poly.length >= 2) {
        maxDropCheckPassed = true;
        break;
    }
}
assert.ok(maxDropCheckPassed, 'expected non-empty gyroid polylines at res=50');
const spaced = [
    { x: 0.0, y: 0.0 },
    { x: 0.05, y: 0.05 },
    { x: 0.1, y: 0.02 },
    { x: 0.15, y: 0.08 },
    { x: 0.2, y: 0.03 },
];
assert.deepEqual(
    filter(spaced, 1 / 50),
    spaced,
    'filter with normalized 1/50 threshold must preserve vertices spaced > 0.02 apart'
);

console.log('geo-gyroid: all checks passed');

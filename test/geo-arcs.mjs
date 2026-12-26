// Run with: node --experimental-vm-modules test/geo-arcs.mjs
// Verify arcToPath endpoints (geo-03), radius-only/missing-y guard (geo-06),
// detectArcs giant-radius & monotonicity rejection (geo-14), and center2pr sign (geo-25).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as THREE from 'three';
import '../src/add/array.js';

globalThis.THREE = THREE;

const moduleCache = new Map();
async function loadModule(url) {
    const key = url.href;
    if (moduleCache.has(key)) return moduleCache.get(key);
    const source = await readFile(url, 'utf8');
    const mod = new vm.SourceTextModule(source, { identifier: key });
    moduleCache.set(key, mod);
    return mod;
}
async function loadReal(url, overrides) {
    const mod = await loadModule(url);
    await mod.link(async (specifier, ref) => {
        if (specifier in overrides) {
            const cacheKey = `override:${specifier}`;
            if (moduleCache.has(cacheKey)) return moduleCache.get(cacheKey);
            const values = overrides[specifier];
            const syn = new vm.SyntheticModule(Object.keys(values), function () {
                for (const [k, v] of Object.entries(values)) this.setExport(k, v);
            });
            moduleCache.set(cacheKey, syn);
            return syn;
        }
        return loadModule(new URL(specifier, ref.identifier));
    });
    await mod.evaluate();
    return mod;
}

const pathsMod = await loadReal(new URL('../src/geo/paths.js', import.meta.url), {
    '../ext/earcut.js': { default: () => [] },
    '../ext/clip2.esm.js': { ClipperLib: { Clipper: {}, ClipType: {}, JoinType: {}, EndType: {}, PolyFillType: {}, PolyType: {} } },
});
const baseMod = moduleCache.get(new URL('../src/geo/base.js', import.meta.url).href);
const pointMod = moduleCache.get(new URL('../src/geo/point.js', import.meta.url).href);
const polyMod = moduleCache.get(new URL('../src/geo/polygon.js', import.meta.url).href);
const arcsMod = moduleCache.get(new URL('../src/geo/poly/arcs.js', import.meta.url).href);

const { arcToPath } = pathsMod.namespace;
const { util } = baseMod.namespace;
const { newPoint } = pointMod.namespace;
const { newPolygon } = polyMod.namespace;
const { detectArcs } = arcsMod.namespace;

// --- geo-03: exact point count and uniform step sizes in angle and Z ---
const quarter = arcToPath(newPoint(10, 0, 0), newPoint(0, 10, 1), 24, { clockwise: false, center: newPoint(0, 0, 0) });
assert.equal(quarter.length, 6, 'quarter circle with arcdivs=24 must emit 6 points');
const angles = [...quarter, newPoint(0, 10, 1)].map(p => Math.round(Math.atan2(p.y, p.x) * 180 / Math.PI) || 0);
assert.deepEqual(angles, [0, 15, 30, 45, 60, 75, 90]);

const helix = arcToPath(newPoint(10, 0, 0), newPoint(10, 0, 10), 8, { clockwise: false, center: newPoint(0, 0, 0) });
assert.equal(helix.length, 8, 'full helix with arcdivs=8 must emit 8 points');
assert.ok(Math.abs(helix.at(-1).z - 8.75) < 1e-6, `last helix point Z must be 8.75, got ${helix.at(-1).z}`);

// --- geo-06: radius-only mode, missing end.y guard, and missing center+radius ---
const rOnly = arcToPath(newPoint(10, 0, 0), newPoint(0, 10, 0), 16, { clockwise: false, radius: 10 });
assert.equal(rOnly.length, 4, 'radius-only arcToPath must succeed without throwing');
for (const pt of rOnly) {
    assert.ok(Math.abs(Math.hypot(pt.x, pt.y) - 10) < 1e-6, `radius-only point must lie on r=10 circle, got (${pt.x}, ${pt.y})`);
}
// Pass opts.radius so this test isolates the missing end.y guard instead of the missing center+radius fallback
assert.equal(arcToPath(newPoint(0, 0, 0), { x: 10, z: 0 }, 16, { clockwise: false, radius: 10 }), undefined, 'missing end.y with radius and no center returns undefined');
const origLog = console.log;
console.log = () => {};
try {
    assert.equal(arcToPath(newPoint(0, 0, 0), newPoint(10, 0, 0), 16, { clockwise: false }), undefined, 'missing center and radius returns undefined');
} finally {
    console.log = origLog;
}

// --- geo-25: center2pr sign matches thetaDiff CW/CCW convention ---
const cw = util.center2pr({ x: 0, y: 0 }, { x: 2, y: 0 }, 2, true);
const ccw = util.center2pr({ x: 0, y: 0 }, { x: 2, y: 0 }, 2, false);
assert.ok(Math.abs(cw.x - 1) < 1e-6 && Math.abs(cw.y + Math.sqrt(3)) < 1e-6, `CW center should be (1, -1.732), got ${JSON.stringify(cw)}`);
assert.ok(Math.abs(ccw.x - 1) < 1e-6 && Math.abs(ccw.y - Math.sqrt(3)) < 1e-6, `CCW center should be (1, +1.732), got ${JSON.stringify(ccw)}`);

// --- geo-14: detectArcs rejects noisy straight lines (giant radius) and oscillating reversals ---
const wave = newPolygon();
wave.open = true;
for (let i = 0; i <= 10; i++) {
    wave.add(i, Math.sin(i * 0.5) * 0.001, 0);
}
detectArcs(wave, { tolerance: 0.005, arcRes: 1, minPoints: 4 });
assert.equal(wave.points.some(p => p.arc), false, 'noisy straight line must not produce giant-radius arc');

const zig = newPolygon();
zig.open = true;
for (const deg of [0, 0.5, 0.25, 0.75, 0.5, 1.0, 0.75, 1.25]) {
    const rad = deg * Math.PI / 180;
    zig.add(50 * Math.cos(rad), 50 * Math.sin(rad), 0);
}
detectArcs(zig, { tolerance: 0.005, arcRes: 1, minPoints: 4 });
assert.equal(zig.points.some(p => p.arc), false, 'oscillating points must not produce arc across reversal');

// Valid monotonic CCW and CW circle arcs within maxRadius still detect cleanly
const validArc = newPolygon();
validArc.open = true;
for (let deg = 0; deg <= 30; deg += 0.5) {
    const rad = deg * Math.PI / 180;
    validArc.add(25 * Math.cos(rad), 25 * Math.sin(rad), 0);
}
detectArcs(validArc, { tolerance: 0.005, arcRes: 1, minPoints: 4 });
assert.ok(validArc.points[0].arc, 'valid monotonic CCW arc must still be detected');
assert.equal(validArc.points[0].arc.clockwise, false);

const validArcCW = newPolygon();
validArcCW.open = true;
for (let deg = 30; deg >= 0; deg -= 0.5) {
    const rad = deg * Math.PI / 180;
    validArcCW.add(25 * Math.cos(rad), 25 * Math.sin(rad), 0);
}
detectArcs(validArcCW, { tolerance: 0.005, arcRes: 1, minPoints: 4 });
assert.ok(validArcCW.points[0].arc, 'valid monotonic CW arc must still be detected');
assert.equal(validArcCW.points[0].arc.clockwise, true);

// Standalone minSweep rejection: monotonic r=25 arc with total sweep ~0.00698 rad (< 0.01 rad default)
function makeTinyArc() {
    const poly = newPolygon();
    poly.open = true;
    for (let i = 0; i <= 4; i++) {
        const rad = (i * 0.1) * Math.PI / 180;
        poly.add(25 * Math.cos(rad), 25 * Math.sin(rad), 0);
    }
    return poly;
}
const tinyRejected = makeTinyArc();
detectArcs(tinyRejected, { tolerance: 0.005, arcRes: 1, minPoints: 4, maxRadius: 1000, minSweep: 0.01 });
assert.equal(tinyRejected.points.some(p => p.arc), false, 'monotonic arc below minSweep must be rejected');
const tinyAccepted = makeTinyArc();
detectArcs(tinyAccepted, { tolerance: 0.005, arcRes: 1, minPoints: 4, maxRadius: 1000, minSweep: 0.001 });
assert.ok(tinyAccepted.points[0].arc, 'same monotonic arc must be accepted when minSweep is lowered');

console.log('geo-arcs: all assertions passed');

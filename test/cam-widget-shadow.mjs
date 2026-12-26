// Run with: node --experimental-vm-modules test/cam-widget-shadow.mjs
// Verifies clearShadows() removes shadow_stack, #ensureShadowCache loops once
// per 9-float triangle without out-of-bounds NaN reads, #computeShadowAt handles
// 1-on-Z straddling triangles and deduplicates multi-bucket faces, and shadowAt
// scans overhangs > 1 mm above Z (cam-76).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

const normalCalls = [];

function computeUnitNormal(a, b, c) {
    // Record every vertex passed by #ensureShadowCache so extra out-of-bounds
    // loop iterations reading undefined (NaN) coordinates are caught immediately.
    normalCalls.push([a, b, c]);
    const ux = b.x - a.x;
    const uy = b.y - a.y;
    const uz = b.z - a.z;
    const vx = c.x - a.x;
    const vy = c.y - a.y;
    const vz = c.z - a.z;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    return { x: nx / len, y: ny / len, z: nz / len };
}

globalThis.self = {};
globalThis.THREE = {
    Vector3: class {
        constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    },
    computeFaceNormal: computeUnitNormal,
};

class Point {
    constructor(x, y, z) { this.x = x; this.y = y; this.z = z; }
    intersectZ(other, z) {
        const t = (z - this.z) / (other.z - this.z);
        return new Point(
            this.x + (other.x - this.x) * t,
            this.y + (other.y - this.y) * t,
            z,
        );
    }
}

class Poly {
    constructor() { this.points = []; }
    add(x, y, z) { this.points.push(new Point(x, y, z)); return this; }
    clone() {
        const copy = new Poly();
        copy.points = this.points.map(p => new Point(p.x, p.y, p.z));
        return copy;
    }
}

const widgetSource = await readFile(new URL('../src/kiri/core/widget.js', import.meta.url), 'utf8');
const widgetMod = new vm.SourceTextModule(widgetSource);
await widgetMod.link(specifier => {
    const mocks = {
        '../core/codec.js': { decode: v => v },
        '../../mesh/util.js': { util: {} },
        '../../mesh/tool.js': { tool: {} },
        '../../geo/points.js': { verticesToPoints: () => [] },
        '../../geo/point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
        '../../geo/polygon.js': { newPolygon: () => new Poly() },
        '../../geo/polygons.js': {
            polygons: {
                union: p => p,
                unionFaces: p => p,
                offset: p => p,
                setZ: (polys, z) => {
                    for (const poly of polys) for (const pt of poly.points) pt.z = z;
                    return polys;
                },
            },
        },
        '../../geo/slicer.js': {
            checkOverUnderOn(pt, z, where) {
                if (Math.abs(pt.z - z) < 1e-6) where.on.push(pt);
                else if (pt.z > z) where.over.push(pt);
                else where.under.push(pt);
            },
            intersectPoints(over, under, z) {
                const ips = [];
                for (const o of over) for (const u of under) ips.push(o.intersectZ(u, z));
                return ips;
            },
        },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await widgetMod.evaluate();
const { Widget } = widgetMod.namespace;

// 1. clearShadows() clears shadow, shadows, and shadow_stack
{
    const w = new Widget();
    w.cache = { shadow: { 0: [] }, shadows: { 1: [] }, shadow_stack: { 0.995: [] } };
    w.clearShadows();
    assert.equal(w.cache.shadow, undefined);
    assert.equal(w.cache.shadows, undefined);
    assert.equal(w.cache.shadow_stack, undefined);
}

// 2. Triangle spanning z=0, 5, 10 contributes its upper half at shadowAt(5.005) (z=5.0)
{
    const w = new Widget();
    w.getGeoVertices = () => new Float32Array([
        0, 0, 0,
        10, 0, 5,
        0, 10, 10,
    ]);
    w.getBoundingBox = () => ({ min: { z: 0 }, max: { z: 10 } });
    const polys = await w.shadowAt(5.005);
    assert.equal(polys.length, 1, '1-on-Z straddling triangle should produce upper shadow polygon');
    assert.equal(polys[0].points.length, 3);
    // Intersection of (0,0,0)-(0,10,10) at z=5 is (0,5,5)
    assert.ok(polys[0].points.some(p => Math.abs(p.x) < 1e-6 && Math.abs(p.y - 5) < 1e-6));
}

// 3. Overhang triangle at z=10 is captured by shadowAt(2) without running OpShadow first
{
    const w = new Widget();
    w.getGeoVertices = () => new Float32Array([
        0, 0, 10,
        10, 0, 10,
        0, 10, 10,
    ]);
    w.getBoundingBox = () => ({ min: { z: 0 }, max: { z: 10 } });
    const polys = await w.shadowAt(2);
    assert.equal(polys.length, 1, 'shadowAt(2) must detect roof overhang at z=10');
}

// 4. Two-triangle mesh (18 floats): #ensureShadowCache runs exactly twice with finite
// vertices, populates exact Z buckets, and deduplicates a multi-bucket triangle.
{
    normalCalls.length = 0;
    const w = new Widget();
    w.getGeoVertices = () => new Float32Array([
        // Triangle 1: flat face at z=2 (floats 0..8)
        0, 0, 2,
        10, 0, 2,
        0, 10, 2,
        // Triangle 2: upward-tilted face spanning z=5..7 (floats 9..17)
        20, 0, 5,
        30, 0, 5,
        20, 10, 7,
    ]);
    w.getBoundingBox = () => ({ min: { z: 2 }, max: { z: 7 } });
    const polys = await w.shadowAt(2);

    assert.equal(
        normalCalls.length,
        2,
        '2-triangle mesh (18 floats) must iterate exactly 2 times in #ensureShadowCache',
    );
    for (const [triIdx, tri] of normalCalls.entries()) {
        for (const vert of tri) {
            assert.ok(
                Number.isFinite(vert.x) && Number.isFinite(vert.y) && Number.isFinite(vert.z),
                `triangle ${triIdx} vertex must have finite coordinates`,
            );
        }
    }

    const bucketCounts = Object.fromEntries(
        Object.entries(w.cache.shadow).map(([zKey, faces]) => [zKey, faces.length]),
    );
    assert.deepEqual(
        bucketCounts,
        { 2: 3, 3: 0, 4: 0, 5: 3, 6: 3, 7: 3 },
        'shadow buckets must contain exactly 3 Vector3 entries per covering triangle',
    );
    assert.equal(
        polys.length,
        2,
        'shadowAt(2) must include both triangles once each without multi-bucket duplicates',
    );
    assert.ok(
        polys.some(poly => poly.points.some(pt => pt.x === 20 && pt.y === 0)),
        'second triangle starting at float index 9 must appear in shadow output',
    );
    for (const poly of polys) {
        for (const pt of poly.points) {
            assert.ok(
                Number.isFinite(pt.x) && Number.isFinite(pt.y) && Number.isFinite(pt.z),
                'shadow polygon vertex must be finite',
            );
        }
    }
}

// 5. After clearShadows(), a stale shadow_stack entry no longer masks fresh geometry
{
    const w = new Widget();
    const stalePoly = new Poly().add(99, 99, 2).add(100, 99, 2).add(99, 100, 2);
    w.cache = { shadow_stack: { 1.995: [stalePoly] } };
    w.getGeoVertices = () => new Float32Array([
        0, 0, 2,
        10, 0, 2,
        0, 10, 2,
    ]);
    w.getBoundingBox = () => ({ min: { z: 2 }, max: { z: 2 } });
    const beforeClear = await w.shadowAt(2);
    assert.equal(beforeClear[0].points[0].x, 99, 'cached shadow_stack should be used before clear');
    w.clearShadows();
    const afterClear = await w.shadowAt(2);
    assert.equal(afterClear[0].points[0].x, 0, 'clearShadows must drop stale shadow_stack entry');
}

console.log('cam-widget-shadow: PASS');

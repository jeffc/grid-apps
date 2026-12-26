// Run with: node --experimental-vm-modules test/geo-polygon-ops.mjs
// Verify Polygon.rotate bounds/holes (geo-04), open-path clean (geo-12),
// isEquivalent hole checks (geo-15), segment open endpoints/Z (geo-16),
// and open-before-clean ordering in DXF and SVG loaders.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = globalThis;
const { ClipperLib: realClipperLib } = await import('../src/ext/clip2.esm.js');

globalThis.THREE = {
    Vector3: class Vector3 {
        constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    },
};

// Spy wrapper over real Clipper.CleanPolygon so closed paths run real Clipper while open paths verify bypass
let cleanPolygonCalls = 0;
const realCleanPolygon = realClipperLib.Clipper.CleanPolygon.bind(realClipperLib.Clipper);
const spyClipperLib = {
    ...realClipperLib,
    Clipper: Object.assign(
        Object.create(realClipperLib.Clipper),
        realClipperLib.Clipper,
        {
            CleanPolygon(path, distance) {
                cleanPolygonCalls++;
                return realCleanPolygon(path, distance);
            },
        }
    ),
};

// Minimal SVGLoader matching the contract used by src/load/svg.js (parses polyline/polygon points attributes)
class MockSVGLoader {
    parse(text) {
        const paths = [];
        const tagRe = /<(polyline|polygon)\b[^>]*points="([^"]+)"[^>]*\/?>/g;
        let match;
        while ((match = tagRe.exec(text)) !== null) {
            const nodeName = match[1];
            const nums = match[2].trim().split(/[\s,]+/).map(Number);
            const pts = [];
            for (let i = 0; i + 1 < nums.length; i += 2) {
                pts.push({ x: nums[i], y: nums[i + 1] });
            }
            const curves = [];
            for (let i = 0; i < pts.length - 1; i++) {
                const a = pts[i];
                const b = pts[i + 1];
                curves.push({
                    type: 'LineCurve',
                    getLength: () => Math.hypot(b.x - a.x, b.y - a.y),
                    getPoints: () => [a, b],
                });
            }
            paths.push({
                toShapes: () => [],
                userData: { node: { nodeName }, style: { strokeWidth: 1, strokeMiterLimit: 4 } },
                subPaths: [{ curves }],
            });
        }
        return { paths, xml: { attributes: {} } };
    }
}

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

const overrides = {
    '../ext/earcut.js': { default: () => [] },
    '../ext/clip2.esm.js': { ClipperLib: spyClipperLib },
    '../ext/three.js': { THREE: { SVGLoader: MockSVGLoader } },
};
const polyMod = await loadReal(new URL('../src/geo/polygon.js', import.meta.url), overrides);
const dxfMod = await loadReal(new URL('../src/load/dxf.js', import.meta.url), overrides);
const svgMod = await loadReal(new URL('../src/load/svg.js', import.meta.url), overrides);
const { newPolygon } = polyMod.namespace;

// --- geo-04: rotate updates cached bounds and nested inner holes ---
const rectWithHole = newPolygon()
    .centerRectangle({ x: 0, y: 0, z: 0 }, 20, 10)
    .addInner(newPolygon().centerRectangle({ x: 5, y: 0, z: 0 }, 2, 2));
assert.equal(rectWithHole.bounds.width(), 20);
rectWithHole.rotate(90);
assert.ok(Math.abs(rectWithHole.bounds.width() - 10) < 1e-4, `rotated bounds width should be 10, got ${rectWithHole.bounds.width()}`);
assert.ok(Math.abs(rectWithHole.bounds.height() - 20) < 1e-4);
const holeAvg = rectWithHole.inner[0].average();
assert.ok(Math.abs(holeAvg.x) < 1e-4 && Math.abs(Math.abs(holeAvg.y) - 5) < 1e-4, `rotated hole center unexpected: ${JSON.stringify(holeAvg)}`);

// --- geo-12: clean() preserves open polyline endpoints and order without calling Clipper ---
cleanPolygonCalls = 0;
const openA = newPolygon().setOpen().add(0, 0, 0).add(5, 0, 0).add(5, 5, 0).add(-5, 0, 0).clean();
assert.equal(cleanPolygonCalls, 0, 'open clean must bypass Clipper.CleanPolygon');
assert.deepEqual(
    openA.points.map(p => [p.x, p.y]),
    [[0, 0], [5, 0], [5, 5], [-5, 0]],
    'open polyline clean must preserve endpoints and order'
);
assert.equal(openA.open, true);

const openGap = newPolygon().setOpen().add(0, 0, 0).add(0, 1, 0).add(10, 1, 0).add(10, 0, 0).add(0.001, 0, 0).clean();
assert.equal(cleanPolygonCalls, 0, 'open gap clean must bypass Clipper.CleanPolygon');
assert.equal(openGap.points.length, 5, 'open gap polyline must keep all 5 points');
assert.deepEqual([openGap.points[0].x, openGap.points[0].y], [0, 0]);
assert.deepEqual([openGap.points.at(-1).x, openGap.points.at(-1).y], [0.001, 0]);

// Drops interior duplicate and collinear vertex while preserving endpoints
const openCollinear = newPolygon().setOpen().add(0, 0, 0).add(0, 0, 0).add(5, 0, 0).add(10, 0, 0).add(10, 5, 0).clean();
assert.deepEqual(openCollinear.points.map(p => [p.x, p.y]), [[0, 0], [10, 0], [10, 5]]);

// Closed-path clean() still routes through real Clipper.CleanPolygon
cleanPolygonCalls = 0;
const closedCleaned = newPolygon().add(0, 0, 0).add(5, 0, 0).add(10, 0, 0).add(10, 10, 0).add(0, 10, 0).clean();
assert.equal(cleanPolygonCalls, 1, 'closed clean must invoke Clipper.CleanPolygon');
assert.equal(closedCleaned.open, false);
assert.equal(closedCleaned.points.length, 4, 'real Clipper CleanPolygon drops collinear closed-ring vertex');

// --- geo-12 loader check: DXF open LWPOLYLINE and STITCHED path call setOpen(true) before clean() ---
const dxfOpenLwpoly = [
    '0', 'SECTION', '2', 'ENTITIES',
    '0', 'LWPOLYLINE', '70', '0',
    '10', '0', '20', '0',
    '10', '5', '20', '0',
    '10', '5', '20', '5',
    '10', '-5', '20', '0',
    '0', 'ENDSEC', '0', 'EOF',
].join('\n');
cleanPolygonCalls = 0;
const dxfLwRes = dxfMod.namespace.parse(dxfOpenLwpoly, { flat: true });
assert.equal(cleanPolygonCalls, 0, 'DXF open LWPOLYLINE must setOpen(true) before clean()');
assert.equal(dxfLwRes.length, 1);
assert.equal(dxfLwRes[0].open, true);
assert.deepEqual(
    dxfLwRes[0].points.map(p => [p.x, p.y]),
    [[0, 0], [5, 0], [5, 5], [-5, 0]],
    'DXF open LWPOLYLINE must preserve vertex order and endpoints'
);

// Two connected LINE entities plus a third form an open STITCHED path with 4 vertices
const dxfOpenStitched = [
    '0', 'SECTION', '2', 'ENTITIES',
    '0', 'LINE', '10', '0', '20', '0', '11', '5', '21', '0',
    '0', 'LINE', '10', '5', '20', '0', '11', '5', '21', '5',
    '0', 'LINE', '10', '5', '20', '5', '11', '-5', '21', '0',
    '0', 'ENDSEC', '0', 'EOF',
].join('\n');
cleanPolygonCalls = 0;
const dxfStitchedRes = dxfMod.namespace.parse(dxfOpenStitched, { flat: true });
assert.equal(cleanPolygonCalls, 0, 'DXF open STITCHED path must setOpen(true) before clean()');
assert.equal(dxfStitchedRes.length, 1);
assert.equal(dxfStitchedRes[0].open, true);
assert.deepEqual(
    dxfStitchedRes[0].points.map(p => [p.x, p.y]),
    [[0, 0], [5, 0], [5, 5], [-5, 0]],
    'DXF open STITCHED path must preserve vertex order and endpoints'
);

// Closed DXF LWPOLYLINE still uses Clipper.CleanPolygon
const dxfClosedLwpoly = [
    '0', 'SECTION', '2', 'ENTITIES',
    '0', 'LWPOLYLINE', '70', '1',
    '10', '0', '20', '0',
    '10', '5', '20', '0',
    '10', '10', '20', '0',
    '10', '10', '20', '10',
    '10', '0', '20', '10',
    '0', 'ENDSEC', '0', 'EOF',
].join('\n');
cleanPolygonCalls = 0;
const dxfClosedRes = dxfMod.namespace.parse(dxfClosedLwpoly, { flat: true });
assert.equal(cleanPolygonCalls, 1, 'DXF closed LWPOLYLINE must still use Clipper.CleanPolygon');
assert.equal(dxfClosedRes.length, 1);
assert.equal(dxfClosedRes[0].open, false);

// --- geo-12 loader check: SVG open <polyline> calls setOpen(true) before clean() ---
cleanPolygonCalls = 0;
const svgOpenRes = svgMod.namespace.parse('<svg><polyline points="0,2 5,2 5,5 -5,1"/></svg>', { flat: true });
assert.equal(cleanPolygonCalls, 0, 'SVG open polyline must setOpen(true) before clean()');
assert.equal(svgOpenRes.length, 1);
assert.equal(svgOpenRes[0].open, true);
assert.deepEqual(
    svgOpenRes[0].points.map(p => [p.x, p.y]),
    [[0, -2], [5, -2], [5, -5], [-5, -1]],
    'SVG open polyline must preserve flipped-Y endpoints and vertex order'
);

// Closed SVG <polygon> still uses Clipper.CleanPolygon
cleanPolygonCalls = 0;
const svgClosedRes = svgMod.namespace.parse('<svg><polygon points="0,0 10,0 10,10 0,10 0,0"/></svg>', { flat: true });
assert.equal(cleanPolygonCalls, 1, 'SVG closed polygon must still use Clipper.CleanPolygon');
assert.equal(svgClosedRes.length, 1);
assert.equal(svgClosedRes[0].open, false);

// --- geo-15: isEquivalent handles undefined inner and checks holes before circularity shortcut ---
const r1 = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 10, 10);
const r2 = r1.clone(true).addInner(newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 2, 2));
assert.equal(r1.inner, undefined);
assert.equal(r1.isEquivalent(r2, true), false, 'solid vs holed rectangle must not throw and must be false');

const c1 = newPolygon().centerCircle({ x: 0, y: 0, z: 0 }, 10, 64);
const c2 = c1.clone(true).addInner(newPolygon().centerCircle({ x: 0, y: 0, z: 0 }, 5, 32));
assert.equal(c1.isEquivalent(c2, true), false, 'solid circle vs hollow circle must be false with recurse=true');
assert.equal(c2.isEquivalent(c2.clone(true), true), true, 'identical hollow circles must still match');

// --- geo-16: segment() preserves open endpoint, tags mark=true endpoint, and linearly interpolates Z ---
const ramp = newPolygon().setOpen().add(0, 0, 0).add(3, 0, 3).add(6, 0, 6).segment(1, true);
assert.equal(ramp.points.length, 7, 'open ramp segmented by 1 must keep all 7 points');
assert.deepEqual(
    ramp.points.map(p => [p.x, p.z]),
    [[0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6]]
);
assert.equal(ramp.points.at(-1).segment.x, 6, 'mark=true must tag final open endpoint with its source point');

const twoPt = newPolygon().setOpen().add(0, 0, 0).add(2, 0, 2).segment(1);
assert.equal(twoPt.points.length, 3, '2-point open segment inserting 1 point must return 3 points');
assert.deepEqual(twoPt.points.map(p => [p.x, p.z]), [[0, 0], [1, 1], [2, 2]]);

// Closed polygon sloped Z interpolation
const slopedClosed = newPolygon().add(0, 0, 0).add(3, 0, 3).add(3, 3, 6).segment(1);
assert.ok(Math.abs(slopedClosed.points[1].z - 1) < 1e-6 && Math.abs(slopedClosed.points[2].z - 2) < 1e-6, 'closed polygon segment must interpolate Z linearly');

console.log('geo-polygon-ops: all assertions passed');

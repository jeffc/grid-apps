// Run with: node --experimental-vm-modules test/load-dxf-svg-dedup.mjs
// Verify DXF and SVG deduplication keeps one copy of each distinct polygon,
// places duplicates after a distinct index-0 polygon to catch iteration-0 early return,
// and deduplicates before real polygons.nest() so duplicate outer frames keep enclosed holes (load-03).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
globalThis.self = globalThis;
await import('../src/add/array.js');
await import('../src/add/class.js');
const { THREE } = await import('../src/ext/three.js');
globalThis.THREE = THREE;
await import('../src/ext/clip2.js');
const { newPoint } = await import('../src/geo/point.js');
const { newPolygon } = await import('../src/geo/polygon.js');
const { polygons } = await import('../src/geo/polygons.js');
const { parse: parseDxf } = await import('../src/load/dxf.js');

function sortedBounds(polys) {
    return polys
        .map(p => [p.bounds.minx, p.bounds.maxx, p.bounds.miny, p.bounds.maxy])
        .sort((a, b) => a[0] - b[0] || a[2] - b[2]);
}

const lwRect = (x0, y0, w, h) => [
    '0', 'LWPOLYLINE', '70', '1',
    '10', String(x0), '20', String(y0),
    '10', String(x0 + w), '20', String(y0),
    '10', String(x0 + w), '20', String(y0 + h),
    '10', String(x0), '20', String(y0 + h),
].join('\n');

// 1. DXF: two identical squares -> 1 polygon at [0..10, 0..10].
const twoSameDxf = `0\nSECTION\n2\nENTITIES\n${lwRect(0, 0, 10, 10)}\n${lwRect(0, 0, 10, 10)}\n0\nENDSEC\n0\nEOF\n`;
const twoSameRes = parseDxf(twoSameDxf, { flat: true, soup: true });
assert.equal(twoSameRes.length, 1, `expected 1 DXF polygon, got ${twoSameRes.length}`);
assert.deepEqual(sortedBounds(twoSameRes), [[0, 10, 0, 10]]);

// DXF: distinct polygon at index 0, duplicate pair at indices 1 and 2 -> 2 polygons with exact bounds.
const threeWithDupesDxf = `0\nSECTION\n2\nENTITIES\n${lwRect(0, 0, 10, 10)}\n${lwRect(20, 0, 10, 10)}\n${lwRect(20, 0, 10, 10)}\n0\nENDSEC\n0\nEOF\n`;
const threeRes = parseDxf(threeWithDupesDxf, { flat: true, soup: true });
assert.equal(threeRes.length, 2, `expected 2 DXF polygons, got ${threeRes.length}`);
assert.deepEqual(sortedBounds(threeRes), [[0, 10, 0, 10], [20, 30, 0, 10]]);

// DXF: duplicate 20x20 outer frames with an enclosed 4x4 hole -> 1 outer polygon with 1 hole.
const dxfOuterWithHole = `0\nSECTION\n2\nENTITIES\n${lwRect(0, 0, 20, 20)}\n${lwRect(0, 0, 20, 20)}\n${lwRect(2, 2, 4, 4)}\n0\nENDSEC\n0\nEOF\n`;
const dxfNested = parseDxf(dxfOuterWithHole, { flat: true, soup: true });
assert.equal(dxfNested.length, 1, `expected 1 outer DXF polygon, got ${dxfNested.length}`);
assert.deepEqual(sortedBounds(dxfNested), [[0, 20, 0, 20]]);
assert.equal(dxfNested[0].inner?.length, 1, `expected 1 inner DXF hole, got ${dxfNested[0].inner?.length}`);
assert.deepEqual(sortedBounds(dxfNested[0].inner), [[2, 6, 2, 6]]);

// 2. SVG: use real geometry + real polygons.nest(), mocking only THREE.SVGLoader (no browser DOM in Node).
const rectSubPath = (x0, y0, w, h) => ({
    curves: [
        { type: 'LineCurve', getLength: () => w, getPoints: () => [{ x: x0, y: y0 }, { x: x0 + w, y: y0 }] },
        { type: 'LineCurve', getLength: () => h, getPoints: () => [{ x: x0 + w, y: y0 }, { x: x0 + w, y: y0 + h }] },
        { type: 'LineCurve', getLength: () => w, getPoints: () => [{ x: x0 + w, y: y0 + h }, { x: x0, y: y0 + h }] },
        { type: 'LineCurve', getLength: () => h, getPoints: () => [{ x: x0, y: y0 + h }, { x: x0, y: y0 }] },
    ],
});
const makeSvgPath = (x0, y0, w, h) => ({
    userData: { node: { nodeName: 'rect' }, style: {} },
    subPaths: [rectSubPath(x0, y0, w, h)],
    toShapes: () => [],
});

let svgPathsFixture = [];
const svgSrc = await readFile(new URL('../src/load/svg.js', import.meta.url), 'utf8');
const svgMod = new vm.SourceTextModule(svgSrc);
await svgMod.link(specifier => {
    const mocks = {
        '../geo/point.js': { newPoint },
        '../geo/polygon.js': { newPolygon },
        '../geo/polygons.js': { polygons },
        '../ext/three.js': {
            THREE: {
                SVGLoader: class {
                    parse() {
                        return { xml: { attributes: {} }, paths: svgPathsFixture };
                    }
                },
            },
        },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected svg import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await svgMod.evaluate();

// SVG: distinct polygon at index 0, duplicate pair at indices 1 and 2 -> 2 polygons with exact bounds.
// Note svg.js negates Y coordinates when building polygons.
svgPathsFixture = [
    makeSvgPath(0, 0, 10, 10),
    makeSvgPath(20, 0, 10, 10),
    makeSvgPath(20, 0, 10, 10),
];
const svgThreeRes = svgMod.namespace.parse('<svg/>', { flat: true, soup: true });
assert.equal(svgThreeRes.length, 2, `expected 2 SVG polygons, got ${svgThreeRes.length}`);
assert.deepEqual(sortedBounds(svgThreeRes), [[0, 10, -10, 0], [20, 30, -10, 0]]);

// SVG: duplicate 20x20 outer frames with an enclosed 4x4 hole -> 1 outer polygon with 1 hole.
svgPathsFixture = [
    makeSvgPath(0, 0, 20, 20),
    makeSvgPath(0, 0, 20, 20),
    makeSvgPath(2, 2, 4, 4),
];
const svgNested = svgMod.namespace.parse('<svg/>', { flat: true, soup: true });
assert.equal(svgNested.length, 1, `expected 1 outer SVG polygon, got ${svgNested.length}`);
assert.deepEqual(sortedBounds(svgNested), [[0, 20, -20, 0]]);
assert.equal(svgNested[0].inner?.length, 1, `expected 1 inner SVG hole, got ${svgNested[0].inner?.length}`);
assert.deepEqual(sortedBounds(svgNested[0].inner), [[2, 6, -6, -2]]);

console.log('load-dxf-svg-dedup: all checks passed');

// Run with: node --experimental-vm-modules test/laser-svg-dxf.mjs
// Verify SVG viewBox/Y shift and inches scaling (laser-02), ctOutZColor non-white strokes (laser-14),
// and DXF open/closed flags, $INSUNITS/inches scaling, point.zi precedence, and LASER-only stack Z (laser-15).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

function makePoint(x, y, z = 0, zi = undefined) {
    const point = {
        x, y, z,
        clone() { return makePoint(this.x, this.y, this.z, this.zi); },
    };
    if (zi !== undefined) {
        point.zi = zi;
    }
    return point;
}
function makeBounds() {
    return {
        minx: Infinity, maxx: -Infinity, miny: Infinity, maxy: -Infinity,
        update(pt) {
            this.minx = Math.min(this.minx, pt.x);
            this.maxx = Math.max(this.maxx, pt.x);
            this.miny = Math.min(this.miny, pt.y);
            this.maxy = Math.max(this.maxy, pt.y);
        },
    };
}

// Parse DXF group-code/value line pairs into header $INSUNITS and per-POLYLINE vertex records.
function parseDxf(dxfText) {
    const lines = dxfText.split('\n');
    const pairs = [];
    for (let i = 0; i + 1 < lines.length; i += 2) {
        pairs.push([lines[i].trim(), lines[i + 1].trim()]);
    }
    let insunits = undefined;
    const polylines = [];
    let currentPoly = null;
    let currentVertex = null;
    for (let i = 0; i < pairs.length; i++) {
        const [code, value] = pairs[i];
        if (code === '9' && value === '$INSUNITS' && i + 1 < pairs.length && pairs[i + 1][0] === '70') {
            insunits = Number(pairs[i + 1][1]);
            continue;
        }
        if (code === '0' && value === 'POLYLINE') {
            currentPoly = { flag: undefined, vertices: [] };
            currentVertex = null;
            polylines.push(currentPoly);
        } else if (code === '0' && value === 'VERTEX' && currentPoly) {
            currentVertex = { x: undefined, y: undefined, z: undefined };
            currentPoly.vertices.push(currentVertex);
        } else if (code === '0' && value === 'SEQEND') {
            currentPoly = null;
            currentVertex = null;
        } else if (currentVertex) {
            if (code === '10') currentVertex.x = Number(value);
            if (code === '20') currentVertex.y = Number(value);
            if (code === '30') currentVertex.z = Number(value);
        } else if (currentPoly && code === '70') {
            currentPoly.flag = Number(value);
        }
    }
    return { insunits, polylines };
}

const source = await readFile(new URL('../src/kiri/mode/laser/init-work.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const mocks = {
    '../../../geo/base.js': { base: { util: { round: (n, d) => Number(n.toFixed(d)) } } },
    '../../app/pack.js': { Packer: class {} },
    '../../../geo/bounds.js': { newBounds: makeBounds },
    '../../../geo/point.js': { newPoint: makePoint },
    '../../core/print.js': { newPrint: () => ({}) },
    '../../../geo/polygons.js': { polygons: {} },
    '../../core/render.js': { render: {} },
    '../../../geo/slicer.js': { slicer: {} },
    '../../core/slice.js': { newSlice: () => ({}) },
    '../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../../load/obj.js': { encode: () => '' },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await mod.evaluate();
const { LASER } = mod.namespace;

const baseDevice = { bedWidth: 300, bedDepth: 300 };
const baseProc = {
    ctOriginCenter: true, ctOriginBounds: false, ctOriginOffX: 0, ctOriginOffY: 0,
    outputInvertX: false, outputInvertY: false, ctOutInches: false, ctOutStack: false, ctOutZColor: false,
    ctOutShaper: false,
};

function squareLayer(x0, y0, x1, y1, z = 0, zi = undefined) {
    return [
        { point: makePoint(x0, y0, z, zi), emit: 0 },
        { point: makePoint(x1, y0, z, zi), emit: 1 },
        { point: makePoint(x1, y1, z, zi), emit: 1 },
        { point: makePoint(x0, y1, z, zi), emit: 1 },
        { point: makePoint(x0, y0, z, zi), emit: 1 },
    ];
}

// --- laser-02: centered rectangle stays completely inside [0, 40.2] x [0, 40.2] ---
const ctrSvg = LASER.exportSVG(
    { mode: 'LASER', device: baseDevice, process: baseProc },
    [squareLayer(-20.1, -20.1, 20.1, 20.1)]
);
assert.ok(ctrSvg.includes('viewBox="0 0 40.2 40.2"'), ctrSvg);
const ptsMatch = ctrSvg.match(/points="([^"]+)"/);
assert.ok(ptsMatch);
for (const pair of ptsMatch[1].split(' ')) {
    const [x, y] = pair.split(',').map(Number);
    assert.ok(x >= 0 && x <= 40.2, `X out of viewBox: ${x}`);
    assert.ok(y >= 0 && y <= 40.2, `Y out of viewBox: ${y}`);
}

// ctOriginBounds with negative offsets stays inside viewBox with no negative Y
const offSvg = LASER.exportSVG({
    mode: 'LASER',
    device: baseDevice,
    process: { ...baseProc, ctOriginCenter: false, ctOriginBounds: true, ctOriginOffX: -10, ctOriginOffY: -5 },
}, [squareLayer(0, 0, 40, 40)]);
const offPts = offSvg.match(/points="([^"]+)"/)[1].split(' ').map(s => s.split(',').map(Number));
for (const [x, y] of offPts) {
    assert.ok(x >= 0 && x <= 40 && y >= 0 && y <= 40, `offset point out of viewBox: ${x},${y}`);
}

// exportSVG with ctOutInches=true scales width, height, viewBox, and vertex coordinates by 1/25.4
const inchSvg = LASER.exportSVG({
    mode: 'LASER',
    device: baseDevice,
    process: { ...baseProc, ctOriginCenter: false, ctOriginBounds: true, ctOutInches: true },
}, [squareLayer(0, 0, 50.8, 25.4)]);
assert.ok(inchSvg.includes('width="2in" height="1in" viewBox="0 0 2 1"'), inchSvg);
const inchPts = inchSvg.match(/points="([^"]+)"/)[1].split(' ').map(s => s.split(',').map(Number));
assert.deepEqual(inchPts, [
    [0, 1],
    [2, 1],
    [2, 0],
    [0, 0],
    [0, 1],
]);

// exportSVG prefers inverted shaper Z (point.zi) over point.z when ctOutStack is enabled
const shaperSvg = LASER.exportSVG({
    mode: 'LASER',
    device: baseDevice,
    process: { ...baseProc, ctOriginCenter: false, ctOriginBounds: true, ctOutStack: true, ctOutShaper: true },
}, [squareLayer(0, 0, 25.4, 25.4, 1.5, 4.25)]);
assert.ok(shaperSvg.includes('shaper:cutDepth="4.25mm"'), `expected point.zi depth in SVG: ${shaperSvg}`);
assert.ok(!shaperSvg.includes('shaper:cutDepth="1.50mm"'), `must not fall back to point.z when point.zi is set: ${shaperSvg}`);

// --- laser-14: ctOutZColor never emits #ffffff for 1-layer or final layer of 3-layer SVG ---
const svg1 = LASER.exportSVG(
    { mode: 'LASER', device: baseDevice, process: { ...baseProc, ctOutZColor: true } },
    [squareLayer(0, 0, 10, 10, 0)]
);
assert.ok(!svg1.includes('#ffffff'), `1-layer SVG must not emit #ffffff: ${svg1}`);
assert.ok(svg1.includes('stroke="#000000"'));

const svg3 = LASER.exportSVG(
    { mode: 'LASER', device: baseDevice, process: { ...baseProc, ctOutZColor: true } },
    [
        squareLayer(0, 0, 10, 10, 0),
        squareLayer(0, 0, 10, 10, 2),
        squareLayer(0, 0, 10, 10, 4),
    ]
);
const strokes = [...svg3.matchAll(/stroke="([^"]+)"/g)].map(m => m[1]);
assert.deepEqual(strokes, ['#000000', '#555555', '#aaaaaa']);

// --- laser-15: DXF open flag 0 vs closed 1, $INSUNITS/inches X/Y/Z scaling, and point.zi ---
const openLayer = [
    { point: makePoint(0, 0, 2), emit: 0 },
    { point: makePoint(25.4, 0, 2), emit: 1 },
    { point: makePoint(25.4, 25.4, 2), emit: 1 },
];
const dxfStackedInches = parseDxf(LASER.exportDXF({
    mode: 'LASER',
    device: baseDevice,
    process: { ...baseProc, ctOriginCenter: false, ctOriginBounds: true, ctOutInches: true, ctOutStack: true },
}, [openLayer, squareLayer(0, 0, 25.4, 25.4, 5.08)]));
assert.equal(dxfStackedInches.insunits, 1, 'inches DXF must set $INSUNITS to 1');
assert.equal(dxfStackedInches.polylines.length, 2, 'expected 2 DXF polylines');
assert.equal(dxfStackedInches.polylines[0].flag, 0, 'open path must get flag 0');
assert.deepEqual(dxfStackedInches.polylines[0].vertices, [
    { x: 0, y: 0, z: 0.0787 },
    { x: 1, y: 0, z: 0.0787 },
    { x: 1, y: 1, z: 0.0787 },
]);
assert.equal(dxfStackedInches.polylines[1].flag, 1, 'closed square must get flag 1');
assert.deepEqual(dxfStackedInches.polylines[1].vertices, [
    { x: 0, y: 0, z: 0.2 },
    { x: 1, y: 0, z: 0.2 },
    { x: 1, y: 1, z: 0.2 },
    { x: 0, y: 1, z: 0.2 },
    { x: 0, y: 0, z: 0.2 },
]);

// point.zi takes precedence over point.z in stacked DXF export
const dxfInvertedZ = parseDxf(LASER.exportDXF({
    mode: 'LASER',
    device: baseDevice,
    process: { ...baseProc, ctOriginCenter: false, ctOriginBounds: true, ctOutInches: false, ctOutStack: true },
}, [squareLayer(0, 0, 10, 10, 2, 6.5)]));
assert.equal(dxfInvertedZ.insunits, 4, 'mm DXF must set $INSUNITS to 4');
assert.equal(dxfInvertedZ.polylines.length, 1);
for (const vertex of dxfInvertedZ.polylines[0].vertices) {
    assert.equal(vertex.z, 6.5, 'DXF must export point.zi when present');
}

// Non-stacked LASER DXF omits group code 30 on all vertices
const dxfMm = parseDxf(LASER.exportDXF(
    { mode: 'LASER', device: baseDevice, process: baseProc },
    [squareLayer(0, 0, 10, 10, 3)]
));
assert.equal(dxfMm.insunits, 4, 'mm DXF must set $INSUNITS to 4');
assert.equal(dxfMm.polylines.length, 1);
for (const vertex of dxfMm.polylines[0].vertices) {
    assert.equal(vertex.z, undefined, 'non-stacked DXF must omit group code 30');
}

// DRAG mode ignores ctOutStack and omits group code 30 on all vertices
const dxfDrag = parseDxf(LASER.exportDXF(
    { mode: 'DRAG', device: baseDevice, process: { ...baseProc, ctOutStack: true } },
    [squareLayer(0, 0, 10, 10, 3, 7)]
));
assert.equal(dxfDrag.insunits, 4, 'DRAG mm DXF must set $INSUNITS to 4');
assert.equal(dxfDrag.polylines.length, 1);
for (const vertex of dxfDrag.polylines[0].vertices) {
    assert.equal(vertex.z, undefined, 'DRAG DXF must not emit group code 30 even when ctOutStack is true');
}

console.log('laser-svg-dxf: all assertions passed');

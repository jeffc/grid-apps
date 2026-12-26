// Run with: node --experimental-vm-modules test/laser-export-elements.mjs
// Verify exportElements immutability (laser-05), +/-Infinity bounds (laser-08), and slice/export thick propagation (laser-16).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = globalThis;

function makePoint(x, y, z = 0) {
    return {
        x, y, z,
        clone() { return makePoint(this.x, this.y, this.z); },
        move(delta) { this.x += delta.x; this.y += delta.y; this.z += delta.z; return this; },
        distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); },
    };
}

function makePoly(z = 0) {
    const points = [makePoint(0, 0, z), makePoint(10, 0, z), makePoint(10, 10, z), makePoint(0, 10, z)];
    return {
        points,
        inner: [],
        open: false,
        bounds: { minx: 0, maxx: 10, miny: 0, maxy: 10 },
        clone() { return makePoly(z); },
        setZ(nz) { this.points.forEach(pt => { pt.z = nz; }); return this; },
        move(delta) { this.points.forEach(pt => pt.move(delta)); return this; },
        area() { return 100; },
    };
}

let slicerZInputs = [0, 0.001, 2.002, 4.003];

const source = await readFile(new URL('../src/kiri/mode/laser/init-work.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const mocks = {
    '../../../geo/base.js': { base: { util: { round: (n, d) => Number(n.toFixed(d)) } } },
    '../../app/pack.js': {
        Packer: class {
            pack(tiles) {
                tiles.forEach(tile => { tile.fit = { x: 0, y: 0 }; });
                return { max: { w: 100, h: 100 } };
            }
        },
    },
    '../../../geo/bounds.js': {
        newBounds: () => {
            const b = {
                minx: Infinity, maxx: -Infinity, miny: Infinity, maxy: -Infinity,
                merge(o) {
                    if (!o) return;
                    if (o.minx < b.minx) b.minx = o.minx;
                    if (o.maxx > b.maxx) b.maxx = o.maxx;
                    if (o.miny < b.miny) b.miny = o.miny;
                    if (o.maxy > b.maxy) b.maxy = o.maxy;
                },
                update(pt) {
                    if (pt.x < b.minx) b.minx = pt.x;
                    if (pt.x > b.maxx) b.maxx = pt.x;
                    if (pt.y < b.miny) b.miny = pt.y;
                    if (pt.y > b.maxy) b.maxy = pt.y;
                },
                width() { return isFinite(b.minx) ? b.maxx - b.minx : 0; },
                height() { return isFinite(b.miny) ? b.maxy - b.miny : 0; },
            };
            return b;
        },
    },
    '../../../geo/point.js': { newPoint: makePoint },
    '../../core/print.js': {
        newPrint: (settings) => ({
            settings,
            polyPrintPath(poly, currentPos, group) {
                poly.points.forEach(pt => group.push({ point: pt.clone(), emit: 1 }));
                return poly.points.at(-1);
            },
        }),
    },
    '../../../geo/polygons.js': { polygons: { nest: groups => groups } },
    '../../core/render.js': { render: { path: output => output } },
    '../../../geo/slicer.js': {
        slicer: {
            // Match src/geo/slicer.js:128-133 contract: invoke zGen, then round zIndexes to 3 decimals
            async slice(points, opts) {
                let zIndexes = opts.zGen({
                    zMin: opts.zMin,
                    zMax: opts.zMax,
                    zIndexes: slicerZInputs.slice(),
                });
                zIndexes = zIndexes.map(v => v.round(3));
                return {
                    slices: zIndexes.map(z => ({ z, lines: [], groups: [makePoly(z)] })),
                };
            },
        },
    },
    '../../core/slice.js': {
        newSlice: (z) => ({
            z,
            tops: [],
            addTops(tops) { this.tops = tops; return this; },
            output() {
                const layerApi = {
                    setLayer() { return layerApi; },
                    addPolys() { return layerApi; },
                };
                return layerApi;
            },
        }),
    },
    '../../../geo/polygon.js': { newPolygon: makePoly },
    '../../../load/obj.js': { encode: () => '' },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await mod.evaluate();
const { LASER } = mod.namespace;

function makeSquare(x0, y0, x1, y1, thick) {
    const layer = [
        { point: makePoint(x0, y0, 0), emit: 0 },
        { point: makePoint(x1, y0, 0), emit: 1 },
        { point: makePoint(x1, y1, 0), emit: 1 },
        { point: makePoint(x0, y1, 0), emit: 1 },
        { point: makePoint(x0, y0, 0), emit: 1 },
    ];
    if (thick !== undefined) layer.thick = thick;
    return [layer];
}

// --- laser-05: repeated exports produce byte-identical output with bed-origin + inversions ---
const settingsRepeat = {
    mode: 'LASER',
    controller: { dark: false },
    device: { bedWidth: 300, bedDepth: 300, gcodeSpace: true, gcodePre: [], gcodePost: [], gcodeLaserOn: ['M106 S{power}'], gcodeLaserOff: ['M107'] },
    process: {
        ctOutPower: 100, ctOutSpeed: 1000, ctOriginCenter: false, ctOriginBounds: false,
        outputInvertX: true, outputInvertY: true, ctOriginOffX: 5, ctOriginOffY: -3,
        ctOutLayer: false, ctOutTileSpacing: 1, ctSliceSingle: false, ctSliceHeight: 0,
        ctSliceHeightMin: 0, ctSliceKerf: 0, ctOmitInner: false, ctOutStack: false,
        ctOutMerged: false, ctOutGroup: true, ctOutMark: false, ctOutShaper: false,
    },
};
const dataRepeat = makeSquare(-10, -10, 10, 10);
const gcode1 = LASER.exportGCode(settingsRepeat, dataRepeat);
const gcode2 = LASER.exportGCode(settingsRepeat, dataRepeat);
assert.equal(gcode1, gcode2, 'repeated exportGCode calls must be byte-identical');
assert.equal(dataRepeat[0][0].point.x, -10, 'caller input points must remain unmutated');

// --- laser-08: strictly positive and strictly negative coordinates exclude (0,0) from bounds ---
const posData = makeSquare(10, 20, 50, 60);
const posSvg = LASER.exportSVG({
    ...settingsRepeat,
    process: { ...settingsRepeat.process, outputInvertX: false, outputInvertY: false, ctOriginBounds: true, ctOriginCenter: false, ctOriginOffX: 0, ctOriginOffY: 0 },
}, posData);
assert.ok(posSvg.includes('viewBox="0 0 40 40"'), `expected 40x40 viewBox for [10..50,20..60], got ${posSvg}`);

const posGcode = LASER.exportGCode({
    ...settingsRepeat,
    process: { ...settingsRepeat.process, outputInvertX: false, outputInvertY: false, ctOriginBounds: true, ctOriginCenter: false, ctOriginOffX: 0, ctOriginOffY: 0 },
}, posData);
assert.ok(posGcode.includes('G0 X0.000 Y0.000'), 'ctOriginBounds shifts [10..50,20..60] min to (0,0)');

const ctrGcode = LASER.exportGCode({
    ...settingsRepeat,
    process: { ...settingsRepeat.process, outputInvertX: false, outputInvertY: false, ctOriginBounds: false, ctOriginCenter: true, ctOriginOffX: 0, ctOriginOffY: 0 },
}, posData);
assert.ok(ctrGcode.includes('G0 X-20.000 Y-20.000'), 'ctOriginCenter centers [10..50,20..60] to [-20..20]');

const negSvg = LASER.exportSVG({
    ...settingsRepeat,
    process: { ...settingsRepeat.process, outputInvertX: false, outputInvertY: false, ctOriginBounds: true, ctOriginCenter: false, ctOriginOffX: 0, ctOriginOffY: 0 },
}, makeSquare(-50, -60, -10, -20));
assert.ok(negSvg.includes('viewBox="0 0 40 40"'), `expected 40x40 viewBox for [-50..-10,-60..-20], got ${negSvg}`);

// Empty output resets +/-Infinity bounds to 0x0 instead of Infinity
const emptySvg = LASER.exportSVG({
    ...settingsRepeat,
    process: { ...settingsRepeat.process, outputInvertX: false, outputInvertY: false, ctOriginBounds: true, ctOriginCenter: false, ctOriginOffX: 0, ctOriginOffY: 0 },
}, []);
assert.ok(emptySvg.includes('viewBox="0 0 0 0"'), `expected 0x0 viewBox for empty output, got ${emptySvg}`);

// --- laser-16: real LASER.slice() adaptive midpoints (>3 decimals) compute valid index and positive thick ---
slicerZInputs = [0, 0.001, 2.002, 4.003];
const adaptiveWidget = {
    track: { ignore: false },
    meta: { disabled: false },
    bounds: { min: { z: 0 }, max: { z: 4.003 } },
    getBoundingBox() { return this.bounds; },
    getPoints() { return []; },
    slices: [],
};
await new Promise(resolve => {
    LASER.slice(settingsRepeat, adaptiveWidget, () => {}, resolve);
});
assert.equal(adaptiveWidget.slices.length, 3, 'adaptive slice must produce 3 midpoint slices');
for (const slice of adaptiveWidget.slices) {
    assert.ok(slice.index >= 0, `slice z=${slice.z} must match rounded indices, got index=${slice.index}`);
    assert.ok(Number.isFinite(slice.thick) && slice.thick > 0, `slice z=${slice.z} must have positive finite thick, got ${slice.thick}`);
}
// Midpoints: (0+0.001)/2->0.001, (0.001+2.002)/2->1.001, (2.002+4.003)/2->3.003 (sorted high Z to low Z)
assert.deepEqual(
    adaptiveWidget.slices.map(s => ({ z: s.z, index: s.index, thick: Number(s.thick.toFixed(3)) })),
    [
        { z: 3.003, index: 2, thick: 2.002 },
        { z: 1.001, index: 1, thick: 1.0 },
        { z: 0.001, index: 0, thick: 1.0 },
    ]
);

// Propagate real slice.thick through LASER.prepare() -> exportGCode() / exportSVG()
self.kiri_worker = { current: { mode: 'LASER' } };
const prepared = await LASER.prepare([adaptiveWidget], settingsRepeat, () => {});
assert.equal(prepared.length, 3);
assert.ok(prepared.every(layer => Number.isFinite(layer.thick) && layer.thick > 0), 'sliceEmitObjects must copy slice.thick onto each prepared layer');
const adaptiveGcode = LASER.exportGCode({
    ...settingsRepeat,
    device: { ...settingsRepeat.device, gcodeLaserOn: ['M106 S{power} ; h={thick}'] },
}, prepared);
assert.ok(adaptiveGcode.includes('h=2.002'), `expected h=2.002 in G-code, got ${adaptiveGcode}`);
assert.ok(!adaptiveGcode.includes('2.002000'), `expected clean rounded thick in G-code, got ${adaptiveGcode}`);
assert.ok(!adaptiveGcode.includes('undefined'), 'G-code must not contain undefined {thick}');

const adaptiveSvg = LASER.exportSVG({
    ...settingsRepeat,
    process: { ...settingsRepeat.process, outputInvertX: false, outputInvertY: false, ctOriginBounds: true, ctOriginCenter: false },
}, prepared);
assert.ok(adaptiveSvg.includes('h="2.002"'), `expected h="2.002" in SVG, got ${adaptiveSvg}`);
assert.ok(adaptiveSvg.includes('h="1"'), `expected h="1" in SVG, got ${adaptiveSvg}`);

// Fixed ctSliceHeight sets slice.thick directly
const fixedWidget = {
    track: { ignore: false },
    meta: { disabled: false },
    bounds: { min: { z: 0 }, max: { z: 6 } },
    getBoundingBox() { return this.bounds; },
    getPoints() { return []; },
    slices: [],
};
await new Promise(resolve => {
    LASER.slice({ ...settingsRepeat, process: { ...settingsRepeat.process, ctSliceHeight: 3 } }, fixedWidget, () => {}, resolve);
});
assert.ok(fixedWidget.slices.length === 2 && fixedWidget.slices.every(s => s.thick === 3), 'fixed ctSliceHeight must set slice.thick = 3');

// --- laser-16: {thick} macro and SVG h attribute receive numeric layer.thick ---
const thickData = makeSquare(0, 0, 10, 10, 3);
const thickGcode = LASER.exportGCode({
    ...settingsRepeat,
    device: { ...settingsRepeat.device, gcodeLaserOn: ['M106 S{power} ; h={thick}'] },
}, thickData);
assert.ok(thickGcode.includes('h=3'), `expected h=3 in G-code, got ${thickGcode}`);
assert.ok(!thickGcode.includes('undefined'), 'G-code must not contain undefined {thick}');

const thickSvg = LASER.exportSVG({
    ...settingsRepeat,
    process: { ...settingsRepeat.process, outputInvertX: false, outputInvertY: false, ctOriginBounds: true, ctOriginCenter: false },
}, thickData);
assert.ok(thickSvg.includes('h="3"'), `expected h="3" in SVG, got ${thickSvg}`);

console.log('laser-export-elements: all assertions passed');

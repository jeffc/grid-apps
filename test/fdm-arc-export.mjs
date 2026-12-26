// Run with: node --experimental-vm-modules test/fdm-arc-export.mjs
// Verify G2/G3 arc export updates lastp/retract/time/distance, clones out.center,
// flips G2<->G3 on single-axis mirroring (fdm-07), and polyPrintPath uses printSpeed
// without extruding on travel into an arc-start vertex (fdm-24).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

if (!Number.prototype.round) {
    Number.prototype.round = function (digits) {
        const scale = 10 ** (digits || 0);
        return Math.round(this * scale) / scale;
    };
}

globalThis.self = {};

function point(x, y, z = 0) {
    return {
        x, y, z,
        move(d) { this.x += d.x || 0; this.y += d.y || 0; this.z += d.z || 0; return this; },
        distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); },
    };
}

// 1. Test fdm-07 against src/kiri/mode/fdm/work/export.js.
const exportSrc = await readFile(new URL('../src/kiri/mode/fdm/work/export.js', import.meta.url), 'utf8');
const exportMod = new vm.SourceTextModule(exportSrc);
await exportMod.link(specifier => {
    const mocks = {
        '../../../../geo/base.js': {
            base: { config: {} },
            util: { round: (n, d) => Number(n.toFixed(d)) },
        },
        '../core/params.js': { getRangeParameters: p => p },
        './init-work.js': { FDM: { extrudeMM: (d, perMM, f) => d * perMM * f, extrudePerMM: () => 0.1 } },
        '../../../../moto/license.js': { version: 'test' },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await exportMod.evaluate();
const { fdm_export } = exportMod.namespace;

const arcCenter = { x: 5, y: 0 };
function buildArcLayer() {
    const layer = [
        { point: point(0, 0, 0.2), emit: 0, speed: 120 },
        { point: point(5, 5, 0.2), emit: 1, speed: 40, center: arcCenter, clockwise: true, distance: 7.854, retract: true },
        { point: point(7, 5, 0.2), emit: 1, speed: 40 },
    ];
    layer.slice = { index: 0 };
    layer.layer = 0;
    layer.height = 0.2;
    layer.z = 0.2;
    layer.print_time = 1;
    return layer;
}

function runExport({ invertX = false, invertY = false, layers = [buildArcLayer()] } = {}) {
    const process = {
        outputSeekrate: 120, outputFeedrate: 40, sliceHeight: 0.2,
        outputRetractDist: 1, outputRetractSpeed: 40,
        outputInvertX: invertX, outputInvertY: invertY,
    };
    const device = {
        bedBelt: false, bedWidth: 200, bedDepth: 200, maxHeight: 200,
        extruders: [{ extOffsetX: 0, extOffsetY: 0, extNozzle: 0.4, extFilament: 1.75 }],
        gcodePre: [], gcodePost: [],
    };
    const print = {
        widgets: [], output: layers, tools: { 0: true }, total_time: 1,
        constReplace: line => line,
        settings: { bounds: { min: { x: 0, y: 0 }, max: { x: 10, y: 10 } }, controller: {}, device, process, filter: { FDM: 'test' }, mode: 'FDM' },
    };
    const chunks = [];
    fdm_export(print, chunk => chunks.push(chunk), () => {});
    return chunks.join('\n');
}

const normalGcode = runExport();
assert.match(normalGcode, /^G2 X105\.0000 Y105\.0000 I5\.0000 J0\.0000 E0\.7854/m);
// Retract on arc endpoint must fire before the next linear move, and the linear move must extrude 2mm (0.2), not chord (5.385mm).
assert.match(normalGcode, /; e-retract 1/);
assert.match(normalGcode, /^G1 X107\.0000 E0\.2000/m);

const mirrorLayer = buildArcLayer();
const mirX1 = runExport({ invertX: true, layers: [mirrorLayer] });
const mirX2 = runExport({ invertX: true, layers: [mirrorLayer] });
assert.match(mirX1, /^G3 X-105\.0000 Y105\.0000 I-5\.0000 J0\.0000/m, 'single-axis X mirror must flip G2 to G3');
assert.match(mirX2, /^G3 X-105\.0000 Y105\.0000 I-5\.0000 J0\.0000/m, 'repeated X mirror export must not mutate out.center');
assert.equal(arcCenter.x, 5, 'out.center.x must remain unchanged');

const mirXY = runExport({ invertX: true, invertY: true });
assert.match(mirXY, /^G2 X-105\.0000 Y-105\.0000 I-5\.0000 J0\.0000/m, 'dual-axis mirror must preserve G2');

// 2. Test fdm-24 against src/kiri/core/print.js polyPrintPath.
const printSrc = await readFile(new URL('../src/kiri/core/print.js', import.meta.url), 'utf8');
const printMod = new vm.SourceTextModule(printSrc);
await printMod.link(specifier => {
    const mocks = {
        '../../geo/paths.js': { arcToPath: () => [] },
        '../../moto/quickjs.js': { createVM: () => ({ eval() {} }) },
        '../../geo/point.js': { newPoint: point },
        '../../geo/polygon.js': { newPolygon: (pts) => ({ points: pts, detectArcs() { return this; } }) },
        '../../geo/base.js': { util: { round: (n, d) => Number(n.toFixed(d)), numOrDefault: (v, d) => v ?? d } },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await printMod.evaluate();

const printer = printMod.namespace.newPrint({
    controller: { devel: false },
    process: { outputFeedrate: 40, outputSeekrate: 120, outputMinSpeed: 10, outputShortPoly: 0, outputCoastDist: 0 },
    device: { extruders: [{ extNozzle: 0.4 }] },
}, []);

const p0 = point(10, 0, 0.2);
p0.arc = { skip: 2, clockwise: true, center: point(0, 0, 0.2) };
const p1 = point(15, 5, 0.2);
const p2 = point(20, 0, 0.2);
const poly = {
    open: true,
    points: [p0, p1, p2],
    first() { return p0; },
    setClockwise() { return this; },
    setCounterClockwise() { return this; },
    findClosestPointTo() { return { index: 0, point: p0 }; },
    perimeter() { return 20; },
};
const out = [];
printer.polyPrintPath(poly, point(0, 0, 0.2), out, { open: true, rate: 40, extrude: 1, tool: 0 });
assert.equal(out.length, 3);
assert.equal(out[0].emit, 0, 'initial travel move to arc start must not extrude');
assert.equal(out[0].speed, 120, 'initial travel move to arc start uses seek speed');
assert.equal(out[1].emit, -1, 'intermediate arc point is display-only');
assert.equal(out[1].speed, 40, 'intermediate arc point uses print speed');
assert.equal(out[2].emit, 1, 'arc end point extrudes');
assert.equal(out[2].speed, 40, 'arc end point uses print speed, not seek speed');

console.log('fdm-arc-export: all checks passed');

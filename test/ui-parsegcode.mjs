// Run with: node --experimental-vm-modules test/ui-parsegcode.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

function makePoint(x, y, z) {
    return {
        x, y, z,
        clone() { return makePoint(this.x, this.y, this.z).setA(this.a); },
        add(o) { return makePoint(this.x + (o.x || 0), this.y + (o.y || 0), this.z + (o.z || 0)); },
        setA(a) { this.a = a; return this; },
        setZ(z) { this.z = z; return this; },
        distTo2D(o) { return Math.hypot(this.x - o.x, this.y - o.y); },
    };
}

let lastArcCall = null;
const src = await readFile(new URL('../src/kiri/core/print.js', import.meta.url), 'utf8');
const ctx = vm.createContext({ console, Math, Date, Object, Array, isNaN, parseFloat, parseInt });
const mod = new vm.SourceTextModule(src, { context: ctx });
const mocks = {
    '../../geo/paths.js': {
        arcToPath(start, end, divs, opts) {
            lastArcCall = { start, end, opts };
            return [makePoint((start.x + end.x) / 2, (start.y + end.y) / 2, end.z)];
        }
    },
    '../../moto/quickjs.js': { createVM: () => Promise.resolve({ eval() {} }) },
    '../../geo/point.js': { newPoint: makePoint },
    '../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../geo/base.js': { util: { numOrDefault: (v, d) => v ?? d } },
};
await mod.link(async spec => {
    const vals = mocks[spec];
    assert.ok(vals, `unexpected import: ${spec}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    }, { context: ctx });
});
await mod.evaluate();
const { newPrint } = mod.namespace;

const makePrint = (extruders = [{ extOffsetX: 0, extOffsetY: 0 }, { extOffsetX: 25, extOffsetY: 5 }]) =>
    newPrint({ controller: {}, device: { extruders }, process: {} }, []);

// 1. G91 relative moves update point immediately, including chained XY and Z increments
{
    const p = makePrint();
    p.parseGCode('G91\nG1 X10 Y5 Z1 E1\nG1 X-4 Y3 Z0.5 E2', null, null, () => {}, { fdm: false });
    const pts = p.output.flat().map(r => [r.point.x, r.point.y, r.point.z]);
    assert.deepEqual(JSON.parse(JSON.stringify(pts)), [[10, 5, 1], [6, 8, 1.5]]);
}

// 2. Multi-extruder T1 offset applies via lowercase xoff.x / xoff.y
{
    const p = makePrint();
    p.parseGCode('T1\nG90\nG1 X30 Y10 E1', null, null, () => {}, { fdm: false });
    const pt = p.output.flat()[0].point;
    assert.equal(pt.x, 5);
    assert.equal(pt.y, 5);
}

// 3. Multi-extruder T1 combined with I/J arc applies xoff once (not doubled) and avoids double dz
{
    const p = makePrint();
    lastArcCall = null;
    p.parseGCode('T1\nG90\nG1 X0 Y0 Z0.2 E1\nG2 X10 Y0 I5 J0', null, null, () => {}, { fdm: true });
    assert.ok(lastArcCall && lastArcCall.opts.center, 'I/J arc center computed');
    const { start, end, opts: { center } } = lastArcCall;
    assert.ok(Math.abs(start.x - (-25)) < 1e-6 && Math.abs(start.y - (-5)) < 1e-6);
    assert.ok(Math.abs(end.x - (-15)) < 1e-6 && Math.abs(end.y - (-5)) < 1e-6);
    assert.ok(Math.abs(center.x - (-20)) < 1e-6 && Math.abs(center.y - (-5)) < 1e-6, `I/J center (${center.x}, ${center.y}) must apply xoff once`);
    assert.ok(Math.abs(center.z - 0.1) < 1e-6, `I/J center.z ${center.z} should be 0.1 (no double dz)`);
}

// 4. Extruding move to X0 is not treated as travel, and bounds include 0
{
    const p = makePrint();
    p.parseGCode('G90\nG1 X10 Y10 Z0.2 E1\nG1 X0 E2', null, null, () => {}, { fdm: true });
    const recs = p.output.flat();
    assert.equal(recs.length, 2);
    assert.equal(recs[1].emit, 1, 'G1 X0 E2 should emit extrusion');
    assert.equal(p.bounds.min.x, 0, 'bounds.min.x should include 0');
}

// 5. Compact R-format arcs: G2 minor, G3 CCW minor, and G2 negative-R major
{
    const p = makePrint();
    p.parseGCode('G90\nG1 X0 Y0 Z0.2 E1\nG2 X10 Y10R10', null, null, () => {}, { fdm: true });
    assert.ok(lastArcCall && lastArcCall.opts.center, 'CW minor arc center computed');
    let { start, end, opts: { center } } = lastArcCall;
    let d1 = Math.hypot(center.x - start.x, center.y - start.y);
    let d2 = Math.hypot(center.x - end.x, center.y - end.y);
    assert.ok(Math.abs(d1 - 10) < 1e-6 && Math.abs(d2 - 10) < 1e-6, `distances ${d1}, ${d2} != 10`);
    assert.ok(Math.abs(center.x - 10) < 1e-6 && Math.abs(center.y - 0) < 1e-6, `CW minor center (${center.x}, ${center.y})`);
    assert.ok(Math.abs(center.z - 0.1) < 1e-6, `center.z ${center.z} should be 0.1 (no double dz)`);

    // G3 CCW minor arc flips center to the left of travel: (0, 10)
    const pCcw = makePrint();
    pCcw.parseGCode('G90\nG1 X0 Y0 Z0.2 E1\nG3 X10 Y10 R10', null, null, () => {}, { fdm: true });
    center = lastArcCall.opts.center;
    assert.ok(Math.abs(center.x - 0) < 1e-6 && Math.abs(center.y - 10) < 1e-6, `CCW minor center (${center.x}, ${center.y})`);

    // Negative R on G2 picks major arc center on opposite side: (0, 10)
    const pMaj = makePrint();
    pMaj.parseGCode('G90\nG1 X0 Y0 Z0.2 E1\nG2 X10 Y10 R-10', null, null, () => {}, { fdm: true });
    center = lastArcCall.opts.center;
    assert.ok(Math.abs(center.x - 0) < 1e-6 && Math.abs(center.y - 10) < 1e-6, `CW major center (${center.x}, ${center.y})`);
}

// 6. Bare M6 does not throw
{
    const p = makePrint();
    p.parseGCode('M6\nM6 T3\nG1 X5 Y5 E1', null, null, () => {}, { fdm: false });
    assert.equal(p.output.flat()[0].tool, 3);
}

// 7. ;LAYER: comments are not corrupted and FDM shifts Z by -height/2 without splitting arcs
{
    const p = makePrint();
    p.parseGCode(';LAYER:0\nG1 X0 Y0 Z0.2 E1\nG1 X10 Y0 E2\n;LAYER:1\nG1 X0 Y0 Z0.4 E3\nG2 X10 Y0 R5', null, null, () => {}, { fdm: true });
    const nonEmpty = p.output.filter(l => l.length > 0);
    assert.equal(nonEmpty.length, 2, `expected 2 layers, got ${nonEmpty.length}`);
    assert.ok(Math.abs(nonEmpty[0][0].point.z - 0.1) < 1e-6, `layer 0 z shifted by -0.1: ${nonEmpty[0][0].point.z}`);
    assert.ok(Math.abs(nonEmpty[0][1].point.z - 0.1) < 1e-6);
    assert.ok(Math.abs(nonEmpty[1][0].point.z - 0.3) < 1e-6, `layer 1 z shifted by -0.1: ${nonEmpty[1][0].point.z}`);
    assert.equal(nonEmpty[1].length, 3, 'arc stays on same layer');
}

// 8. "( - Layer X )" comments parse cleanly without NaN and preserve layerDz / height / point.z across transitions
{
    const p = makePrint();
    p.parseGCode(
        '( - Layer 0.25 )\nG1 X0 Y0 Z0.25 E1\nG1 X10 Y0 E2\n( - Layer 0.40 )\nG1 X0 Y0 Z0.65 E3\nG1 X10 Y0 E4',
        null,
        null,
        () => {},
        { fdm: true }
    );
    const nonEmpty = p.output.filter(l => l.length > 0);
    assert.equal(nonEmpty.length, 2, `expected 2 layers, got ${nonEmpty.length}`);
    assert.ok(Math.abs(nonEmpty[0].height - 0.25) < 1e-6, `layer 0 height ${nonEmpty[0].height} != 0.25`);
    assert.ok(Math.abs(nonEmpty[0][0].point.z - 0.125) < 1e-6, `layer 0 z ${nonEmpty[0][0].point.z} != 0.125`);
    assert.ok(Math.abs(nonEmpty[0][1].point.z - 0.125) < 1e-6);
    assert.ok(Math.abs(nonEmpty[1].height - 0.40) < 1e-6, `layer 1 height ${nonEmpty[1].height} != 0.40`);
    assert.ok(Math.abs(nonEmpty[1][0].point.z - 0.45) < 1e-6, `layer 1 z ${nonEmpty[1][0].point.z} != 0.45`);
    assert.ok(Math.abs(nonEmpty[1][1].point.z - 0.45) < 1e-6);

    // When Z does not advance after "( - Layer 0.40 )", parsed defh supplies the height and FDM offset.
    const pFallback = makePrint();
    pFallback.parseGCode('G1 X0 Y0 Z0.2 E1\n( - Layer 0.40 )\nG1 X10 Y0 E2', null, null, () => {}, { fdm: true });
    const fbLayers = pFallback.output.filter(l => l.length > 0);
    assert.equal(fbLayers.length, 2);
    assert.ok(Math.abs(fbLayers[1].height - 0.40) < 1e-6, `fallback layer height ${fbLayers[1].height} != 0.40`);
    assert.ok(Math.abs(fbLayers[1][0].point.z - 0.0) < 1e-6, `fallback layer z ${fbLayers[1][0].point.z} != 0.0`);
}

// 9. Autolayer with multiple arc points at same Z stays in one layer
{
    const p = makePrint();
    p.parseGCode('G1 X0 Y0 Z0.2 E1\nG2 X10 Y0 R5\nG2 X20 Y0 R5\nG1 X20 Y0 Z0.4 E2\nG2 X30 Y0 R5', null, null, () => {}, { fdm: true });
    const nonEmpty = p.output.filter(l => l.length > 0);
    assert.equal(nonEmpty.length, 2, `autolayer arc points should form 2 layers, got ${nonEmpty.length}`);
}

console.log('ui-parsegcode: PASS');

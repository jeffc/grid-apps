// Run with: node --experimental-vm-modules test/cam-indexed-stock-opindex.mjs
// Verifies indexed non-offset stock extents (cam-01), OpIndex angle sign
// comparison and redundant-op prepare guard (cam-03), and indexed camZTop (cam-21).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

async function loadModule(relPath, mocks) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) {
                this.setExport(key, value);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

class MockCamOp {
    constructor(state, op) {
        this.state = state;
        this.op = op;
    }
    weight() { return 1; }
}

const { OpIndex } = await loadModule('../src/kiri/mode/cam/work/op-index.js', {
    '../core/op.js': { CamOp: MockCamOp },
});

function createPoint(x = 0, y = 0, z = 0, a) {
    return {
        x, y, z, a,
        clone() { return createPoint(this.x, this.y, this.z, this.a); },
        setZ(nextZ) { return createPoint(this.x, this.y, nextZ, this.a); },
        setA(nextA) { return createPoint(this.x, this.y, this.z, nextA); },
    };
}

function makeWidget(dimX, dimY, dimZ, pos = { x: 1, y: 2, z: 3 }, opts = {}) {
    // Indexed widgets are centered around the rotary axis (Z from -dimZ/2 to +dimZ/2),
    // while non-indexed widgets sit with Z starting at 0 and track.top = dimZ + zOffset.
    const zOffset = opts.zOffset ?? 0;
    const minZ = opts.indexed === false ? 0 : -dimZ / 2;
    const maxZ = opts.indexed === false ? dimZ : dimZ / 2;
    const trackTop = opts.indexed === false ? dimZ + zOffset : dimZ / 2;
    return {
        id: 'w1',
        group: [],
        anno: {},
        track: {
            pos: { ...pos },
            top: trackTop,
            box: { w: dimX, h: dimY, d: dimZ },
        },
        getBoundingBox() {
            return {
                min: { x: -dimX / 2, y: -dimY / 2, z: minZ },
                max: { x: dimX / 2, y: dimY / 2, z: maxZ },
                dim: { x: dimX, y: dimY, z: dimZ },
            };
        },
        setAxisIndex(angle) { this.lastWidgetAngle = angle; },
        shadowAt() { return []; },
    };
}

function collectOpIndexEmissions(camops) {
    // Record every camOut call (including retract moves where pt.a is undefined)
    // so a missing undefined-degrees guard cannot hide behind filtering.
    return camops
        .filter(op => op instanceof OpIndex)
        .map(op => {
            const emittedPoints = [];
            op.prepare({
                printPoint: createPoint(),
                zSafe: 50,
                camOut: (pt) => { emittedPoints.push({ z: pt.z, a: pt.a }); },
            });
            return {
                degrees: op.op.degrees,
                absolute: op.op.absolute,
                emittedPoints,
            };
        });
}

async function runSlice(process, widget) {
    const captured = [];
    class InspectOp extends MockCamOp {
        async slice() {
            captured.push({
                stock: structuredClone(this.state.stock),
                workarea: structuredClone(this.state.workarea),
                axisIndex: this.state.axisIndex,
            });
        }
    }
    const { cam_slice: localCamSlice, cam_slice_pre: localCamSlicePre } = await loadModule('../src/kiri/mode/cam/work/slice.js', {
        './init-work.js': { CAM: {} },
        '../../../../geo/line.js': { newLine: () => ({}) },
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../../../geo/polygon.js': { newPolygon: () => ({}) },
        '../core/ops.js': { ops: { index: OpIndex, shadow: class extends MockCamOp { async slice() {} }, inspect: InspectOp } },
        '../../../../geo/polygons.js': { polygons: { expand: () => [] } },
        '../../../core/slice.js': { setSliceTracker: (value) => value || {} },
        './slicer-cam.js': { Slicer: class {} },
        '../core/tool.js': { Tool: class {} },
        '../core/vars.js': {
            resolveOpsForRun: settings => ({
                ok: true,
                resolvedOps: (settings?.process?.ops || []).filter(op => op && !op.disabled),
                errors: [],
                warnings: [],
            }),
        },
        '../../../../geo/base.js': {
            util: {
                round(obj, digits) {
                    const factor = 10 ** digits;
                    const out = {};
                    for (const [key, val] of Object.entries(obj)) {
                        out[key] = Math.round(val * factor) / factor;
                    }
                    return out;
                },
            },
        },
    });
    const alerts = [];
    let errorMessage;
    const settings = { process, controller: { dark: false, units: 'mm' } };
    localCamSlicePre(settings);
    await localCamSlice(
        settings,
        widget,
        (_pct, _msg, alert) => { if (alert) alerts.push(alert); },
        (err) => { errorMessage = err; },
    );
    return { captured, alerts, errorMessage, camops: widget.camops };
}

// cam-01: verify non-offset indexed stock stays finite/positive at all angles and preserves stock.center
const angles = [0, 45, 90, -90, 180, -180, 270, 360];
const stockByAngle = new Map();
for (const degrees of angles) {
    const widget = makeWidget(40, 30, 20, { x: 1, y: 2, z: 3 });
    const { captured, errorMessage } = await runSlice({
        camStockIndexed: true,
        camStockOffset: false,
        camStockX: 50,
        camStockY: 40,
        camStockZ: 30,
        camZTop: 0,
        camZBottom: 0,
        ops: [
            { type: 'index', degrees, absolute: true },
            { type: 'inspect' },
        ],
    }, widget);
    assert.equal(errorMessage, undefined, `unexpected error at ${degrees} deg: ${errorMessage}`);
    const { stock, workarea } = captured[0];
    assert.ok(Number.isFinite(stock.y) && stock.y > 0, `stock.y invalid at ${degrees}: ${stock.y}`);
    assert.ok(Number.isFinite(stock.z) && stock.z > 0, `stock.z invalid at ${degrees}: ${stock.z}`);
    for (const [key, val] of Object.entries(workarea)) {
        assert.ok(Number.isFinite(val), `workarea.${key} non-finite at ${degrees}: ${val}`);
    }
    // PR #544 converts stock.center into widget-local XY coordinates while preserving Z
    assert.deepEqual(stock.center, { x: 0, y: 0, z: 3 }, `stock.center shifted at ${degrees}`);
    stockByAngle.set(degrees, stock);
}
assert.ok(Math.abs(stockByAngle.get(45).y - (40 + 30) * Math.SQRT1_2) < 1e-9);
assert.ok(Math.abs(stockByAngle.get(45).z - (40 + 30) * Math.SQRT1_2) < 1e-9);
assert.equal(stockByAngle.get(90).y, stockByAngle.get(-90).y);
assert.equal(stockByAngle.get(90).z, stockByAngle.get(-90).z);
assert.ok(Math.abs(stockByAngle.get(90).y - 30) < 1e-9);
assert.ok(Math.abs(stockByAngle.get(90).z - 40) < 1e-9);

// cam-03: verify OpIndex(+90) -> OpIndex(-90) rotates both ways, redundant ops emit nothing,
// relative +90 followed by absolute -90 rotates instead of skipping, and +180 -> -180
// plus negative relative angles track the un-negated logical axis angle.
{
    const widget = makeWidget(40, 30, 20);
    const { errorMessage, camops } = await runSlice({
        camStockIndexed: true,
        camStockOffset: true,
        camStockX: 10,
        camStockY: 10,
        camStockZ: 10,
        camZTop: 0,
        camZBottom: 0,
        ops: [
            { type: 'index', degrees: 90, absolute: true },
            { type: 'inspect' },
            { type: 'index', degrees: 90, absolute: true },
            { type: 'index', degrees: -90, absolute: true },
            { type: 'inspect' },
        ],
    }, widget);
    assert.equal(errorMessage, undefined);
    const emissions = collectOpIndexEmissions(camops);
    assert.deepEqual(emissions, [
        { degrees: 90, absolute: true, emittedPoints: [{ z: 50, a: undefined }, { z: 50, a: -90 }] },
        { degrees: 90, absolute: true, emittedPoints: [] },
        { degrees: -90, absolute: true, emittedPoints: [{ z: 50, a: undefined }, { z: 50, a: 90 }] },
    ], 'should emit retract+rotate for +90 and -90 while emitting nothing for redundant +90');
}
{
    const widget = makeWidget(40, 30, 20);
    const { errorMessage, camops } = await runSlice({
        camStockIndexed: true,
        camStockOffset: true,
        camStockX: 10,
        camStockY: 10,
        camStockZ: 10,
        camZTop: 0,
        camZBottom: 0,
        ops: [
            { type: 'index', degrees: 90, absolute: false },
            { type: 'index', degrees: -90, absolute: true },
            { type: 'inspect' },
        ],
    }, widget);
    assert.equal(errorMessage, undefined);
    const emissions = collectOpIndexEmissions(camops);
    assert.deepEqual(emissions, [
        { degrees: 90, absolute: false, emittedPoints: [{ z: 50, a: undefined }, { z: 50, a: -90 }] },
        { degrees: -90, absolute: true, emittedPoints: [{ z: 50, a: undefined }, { z: 50, a: 90 }] },
    ]);
}
{
    const widget = makeWidget(40, 30, 20);
    const { errorMessage, camops } = await runSlice({
        camStockIndexed: true,
        camStockOffset: true,
        camStockX: 10,
        camStockY: 10,
        camStockZ: 10,
        camZTop: 0,
        camZBottom: 0,
        ops: [
            { type: 'index', degrees: 180, absolute: true },
            { type: 'index', degrees: -180, absolute: true },
            { type: 'index', degrees: 0, absolute: false },
            { type: 'index', degrees: -90, absolute: false },
            { type: 'index', degrees: 90, absolute: true },
            { type: 'inspect' },
        ],
    }, widget);
    assert.equal(errorMessage, undefined);
    const emissions = collectOpIndexEmissions(camops);
    assert.deepEqual(emissions, [
        { degrees: 180, absolute: true, emittedPoints: [{ z: 50, a: undefined }, { z: 50, a: -180 }] },
        { degrees: -180, absolute: true, emittedPoints: [{ z: 50, a: undefined }, { z: 50, a: 180 }] },
        { degrees: 0, absolute: false, emittedPoints: [] },
        { degrees: -90, absolute: false, emittedPoints: [{ z: 50, a: undefined }, { z: 50, a: 270 }] },
        { degrees: 90, absolute: true, emittedPoints: [{ z: 50, a: undefined }, { z: 50, a: -90 }] },
    ], 'should handle +180 -> -180, skip relative 0 with zero emissions, and accumulate negative relative angles');
}

// cam-21: verify indexed mode uses camZTop directly while non-indexed mode keeps bottom_stock + camZTop.
for (const [camZTop, expectedTopZ] of [[10, 10], [5, 5]]) {
    const widget = makeWidget(20, 20, 20);
    const { captured, errorMessage } = await runSlice({
        camStockIndexed: true,
        camStockOffset: true,
        camStockX: 0,
        camStockY: 0,
        camStockZ: 10,
        camZTop,
        camZBottom: 0,
        ops: [{ type: 'inspect' }],
    }, widget);
    assert.equal(errorMessage, undefined, `unexpected error for camZTop=${camZTop}: ${errorMessage}`);
    assert.equal(captured[0].workarea.top_z, expectedTopZ);
}
{
    // Realistic non-indexed bounds (min.z=0, max.z=20) raised 5 mm above the bed
    // so track.top=25 yields zbOff=5 and bottom_stock=-5 (distinct from 0 and camZTop).
    const widget = makeWidget(20, 20, 20, { x: 1, y: 2, z: 3 }, { indexed: false, zOffset: 5 });
    const { captured, errorMessage } = await runSlice({
        camStockIndexed: false,
        camStockOffset: true,
        camStockX: 0,
        camStockY: 0,
        camStockZ: 10,
        camZTop: 10,
        camZBottom: 0,
        ops: [{ type: 'inspect' }],
    }, widget);
    assert.equal(errorMessage, undefined);
    assert.equal(captured[0].workarea.bottom_stock, -5);
    assert.equal(captured[0].workarea.top_z, captured[0].workarea.bottom_stock + 10);
    assert.equal(captured[0].workarea.top_z, 5);
}

console.log('cam-indexed-stock-opindex: PASS');

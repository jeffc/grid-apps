// Run with: node --experimental-vm-modules test/cam-ophelical.mjs
// Verifies OpHelical pitch guards (cam-12), startAng degree-to-radian conversion (cam-34),
// arcToPath vertex completeness + finalEnd reach (cam-35), and fromTop/inside-lead/empty-helix fixes (cam-36).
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

class Point {
    constructor(x = 0, y = 0, z = 0) {
        this.x = x;
        this.y = y;
        this.z = z;
    }
    clone() { return new Point(this.x, this.y, this.z); }
    setZ(z) { this.z = z; return this; }
    add(other) { this.x += other.x; this.y += other.y; this.z += other.z; return this; }
    distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); }
    rotate(angle) {
        const cosA = Math.cos(angle);
        const sinA = Math.sin(angle);
        const x = this.x * cosA - this.y * sinA;
        const y = this.x * sinA + this.y * cosA;
        this.x = x;
        this.y = y;
        return this;
    }
}
const newPoint = (x, y, z) => new Point(x, y, z);

class Poly {
    constructor() { this.points = []; this.open = false; }
    get length() { return this.points.length; }
    setOpen() { this.open = true; return this; }
    addPoints(pts) { for (const pt of pts) this.points.push(pt.clone()); return this; }
    append(pt) { this.points.push(pt.clone()); return this; }
    first() { return this.points[0]; }
    last() { return this.points[this.points.length - 1]; }
    reverse() { this.points.reverse(); return this; }
}

const baseMod = await loadModule('../src/geo/base.js', {
    './point.js': { newPoint },
    '../ext/earcut.js': { default: () => [] },
});
const { arcToPath } = await loadModule('../src/geo/paths.js', {
    './base.js': { base: { util: baseMod.util } },
    './point.js': { newPoint },
    './polygon.js': { newPolygon: () => new Poly() },
    './polygons.js': { polygons: {} },
    './line.js': { newLine: () => ({}) },
    './slope.js': { newSlope: () => ({}) },
});

// Verify arcToPath preserves the final intermediate vertex (cam-35 / geo-03)
{
    const center = newPoint(0, 0, 0);
    const start = newPoint(10, 0, 10);
    const end = newPoint(10, 0, 6);
    const pts = arcToPath(start, end, 20, { clockwise: false, radius: 10, center });
    assert.equal(pts.length, 20, 'full 20-segment arc should emit 20 vertices including 342 deg');
    const lastAngleDeg = Math.atan2(pts.at(-1).y, pts.at(-1).x) * 180 / Math.PI;
    const normalizedDeg = (lastAngleDeg + 360) % 360;
    assert.ok(Math.abs(normalizedDeg - 342) < 1e-6, `expected last angle 342 deg, got ${normalizedDeg}`);
}

let mockCylinder = {
    zmin: 0,
    zmax: 10,
    diam: 16,
    center: newPoint(0, 0, 0),
    interior: true,
    faces: new Array(40), // numSegs = 20
};
let mockToolDiam = 0;

const { OpHelical } = await loadModule('../src/kiri/mode/cam/work/op-helical.js', {
    '../../../../geo/paths.js': { arcToPath },
    '../../../../geo/polygon.js': { newPolygon: () => new Poly() },
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    '../core/tool.js': { Tool: class { fluteDiameter() { return mockToolDiam; } } },
    './slice.js': { cylinder_poly_find: () => mockCylinder },
    '../../../../geo/point.js': { newPoint },
    '../../../core/slice.js': {
        newSlice: (z) => ({
            z,
            output() { return { setLayer() { return this; }, addPolys() { return this; } }; },
        }),
    },
});

async function runHelical(opOverrides, stateOverrides = {}, cylinderOverrides = {}, toolDiam = 0) {
    mockToolDiam = toolDiam;
    mockCylinder = {
        zmin: 0,
        zmax: 10,
        diam: 16,
        center: newPoint(0, 0, 0),
        interior: true,
        faces: new Array(40),
        ...cylinderOverrides,
    };
    const slices = [];
    const state = {
        addSlices: (s) => slices.push(s),
        color: 0,
        settings: { stock: { z: 15 } },
        updateToolDiams: () => {},
        widget: { id: 'w1' },
        zTop: 12.5,
        ...stateOverrides,
    };
    const op = new OpHelical(state, {
        cylinders: { w1: [0] },
        forceStartAng: false,
        startAng: 0,
        fromTop: false,
        offOver: 0,
        offset: 'auto',
        down: 4,
        thru: 0,
        finish: false,
        clockwise: true,
        reverse: false,
        entry: 'neutral',
        entryOffset: 0,
        exit: 'neutral',
        tool: 1,
        ...opOverrides,
    });
    await op.slice(() => {});
    const emitted = [];
    await op.prepare({
        clearTravelBounds: () => {},
        polyEmit: (poly) => { emitted.push(poly); return poly.last(); },
        printPoint: newPoint(0, 0, 0),
        setNextIsMove: () => {},
        setTool: () => {},
    });
    return { slices, emitted, op };
}

// cam-12: down = 0, -1, NaN, and undefined exit immediately without hang or prepare crash
for (const down of [0, -1, NaN, undefined]) {
    const { slices, emitted } = await runHelical({ down });
    assert.equal(slices.length, 0, `down=${down} should skip slicing`);
    assert.equal(emitted.length, 0, `down=${down} should not crash prepare`);
}

// cam-34: startAng in degrees converts to radians
for (const [startAng, expX, expY] of [[90, 0, 8], [180, -8, 0], [270, 0, -8]]) {
    const { emitted } = await runHelical({ forceStartAng: true, startAng, entry: 'neutral' });
    const first = emitted[0].first();
    assert.ok(Math.abs(first.x - expX) < 1e-6 && Math.abs(first.y - expY) < 1e-6,
        `startAng=${startAng}: expected (${expX}, ${expY}), got (${first.x}, ${first.y})`);
}

// cam-35: finish: false reaches zBottom (6 with zmax=10, zmin=6, down=4); reverse: true starts at zBottom
{
    const { emitted } = await runHelical({ down: 4, finish: false, reverse: false }, {}, { zmin: 6, zmax: 10 });
    assert.ok(Math.abs(emitted[0].last().z - 6) < 1e-6, `expected final Z=6, got ${emitted[0].last().z}`);
}
{
    const { emitted } = await runHelical({ down: 4, finish: false, reverse: true }, {}, { zmin: 6, zmax: 10 });
    assert.ok(Math.abs(emitted[0].first().z - 6) < 1e-6, `expected reversed start Z=6, got ${emitted[0].first().z}`);
}

// cam-36: fromTop uses widget-local state.zTop instead of settings.stock.z
for (const [zTop, wmz] of [[15, 0], [12.5, 2.5], [10, 5]]) {
    const { emitted } = await runHelical({ fromTop: true }, { zTop, settings: { stock: { z: 15 } } });
    assert.equal(emitted[0].first().z + wmz, 15, `expected work Z=15 for state.zTop=${zTop}`);
}

// cam-36: inside entry/exit lead clamps to hole center (radius=1, toolDiam=4 -> leadDist=2 clamped to 1)
{
    const { emitted } = await runHelical(
        { offset: 'inside', entry: 'inside', exit: 'inside' },
        {},
        { diam: 6, zmin: 0, zmax: 10 },
        4,
    );
    const first = emitted[0].first();
    const last = emitted[0].last();
    assert.ok(Math.abs(first.x) < 1e-6 && Math.abs(first.y) < 1e-6, `entry overshot center: (${first.x}, ${first.y})`);
    assert.ok(Math.abs(last.x) < 1e-6 && Math.abs(last.y) < 1e-6, `exit overshot center: (${last.x}, ${last.y})`);
}

// cam-36: zmax <= zBottom with entry='center' skips cleanly without TypeError
{
    const { emitted } = await runHelical({ thru: -20, entry: 'center' });
    assert.equal(emitted.length, 0);
}

// cam-36: positive Z span small enough that ofCircle < 0.001 drops the empty poly safely
{
    const { slices, emitted } = await runHelical(
        { down: 4, entry: 'center', exit: 'inside', finish: false },
        {},
        { zmin: 0, zmax: 0.0005 },
    );
    assert.equal(slices.length, 1);
    assert.equal(slices[0].camLines.length, 0, 'empty helical polygon must not be stored');
    assert.equal(emitted.length, 0, 'prepare must skip empty camLines cleanly');
}

// cam-12: createPopOps() in cl-ops.js binds helical down input to [0, Infinity)
{
    const env = { popOp: {}, poppedRec: {}, current: { device: { spindleMax: 0 }, process: {} } };
    const noop = () => ({});
    // Match src/kiri/app/inputs.js bound(low, high) behavior.
    const makeBound = (low, high) => {
        const fn = (value) => {
            if (isNaN(value)) return low;
            return value < low ? low : value > high ? high : value;
        };
        fn.low = low;
        fn.high = high;
        return fn;
    };
    const uc = {
        toInt: () => 0,
        toFloat: () => 0,
        toFloatArray: () => [],
        toDegsFloat: () => 0,
        bound: makeBound,
        restore: noop,
        endExpand: noop,
        prompt: noop,
        newElement: () => ({}),
        newInput: (label, opts = {}) => ({ type: 'input', label, opts }),
        newSelect: (label, opts = {}) => ({ type: 'select', label, opts }),
        newBoolean: (label, _fn, opts = {}) => ({ type: 'boolean', label, opts }),
        newBlank: (opts = {}) => ({ type: 'blank', opts }),
        newRow: (children, opts = {}) => ({ type: 'row', children, opts }),
        newButton: (label, fn, opts = {}) => ({ type: 'button', label, fn, opts }),
        newGroup: (label, opts = {}) => ({ type: 'group', label, opts }),
        newGCode: (label, opts = {}) => ({ type: 'gcode', label, opts }),
        newRange: (label, opts = {}) => ({ type: 'range', label, opts }),
        newValue: (label, opts = {}) => ({ type: 'value', label, opts }),
        newExpand: (label, opts = {}) => ({ type: 'expand', label, opts }),
        newLabel: (label, opts = {}) => ({ type: 'label', label, opts }),
    };
    const lang = new Proxy({}, { get: (_target, key) => String(key) });
    const clOpsMod = await loadModule('../src/kiri/mode/cam/app/cl-ops.js', {
        '../../../../moto/webui.js': { $: noop, h: { bind: noop, div: noop, label: noop, textarea: noop, button: noop } },
        '../../../app/api.js': {
            api: {
                const: { MODES: { CAM: 1 } },
                uc,
                alerts: { show: noop },
                conf: { get: () => ({ controller: {}, process: {} }), save: noop },
                language: { current: lang },
                dialog: { show: noop, hide: noop },
                util: { rec2ui: noop, ui2rec: noop },
                platform: { update_bounds: noop },
                event: { emit: noop },
            },
        },
        './init-ui.js': { env, opRender: noop, refreshOpStatuses: noop },
        '../core/vars.js': {
            OP_FIELD_META: {},
            analyzeGCodeLines: () => ({ valid: true, usedVars: new Set() }),
            evalOpNumeric: (op, field, _settings, fallback = 0) => Number(op?.[field] ?? fallback) || fallback,
            evaluateFilter: () => ({ valid: true, empty: true, usedVars: new Set() }),
            evaluateOpField: () => ({ isExpr: false, valid: true, usedVars: new Set() }),
            formatNumber: value => String(value),
            getPrecedingToolId: () => null,
            isExpression: () => false,
            parsePlainOpInput: () => undefined,
        },
        '../core/tool.js': { Tool: class {} },
        './cl-flip.js': { opFlip: noop },
        './cl-hole.js': { selectHoles: noop },
        './cl-helical.js': { selectHelical: noop },
        './cl-thread.js': { selectThread: noop, selectMatchingThreads: noop },
        './cl-surface.js': { surfaceAdd: noop },
        './cl-trace.js': { traceAdd: noop, traceClear: noop, traceLoad: noop },
        '../../../app/face-tool.js': { startFaceUp: noop },
        './cl-stock.js': { showZBottom: noop, showZTop: noop, updateStock: noop },
    });
    clOpsMod.createPopOps();
    const downInput = env.popOp.helical?.inputs?.down;
    assert.ok(downInput, 'helical popOp must expose a down input');
    assert.equal(typeof downInput.opts.bound, 'function', 'helical down input must bind a range guard');
    assert.equal(downInput.opts.bound.low, 0, 'helical down lower bound must be 0');
    assert.equal(downInput.opts.bound.high, Infinity, 'helical down upper bound must be Infinity');
    assert.equal(downInput.opts.bound(-2.5), 0);
    assert.equal(downInput.opts.bound(NaN), 0);
    assert.equal(downInput.opts.bound(0), 0);
    assert.equal(downInput.opts.bound(3.25), 3.25);
}

console.log('cam-ophelical: PASS');

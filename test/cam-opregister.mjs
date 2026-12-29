// Run with: node --experimental-vm-modules test/cam-opregister.mjs
// Verifies OpRegister rejects down <= 0 / NaN in slot modes, util.lerp guards maxInc <= 0 / NaN,
// register.inputs.down enforces bound(0, Infinity) (cam-37), and OpRegister Z range stays
// consistent across bottom/middle/top camZAnchor modes including fallback when state.zTop is omitted (cam-38).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class Point {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    clone() { return new Point(this.x, this.y, this.z); }
    setZ(z) { this.z = z; return this; }
}
class Poly {
    constructor() { this.points = []; }
    add(x, y, z) { this.points.push(new Point(x, y, z)); return this; }
    append(p) { this.points.push(p.clone()); return this; }
}

async function loadModule(relPath, mocks) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

const baseMod = await loadModule('../src/geo/base.js', {
    './point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
    '../ext/earcut.js': { default: () => [] },
});

// cam-37: util.lerp exits cleanly on maxInc <= 0 or NaN
assert.deepEqual(baseMod.util.lerp(10, 0, 0), []);
assert.deepEqual(baseMod.util.lerp(10, 0, -1), []);
assert.deepEqual(baseMod.util.lerp(10, 0, NaN), []);
assert.deepEqual(baseMod.util.lerp(10, 0, 0, true), [10]);
assert.deepEqual(baseMod.util.lerp(10, 0, NaN, true), [10]);
assert.deepEqual(baseMod.util.lerp(10, 0, 5), [5, 0]);

const { OpRegister } = await loadModule('../src/kiri/mode/cam/work/op-register.js', {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    '../core/tool.js': { Tool: class { fluteDiameter() { return 3; } getID() { return 1; } } },
    '../../../../geo/polygon.js': { newPolygon: () => new Poly() },
    '../../../core/slice.js': {
        newSlice: (z) => ({ z, output() { return { setLayer() { return this; }, addPolys() { return this; } }; } }),
    },
    '../../../../geo/point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
    '../../../../geo/base.js': { util: baseMod.util },
});

function makeState(trackTop, zTop) {
    return {
        addSlices() {},
        bounds: { min: { x: -10, y: -10, z: 0 }, max: { x: 10, y: 10, z: 10 } },
        color: 0,
        settings: { stock: { x: 30, y: 30, z: 15 } },
        widget: { track: { pos: { x: 0, y: 0, z: 0 }, top: trackTop } },
        updateToolDiams() {},
        zTop,
    };
}

// cam-37: OpRegister slot modes ('-' and '=') reject down = 0, -1, and NaN
for (const axis of ['-', '=']) {
    for (const badDown of [0, -1, NaN]) {
        const reg = new OpRegister(makeState(12.5, 12.5), { axis, down: badDown, offset: 1, thru: 5, tool: 1 });
        await assert.rejects(() => reg.slice(() => {}), /invalid step down/);
    }
    const validReg = new OpRegister(makeState(12.5, 12.5), { axis, down: 10, offset: 1, thru: 5, tool: 1 });
    await validReg.slice(() => {});
    assert.deepEqual(validReg.sliceOut.map(s => s.z), [2.5, -7.5], `axis=${axis} valid down emits expected Z steps`);
}

// cam-37: cl-ops.js enforces bound(0, Infinity) on register.inputs.down
{
    const env = {
        popOp: {},
        poppedRec: { axis: '-', type: 'register' },
        current: { device: { spindleMax: 0 }, process: {} },
        isIndexed: false,
    };
    const noop = () => {};
    const makeControl = (type, opts = {}) => ({
        ...(type ? { type } : {}),
        opts,
        __opt: opts,
        setVisible: noop,
        children: [],
    });
    const uc = {
        toInt: v => parseInt(v, 10),
        toFloat: v => parseFloat(v),
        toFloatArray: v => v,
        bound: (min, max) => ({ min, max }),
        newElement: (tag, attrs) => ({ tag, attrs, children: [] }),
        newSelect: (_label, opts) => makeControl('select', opts),
        newInput: (_label, opts) => makeControl('input', opts),
        newBoolean: (_label, _onChange, opts) => makeControl('boolean', opts),
        newBlank: opts => makeControl(undefined, opts),
        newExpand: (_label, opts) => makeControl(undefined, opts),
        endExpand: () => makeControl(undefined),
        newButton: (_label, fn, opts) => makeControl(undefined, { ...opts, fn }),
        newRow: (items, opts) => makeControl(undefined, { ...opts, items }),
        newGCode: (_label, opts) => makeControl(undefined, opts),
        restore: noop,
    };
    const api = {
        const: { MODES: { CAM: 2 } },
        uc,
        alerts: { show: noop },
        conf: { get: () => ({ controller: { webGPU: false }, process: { camZTop: 0, camZBottom: 0 } }), save: noop },
        language: { current: new Proxy({}, { get: (_t, key) => String(key) }) },
        util: { rec2ui: noop, ui2rec: noop },
        event: { emit: noop },
        dialog: { show: noop, hide: noop },
    };
    const clOpsMod = await loadModule('../src/kiri/mode/cam/app/cl-ops.js', {
        '../../../../moto/webui.js': { $: () => null, h: {} },
        '../../../app/api.js': { api },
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
        '../core/tool.js': { Tool: class { constructor() { this.tool = { type: 'endmill' }; } } },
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
    const downOpts = env.popOp.register.inputs.down.opts;
    assert.deepEqual(downOpts.bound, { min: 0, max: Infinity }, 'register.inputs.down must bind lower limit at 0');
}

// cam-38: X registration emits identical work-space Z range [15, -5] for bottom, middle, top anchors
for (const [anchor, trackTop, zTop, wmz] of [
    ['bottom', 10, 15, 0],
    ['middle', 12.5, 12.5, 2.5],
    ['top', 15, 10, 5],
    ['middle-fallback', 12.5, undefined, 2.5],
]) {
    const reg = new OpRegister(makeState(trackTop, zTop), { axis: 'X', points: 2, down: 0, offset: 1, thru: 5, tool: 1 });
    await reg.slice(() => {});
    const pts = reg.sliceOut[0].camLines[0].points;
    assert.equal(pts[0].z + wmz, 15, `${anchor} anchor start work Z must equal stock top 15`);
    assert.equal(pts[1].z + wmz, -5, `${anchor} anchor end work Z must equal -5`);
}

console.log('cam-opregister: PASS');

// Run with: node --experimental-vm-modules test/cam-opdrill-mark-fromtop.mjs
// Verifies OpDrill keeps drill.depth immutable in mark mode, stays in widget-local Z
// across bottom/middle/top Z anchors (ignoring world widget.track.top and settings.stock.z),
// clamps fromTop startZ at drill.z when stock top is lower, and verifies slice.js holes()
// leaves detected hole bounds unshifted when rec.fromTop is true (cam-39).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class Point {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    distTo2D(other) { return Math.hypot(this.x - other.x, this.y - other.y); }
    isInPolygon() { return false; }
}
class Poly {
    constructor() { this.points = []; }
    centerCircle() { return this; }
}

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

const { OpDrill } = await loadModule('../src/kiri/mode/cam/work/op-drill.js', {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    '../core/tool.js': { Tool: class { fluteDiameter() { return 3; } } },
    '../../../../geo/polygon.js': { newPolygon: () => new Poly() },
    '../../../core/slice.js': {
        newSlice: (z) => ({ z, output() { return { setLayer() { return this; }, addPolys() { return this; } }; } }),
    },
    '../../../../geo/point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
});

const drill = { x: 0, y: 0, z: 10, depth: 10, selected: true };
// Populate widget.track.top and settings.stock.z to match platform.js/slice.js for a 10 mm part in 15 mm stock.
const makeState = ({ topStock, trackTop, stockZ = 15, zTop = topStock, workarea = { top_stock: topStock } }) => ({
    color: 0,
    settings: { stock: { z: stockZ } },
    addSlices() {},
    widget: { id: 'w1', track: { top: trackTop } },
    updateToolDiams() {},
    workarea,
    zBottom: 0,
    zTop,
    layername: 'drill',
});

// 1. mark=true, down=2 must not mutate drill.depth; mark=false returns to full 10 mm depth
{
    const markOp = new OpDrill(
        makeState({ topStock: 15, trackTop: 10 }),
        { tool: 1, mark: true, down: 2, thru: 0, fromTop: false, drills: { w1: [drill] } },
    );
    await markOp.slice(() => {});
    assert.equal(drill.depth, 10, 'mark mode must not mutate drill.depth');
    const markPts = markOp.sliceOut[0].camLines[0].points;
    assert.equal(markPts[0].z, 10);
    assert.equal(markPts[1].z, 8);

    const fullOp = new OpDrill(
        makeState({ topStock: 15, trackTop: 10 }),
        { tool: 1, mark: false, down: 2, thru: 0, fromTop: false, drills: { w1: [drill] } },
    );
    await fullOp.slice(() => {});
    const fullPts = fullOp.sliceOut[0].camLines[0].points;
    assert.equal(fullPts[0].z, 10);
    assert.equal(fullPts[1].z, 0);
}

// 2. Across bottom/middle/top Z anchors, fromTop=false stays at widget-local drill.z
//    (ignoring world widget.track.top) and fromTop=true uses widget-local workarea.top_stock
//    (ignoring unanchored settings.stock.z).
for (const [anchor, topStock, trackTop, wmz] of [
    ['bottom', 15, 10, 0],
    ['middle', 12.5, 12.5, 2.5],
    ['top', 10, 15, 5],
]) {
    const offOp = new OpDrill(
        makeState({ topStock, trackTop, stockZ: 15 }),
        { tool: 1, mark: false, down: 2, thru: 0, fromTop: false, drills: { w1: [drill] } },
    );
    await offOp.slice(() => {});
    const offPts = offOp.sliceOut[0].camLines[0].points;
    assert.equal(offPts[0].z, 10, `${anchor} anchor fromTop=false must start at drill.z, not track.top=${trackTop}`);
    assert.equal(offPts[1].z, 0, `${anchor} anchor fromTop=false must reach hole bottom z=0`);

    const markOffOp = new OpDrill(
        makeState({ topStock, trackTop, stockZ: 15 }),
        { tool: 1, mark: true, down: 2, thru: 0, fromTop: false, drills: { w1: [drill] } },
    );
    await markOffOp.slice(() => {});
    const markOffPts = markOffOp.sliceOut[0].camLines[0].points;
    assert.equal(markOffPts[0].z, 10, `${anchor} anchor mark=true fromTop=false must start at drill.z`);
    assert.equal(markOffPts[1].z, 8, `${anchor} anchor mark=true fromTop=false must peck down 2 mm`);

    const onOp = new OpDrill(
        makeState({ topStock, trackTop, stockZ: 15 }),
        { tool: 1, mark: false, down: 2, thru: 0, fromTop: true, drills: { w1: [drill] } },
    );
    await onOp.slice(() => {});
    const onPts = onOp.sliceOut[0].camLines[0].points;
    assert.equal(onPts[0].z, topStock, `${anchor} anchor fromTop=true must use widget-local top_stock, not settings.stock.z`);
    assert.equal(onPts[0].z + wmz, 15, `${anchor} anchor fromTop=true must start at work Z=15`);
    assert.equal(onPts[1].z + wmz, wmz, `${anchor} anchor fromTop=true must reach original hole bottom`);
}

// 3. When workarea is omitted, zTop takes precedence over unanchored settings.stock.z,
//    and fromTop=true never starts below drill.z when stockTop < drill.z.
{
    const noWorkareaOp = new OpDrill(
        makeState({ topStock: 10, trackTop: 15, stockZ: 15, zTop: 10, workarea: undefined }),
        { tool: 1, mark: false, down: 2, thru: 0, fromTop: true, drills: { w1: [drill] } },
    );
    await noWorkareaOp.slice(() => {});
    assert.equal(noWorkareaOp.sliceOut[0].camLines[0].points[0].z, 10, 'must fall back to zTop instead of settings.stock.z');

    const lowStockOp = new OpDrill(
        makeState({ topStock: 8, trackTop: 15, stockZ: 15, zTop: 8 }),
        { tool: 1, mark: false, down: 2, thru: 0, fromTop: true, drills: { w1: [drill] } },
    );
    await lowStockOp.slice(() => {});
    const lowPts = lowStockOp.sliceOut[0].camLines[0].points;
    assert.equal(lowPts[0].z, 10, 'fromTop=true must not start below drill.z');
    assert.equal(lowPts[1].z, 0, 'fromTop=true must preserve full hole bottom when clamped at drill.z');
}

// 4. Execute slice.js holes() with rec.fromTop=true and confirm raw hole z/depth stay unshifted
{
    const origRound = Number.prototype.round;
    if (!origRound) {
        Number.prototype.round = function (digits = 0) {
            const factor = 10 ** digits;
            return Math.round(this * factor) / factor;
        };
    }
    try {
        const makeHolePoly = (z) => ({
            points: new Array(8).fill(0),
            calcCircleCenter: () => new Point(5, 5, z),
            area: () => (1.5 ** 2) * Math.PI,
            circularity: () => 1.0,
        });
        class MockSlicer {
            constructor() { this.zFlat = { 10: true, 2: true }; }
            interval() { return []; }
            async slice(_indices, opts) {
                opts.each({ z: 10, tops: [{ inner: [makeHolePoly(10)] }] });
                opts.each({ z: 2, tops: [{ inner: [makeHolePoly(2)] }] });
            }
        }
        const { holes } = await loadModule('../src/kiri/mode/cam/work/slice.js', {
            './init-work.js': { CAM: {} },
            '../../../../geo/line.js': { newLine: () => ({}) },
            '../../../../geo/point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
            '../../../../geo/polygon.js': { newPolygon: () => new Poly() },
            '../core/ops.js': { ops: {} },
            '../../../../geo/polygons.js': { polygons: {} },
            '../../../core/slice.js': { setSliceTracker() {} },
            './slicer-cam.js': { Slicer: MockSlicer },
            '../core/tool.js': { Tool: class { fluteDiameter() { return 3; } } },
            '../core/vars.js': {
                resolveOpsForRun: settings => ({
                    ok: true,
                    resolvedOps: (settings?.process?.ops || []).filter(op => op && !op.disabled),
                    errors: [],
                    warnings: [],
                }),
            },
            '../../../../geo/base.js': { util: {} },
        });
        const widget = {
            track: { top: 15, box: { d: 10 } },
            shadowAt: async () => ({}),
        };
        const settings = {
            process: { camStockIndexed: false, camZBottom: 0 },
            stock: { z: 15 },
        };
        const detected = await holes(settings, widget, false, { tool: 1, precision: 0, fromTop: true }, () => {});
        assert.equal(detected.length, 1, 'must assemble one 8 mm deep hole');
        assert.equal(detected[0].z, 10, 'holes() must not overwrite h.z with wztop when rec.fromTop is true');
        assert.equal(detected[0].depth, 8, 'holes() must not bake wztop - h.z into h.depth when rec.fromTop is true');
    } finally {
        if (!origRound) {
            delete Number.prototype.round;
        }
    }
}

console.log('cam-opdrill-mark-fromtop: PASS');

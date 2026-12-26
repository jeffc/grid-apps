// Run with: node --experimental-vm-modules test/load-svg.mjs
// Verify SVG viewBox/unit/DPI scaling order (clean after scale) (load-12)
// and open-path / 2-point line retention (load-13).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

let mockResult = null;
let capturedDefaultDPI = null;
let capturedDefaultUnit = null;
const callOrder = [];

// Simulate Clipper merge tolerance so calling clean() before scaling collapses small inch details.
const CLEAN_MERGE_TOLERANCE = 0.02;

function makePoly(pts = []) {
    return {
        points: pts,
        open: false,
        addPoints(list) { this.points.push(...list); return this; },
        scale(s) {
            callOrder.push(['scale', s.x, s.y]);
            for (const p of this.points) {
                p.x *= s.x;
                p.y *= s.y;
            }
            return this;
        },
        clean() {
            callOrder.push(['clean', this.points.length]);
            const kept = [];
            for (const pt of this.points) {
                const prev = kept[kept.length - 1];
                if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) >= CLEAN_MERGE_TOLERANCE) {
                    kept.push(pt);
                }
            }
            this.points = kept;
            return this;
        },
        appearsClosed() {
            if (this.points.length < 3) return false;
            const a = this.points[0], b = this.points[this.points.length - 1];
            return Math.hypot(a.x - b.x, a.y - b.y) < 1e-6;
        },
        setOpen(v = true) { this.open = v; return this; },
        isEquivalent() { return false; },
    };
}

const source = await readFile(new URL('../src/load/svg.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);
await module.link(specifier => {
    const mocks = {
        '../geo/point.js': { newPoint: (x, y, z = 0) => ({ x, y, z }) },
        '../geo/polygon.js': { newPolygon: makePoly },
        '../geo/polygons.js': { polygons: { nest: polys => polys } },
        '../ext/three.js': {
            THREE: {
                SVGLoader: class {
                    parse() {
                        capturedDefaultDPI = this.defaultDPI;
                        capturedDefaultUnit = this.defaultUnit;
                        return mockResult(this.defaultDPI);
                    }
                },
            },
        },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await module.evaluate();
const { parse } = module.namespace;

function makeRectPath(w, h, nodeName = 'rect', autoClose = false) {
    return {
        userData: { node: { nodeName }, style: {} },
        toShapes: () => [],
        subPaths: [{
            autoClose,
            curves: [
                { type: 'LineCurve', getLength: () => w, getPoints: () => [{ x: 0, y: 0 }, { x: w, y: 0 }] },
                { type: 'LineCurve', getLength: () => h, getPoints: () => [{ x: w, y: 0 }, { x: w, y: h }] },
                { type: 'LineCurve', getLength: () => w, getPoints: () => [{ x: w, y: h }, { x: 0, y: h }] },
                { type: 'LineCurve', getLength: () => h, getPoints: () => [{ x: 0, y: h }, { x: 0, y: 0 }] },
            ],
        }],
    };
}

function dims(poly) {
    const xs = poly.points.map(p => p.x);
    const ys = poly.points.map(p => p.y);
    return [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
}

// load-12 Case 1: 1in x 1in, viewBox="0 0 96 96" -> 25.4 x 25.4 mm, defaultUnit='px', and scale runs before clean.
callOrder.length = 0;
mockResult = () => ({
    xml: { attributes: { width: { value: '1in' }, height: { value: '1in' }, viewBox: { value: '0 0 96 96' } } },
    paths: [makeRectPath(96, 96)],
});
const [inVb] = parse('<svg/>', { flat: true, dpi: 96 });
assert.equal(capturedDefaultUnit, 'px', 'loader.defaultUnit must be px');
assert.equal(capturedDefaultDPI, 96, 'loader.defaultDPI must match opt.dpi');
assert.deepEqual(dims(inVb).map(v => Number(v.toFixed(4))), [25.4, 25.4]);
assert.equal(callOrder[0][0], 'scale', 'scale must run before clean()');
assert.equal(callOrder[1][0], 'clean');
assert.equal(inVb.open, false);

// load-12 Case 1b: tiny 0.01in geometry (0.254mm) survives clean() only because scale runs first.
callOrder.length = 0;
mockResult = () => ({
    xml: { attributes: { width: { value: '1in' }, height: { value: '1in' }, viewBox: { value: '0 0 1 1' } } },
    paths: [makeRectPath(0.01, 0.01)],
});
const [tinyInch] = parse('<svg/>', { flat: true, dpi: 96 });
assert.deepEqual(dims(tinyInch).map(v => Number(v.toFixed(4))), [0.254, 0.254], 'tiny inch feature must survive clean() after scaling to mm');
assert.ok(tinyInch.points.length >= 4, 'tiny inch rectangle must retain its vertices');

// load-12 Case 2: 1in x 1in without viewBox at non-96 DPI (72) and 96 DPI -> 25.4 x 25.4 mm.
for (const testDpi of [72, 96]) {
    mockResult = (dpi) => ({
        xml: { attributes: { width: { value: '1in' }, height: { value: '1in' } } },
        paths: [makeRectPath(dpi, dpi)],
    });
    const [inChild] = parse('<svg/>', { flat: true, dpi: testDpi });
    assert.equal(capturedDefaultDPI, testDpi);
    assert.equal(capturedDefaultUnit, 'px');
    assert.deepEqual(dims(inChild).map(v => Number(v.toFixed(4))), [25.4, 25.4]);
}

// load-12 Case 3: mm, cm, pt, pc, and px units with viewBox.
for (const [label, attrs, rectW, rectH, dpi, expected] of [
    ['mm', { width: { value: '100mm' }, height: { value: '50mm' }, viewBox: { value: '0 0 1000 500' } }, 1000, 500, 0, [100, 50]],
    ['cm', { width: { value: '10cm' }, height: { value: '10cm' }, viewBox: { value: '0 0 10 10' } }, 10, 10, 0, [100, 100]],
    ['pt', { width: { value: '72pt' }, height: { value: '36pt' }, viewBox: { value: '0 0 72 36' } }, 72, 36, 0, [25.4, 12.7]],
    ['pc', { width: { value: '6pc' }, height: { value: '3pc' }, viewBox: { value: '0 0 6 3' } }, 6, 3, 0, [25.4, 12.7]],
    ['px-300dpi', { width: { value: '300px' }, height: { value: '150px' }, viewBox: { value: '0 0 300 150' } }, 300, 150, 300, [25.4, 12.7]],
    ['width-only-vb', { width: { value: '50mm' }, viewBox: { value: '0 0 100 50' } }, 100, 50, 0, [50, 25]],
    ['height-only-vb', { height: { value: '100mm' }, viewBox: { value: '0 0 100 50' } }, 100, 50, 0, [200, 100]],
]) {
    mockResult = () => ({ xml: { attributes: attrs }, paths: [makeRectPath(rectW, rectH)] });
    const [parsed] = parse('<svg/>', { flat: true, dpi });
    assert.deepEqual(
        dims(parsed).map(v => Number(v.toFixed(4))),
        expected,
        `unit case ${label} expected ${JSON.stringify(expected)}`
    );
}

// load-12 Case 4: percentage root dimensions without viewBox still convert defaultDPI px to mm;
// percentage dimensions with viewBox and dpi=0 leave viewBox coordinates unscaled (fallbackScale = 1).
mockResult = (dpi) => ({
    xml: { attributes: { width: { value: '100%' }, height: { value: '100%' } } },
    paths: [makeRectPath(dpi, dpi)],
});
const [pctNoVb] = parse('<svg/>', { flat: true, dpi: 0 });
assert.equal(capturedDefaultDPI, 96);
assert.deepEqual(dims(pctNoVb).map(v => Number(v.toFixed(4))), [25.4, 25.4]);

mockResult = () => ({
    xml: { attributes: { width: { value: '100%' }, height: { value: '100%' }, viewBox: { value: '0 0 100 100' } } },
    paths: [makeRectPath(100, 100)],
});
const [pctWithVb] = parse('<svg/>', { flat: true, dpi: 0 });
assert.deepEqual(dims(pctWithVb).map(v => Number(v.toFixed(4))), [100, 100]);

// load-13: keep 2-point <line>, keep open <path> open, respect sub.autoClose independently of appearsClosed(),
// and keep Z-closed <path> and <rect> closed.
mockResult = () => ({
    xml: { attributes: {} },
    paths: [
        {
            userData: { node: { nodeName: 'line' }, style: {} },
            toShapes: () => [],
            subPaths: [{ autoClose: false, curves: [{ type: 'LineCurve', getLength: () => 10, getPoints: () => [{ x: 0, y: 0 }, { x: 10, y: 0 }] }] }],
        },
        {
            userData: { node: { nodeName: 'path' }, style: {} },
            toShapes: () => [],
            subPaths: [{
                autoClose: false,
                curves: [
                    { type: 'LineCurve', getLength: () => 10, getPoints: () => [{ x: 0, y: 5 }, { x: 10, y: 5 }] },
                    { type: 'LineCurve', getLength: () => 10, getPoints: () => [{ x: 10, y: 5 }, { x: 10, y: 15 }] },
                ],
            }],
        },
        {
            userData: { node: { nodeName: 'path' }, style: {} },
            toShapes: () => [],
            subPaths: [{
                autoClose: true,
                curves: [
                    { type: 'LineCurve', getLength: () => 10, getPoints: () => [{ x: 0, y: 0 }, { x: 10, y: 0 }] },
                    { type: 'LineCurve', getLength: () => 10, getPoints: () => [{ x: 10, y: 0 }, { x: 10, y: 10 }] },
                ],
            }],
        },
        makeRectPath(10, 10, 'path', true),
        makeRectPath(10, 10, 'rect', false),
    ],
});
const shapes = parse('<svg/>', { flat: true });
assert.equal(shapes.length, 5);
assert.equal(shapes[0].open, true, '<line> must stay open and not be dropped');
assert.equal(shapes[0].points.length, 2);
assert.equal(shapes[1].open, true, 'unclosed <path> must stay open');
assert.equal(shapes[2].open, false, 'open-endpoint <path> with sub.autoClose=true must close');
assert.equal(shapes[3].open, false, 'Z-closed <path> must stay closed');
assert.equal(shapes[4].open, false, '<rect> must stay closed');

console.log('load-svg: all checks passed');

// Run with: node --experimental-vm-modules test/load-gerber-parse.mjs
// Verify RS-274X %FS/%MOIN scaling, trailing-zero suppression, incremental mode,
// modal X/Y retention, D01 after D03, and null poly.simplify() handling.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as TracespaceParser from '@tracespace/parser';

globalThis.TracespaceParser = TracespaceParser;

function makeBounds() {
    return {
        minx: Infinity, maxx: -Infinity, miny: Infinity, maxy: -Infinity,
        update(p) {
            this.minx = Math.min(this.minx, p.x);
            this.maxx = Math.max(this.maxx, p.x);
            this.miny = Math.min(this.miny, p.y);
            this.maxy = Math.max(this.maxy, p.y);
        },
    };
}

let simplifyReturnsNull = false;

function makePolygon(points = []) {
    return {
        points,
        open: false,
        tool: null,
        setOpen() { this.open = true; return this; },
        add(x, y, z) { this.points.push({ x, y, z }); return this; },
        move(delta) {
            if (this.center) {
                this.center.x += delta.x;
                this.center.y += delta.y;
                this.center.z += delta.z;
            }
            for (const p of this.points) {
                p.x += delta.x;
                p.y += delta.y;
                p.z += delta.z;
            }
            return this;
        },
        centerCircle(pos, radius) {
            this.center = { ...pos };
            this.radius = radius;
            this.points = [{ x: pos.x - radius, y: pos.y, z: 0 }, { x: pos.x + radius, y: pos.y, z: 0 }];
            return this;
        },
        centerRectangle(pos, w, h) {
            this.center = { ...pos };
            this.w = w;
            this.h = h;
            this.points = [{ x: pos.x - w / 2, y: pos.y - h / 2, z: 0 }, { x: pos.x + w / 2, y: pos.y + h / 2, z: 0 }];
            return this;
        },
        appearsClosed() {
            if (this.points.length < 3) return false;
            const a = this.points[0];
            const b = this.points[this.points.length - 1];
            return Math.hypot(a.x - b.x, a.y - b.y) < 1e-9;
        },
        simplify() {
            return simplifyReturnsNull ? null : [this];
        },
    };
}

const source = await readFile(new URL('../src/load/gbr.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);
const mocks = {
    '../geo/polygons.js': { polygons: {} },
    '../geo/csg.js': { CSG: {} },
    '../ext/gerber.js': {},
    '../geo/polygon.js': { newPolygon: makePolygon },
    '../geo/bounds.js': { newBounds: makeBounds },
};
await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await module.evaluate();

const { parse } = module.namespace;

// load-02: %FSLAX24Y24*% + %MOIN*% scales coordinates and circle/rectangle apertures to mm.
const inchParsed = parse(`%FSLAX24Y24*%
%MOIN*%
%ADD10C,0.02*%
%ADD11R,0.1X0.05*%
D10*
X0Y0D02*
X10000Y10000D01*
X10000Y10000D03*
D11*
X10000Y0D03*
M02*
`);
assert.equal(inchParsed.open.length, 1);
const inchPts = inchParsed.open[0].points;
assert.ok(Math.abs((inchPts[1].x - inchPts[0].x) - 25.4) < 1e-6, `expected 25.4mm span, got ${inchPts[1].x - inchPts[0].x}`);
assert.ok(Math.abs(inchParsed.open[0].tool.shape.diameter - 0.508) < 1e-6);
assert.equal(inchParsed.circs.length, 1);
assert.ok(Math.abs(inchParsed.circs[0].radius - 0.254) < 1e-6);
assert.equal(inchParsed.rects.length, 1);
assert.ok(Math.abs(inchParsed.rects[0].w - 2.54) < 1e-6, `expected 2.54mm rect width, got ${inchParsed.rects[0].w}`);
assert.ok(Math.abs(inchParsed.rects[0].h - 1.27) < 1e-6, `expected 1.27mm rect height, got ${inchParsed.rects[0].h}`);

// load-02: explicit decimal coordinates are not divided by format factor (10^4),
// while integer coordinates in the same %FSLAX24Y24*% format are scaled by 1/10000.
const decimalParsed = parse(`%FSLAX24Y24*%
%MOMM*%
%ADD10C,0.5*%
D10*
X0Y0D02*
X1.5Y2.5D01*
M02*
`);
assert.equal(decimalParsed.open.length, 1);
const decPts = decimalParsed.open[0].points;
assert.ok(Math.abs((decPts[1].x - decPts[0].x) - 1.5) < 1e-6, `expected 1.5mm X span, got ${decPts[1].x - decPts[0].x}`);
assert.ok(Math.abs((decPts[1].y - decPts[0].y) - 2.5) < 1e-6, `expected 2.5mm Y span, got ${decPts[1].y - decPts[0].y}`);

const integerParsed = parse(`%FSLAX24Y24*%
%MOMM*%
%ADD10C,0.5*%
D10*
X0Y0D02*
X15000Y25000D01*
M02*
`);
assert.equal(integerParsed.open.length, 1);
const intPts = integerParsed.open[0].points;
assert.ok(Math.abs((intPts[1].x - intPts[0].x) - 1.5) < 1e-6, `expected 1.5mm X span, got ${intPts[1].x - intPts[0].x}`);
assert.ok(Math.abs((intPts[1].y - intPts[0].y) - 2.5) < 1e-6, `expected 2.5mm Y span, got ${intPts[1].y - intPts[0].y}`);

// load-02: explicit decimal coordinates in inches still multiply by 25.4 without dividing by fact.
const decimalInchParsed = parse(`%FSLAX24Y24*%
%MOIN*%
%ADD10C,0.02*%
D10*
X0Y0D02*
X1.0Y0.5D01*
M02*
`);
const decInchPts = decimalInchParsed.open[0].points;
assert.ok(Math.abs((decInchPts[1].x - decInchPts[0].x) - 25.4) < 1e-6, `expected 25.4mm X span, got ${decInchPts[1].x - decInchPts[0].x}`);
assert.ok(Math.abs((decInchPts[1].y - decInchPts[0].y) - 12.7) < 1e-6, `expected 12.7mm Y span, got ${decInchPts[1].y - decInchPts[0].y}`);

// load-02: %FSTIX35Y35*% trailing-zero suppression and incremental mode.
const trailInc = parse(`%FSTIX35Y35*%
%MOMM*%
%ADD10C,0.5*%
D10*
X1Y2D02*
X-05Y0D01*
M02*
`);
const tiPts = trailInc.open[0].points;
assert.ok(Math.abs((tiPts[1].x - tiPts[0].x) - (-50)) < 1e-6, `expected delta -50mm, got ${tiPts[1].x - tiPts[0].x}`);
assert.ok(Math.abs((tiPts[1].y - tiPts[0].y) - 0) < 1e-6);

// load-02: default 4.6 mm format still behaves identically.
const mm46 = parse(`%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.5*%
D10*
X0Y0D02*
X10000000Y5000000D01*
M02*
`);
assert.ok(Math.abs((mm46.open[0].points[1].x - mm46.open[0].points[0].x) - 10) < 1e-6);
assert.ok(Math.abs((mm46.open[0].points[1].y - mm46.open[0].points[0].y) - 5) < 1e-6);

// load-14: modal omitted Y, omitted X, and coordinate-less flash retain finite positions.
const modal = parse(`%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.5*%
D10*
X0Y0D02*
X10000000D01*
Y5000000D01*
D03*
M02*
`);
assert.equal(modal.open.length, 1);
assert.deepEqual(
    modal.open[0].points.map(p => [p.x, p.y]),
    [[-5, -2.5], [5, -2.5], [5, 2.5]]
);
assert.equal(modal.circs.length, 1);
assert.deepEqual([modal.circs[0].center.x, modal.circs[0].center.y], [5, 2.5]);

// load-15 Case A: D01 immediately after D03 starts a segment from the flashed position.
const d03ThenD01 = parse(`%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.5*%
D10*
X1000000Y1000000D03*
X2000000Y2000000D01*
M02*
`);
assert.equal(d03ThenD01.open.length, 1);
assert.deepEqual(
    d03ThenD01.open[0].points.map(p => [p.x, p.y]),
    [[-0.5, -0.5], [0.5, 0.5]]
);

// load-15 Case A2: D01 before any D02 or D03 uses the current coordinate when last.x/last.y are undefined.
const d01First = parse(`%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.5*%
D10*
X2000000Y3000000D01*
X4000000Y3000000D01*
M02*
`);
assert.equal(d01First.open.length, 1);
assert.deepEqual(
    d01First.open[0].points.map(p => [p.x, p.y]),
    [[-1, 0], [-1, 0], [1, 0]]
);

// load-15 Case B: null return from poly.simplify() is skipped cleanly.
simplifyReturnsNull = true;
const zeroArea = parse(`%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.5*%
D10*
X0Y0D02*
X1000000Y0D01*
X0Y0D01*
M02*
`);
assert.equal(zeroArea.closed.length, 0);
assert.equal(zeroArea.open.length, 0);

console.log('load-gerber-parse: all checks passed');

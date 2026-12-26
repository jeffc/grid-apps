// Run with: node --experimental-vm-modules test/load-gerber-tomesh.mjs
// Verify GBR.toMesh() bumps flattened inner polygon depths when wrapping
// multiple top-level shapes and emits geometry for trace-only Gerbers (load-17).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as TracespaceParser from '@tracespace/parser';
import '../src/add/array.js';

globalThis.TracespaceParser = TracespaceParser;

function makeBounds(minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity) {
    return {
        minx, miny, maxx, maxy,
        update(p) {
            this.minx = Math.min(this.minx, p.x);
            this.maxx = Math.max(this.maxx, p.x);
            this.miny = Math.min(this.miny, p.y);
            this.maxy = Math.max(this.maxy, p.y);
        },
        merge(b) {
            this.minx = Math.min(this.minx, b.minx);
            this.maxx = Math.max(this.maxx, b.maxx);
            this.miny = Math.min(this.miny, b.miny);
            this.maxy = Math.max(this.maxy, b.maxy);
        },
        center() { return { x: (this.minx + this.maxx) / 2, y: (this.miny + this.maxy) / 2, z: 0 }; },
        width() { return this.maxx - this.minx; },
        height() { return this.maxy - this.miny; },
    };
}

let csgCalls = [];
let extrudedCalls = [];
let wrapperRects = [];

function polyContains(outer, inner) {
    const ob = outer.bounds;
    const ib = inner.bounds;
    return ib.minx > ob.minx && ib.maxx < ob.maxx && ib.miny > ob.miny && ib.maxy < ob.maxy;
}

function makePoly(points = [], depth = 0, inner = []) {
    const poly = {
        points,
        depth,
        inner,
        open: false,
        tool: null,
        get bounds() {
            const b = makeBounds();
            for (const p of this.points) b.update(p);
            return b;
        },
        area() {
            const b = this.bounds;
            return b.width() * b.height();
        },
        setOpen() { this.open = true; return this; },
        add(x, y, z) { this.points.push({ x, y, z }); return this; },
        move(d) { for (const p of this.points) { p.x += d.x; p.y += d.y; p.z += d.z; } return this; },
        centerRectangle(c, w, h) {
            this.points = [
                { x: c.x - w / 2, y: c.y - h / 2, z: 0 },
                { x: c.x + w / 2, y: c.y - h / 2, z: 0 },
                { x: c.x + w / 2, y: c.y + h / 2, z: 0 },
                { x: c.x - w / 2, y: c.y + h / 2, z: 0 },
            ];
            this.depth = 0;
            wrapperRects.push({ center: { x: c.x, y: c.y, z: c.z }, width: w, height: h });
            return this;
        },
        centerCircle(c, r) {
            this.points = [{ x: c.x - r, y: c.y - r, z: 0 }, { x: c.x + r, y: c.y + r, z: 0 }];
            return this;
        },
        appearsClosed() {
            if (this.points.length < 3) return false;
            const a = this.points[0], b = this.points[this.points.length - 1];
            return Math.hypot(a.x - b.x, a.y - b.y) < 1e-6;
        },
        simplify() { return [this]; },
        offset_open() { return [this]; },
        flattenTo(out) {
            out.push(this);
            for (const child of this.inner || []) child.flattenTo(out);
            this.inner = undefined;
            return out;
        },
        extrude(z, opt = {}) {
            const zadd = opt.zadd;
            extrudedCalls.push({ depth: this.depth, z, zadd });
            const zBase = zadd || 0;
            return {
                depth: this.depth,
                z,
                zadd,
                data: new Float32Array([0, 0, zBase, 1, 0, zBase, 0, 1, zBase + z]),
            };
        },
    };
    return poly;
}

const source = await readFile(new URL('../src/load/gbr.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);
const mocks = {
    '../geo/polygons.js': {
        polygons: {
            nest(polys) {
                // Mirror src/geo/polygons.js: sort ascending by area and nest inside smallest enclosing parent.
                const sorted = [...polys].sort((a, b) => a.area() - b.area());
                const roots = [];
                for (let i = 0; i < sorted.length; i++) {
                    const candidate = sorted[i];
                    let parent = null;
                    for (let j = i + 1; j < sorted.length; j++) {
                        if (polyContains(sorted[j], candidate)) {
                            parent = sorted[j];
                            break;
                        }
                    }
                    if (parent) {
                        parent.inner = parent.inner || [];
                        parent.inner.push(candidate);
                    } else {
                        roots.push(candidate);
                    }
                }
                function assignDepth(node, depth) {
                    node.depth = depth;
                    for (const child of node.inner || []) assignDepth(child, depth + 1);
                }
                for (const root of roots) assignDepth(root, 0);
                return roots;
            },
            union: polys => polys,
        },
    },
    '../geo/csg.js': {
        CSG: {
            fromPositionArray: v => ({ kind: 'mesh', depth: v.depth, data: v.data }),
            subtract: (a, ...rest) => {
                csgCalls.push({ op: 'subtract', count: rest.length });
                return { kind: 'mesh', data: new Float32Array([...a.data, ...rest.flatMap(m => [...m.data])]) };
            },
            union: (a, ...rest) => {
                csgCalls.push({ op: 'union', count: rest.length });
                return { kind: 'mesh', data: new Float32Array([...a.data, ...rest.flatMap(m => [...m.data])]) };
            },
            toPositionArray: m => m.data,
        },
    },
    '../ext/gerber.js': {},
    '../geo/polygon.js': { newPolygon: makePoly },
    '../geo/bounds.js': { newBounds: makeBounds },
};
await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await module.evaluate();
const { toMesh } = module.namespace;

function resetSpies() {
    csgCalls = [];
    extrudedCalls = [];
    wrapperRects = [];
}

// Case 1: Single trace-only Gerber returns its extruded Float32Array without calling CSG.union.
resetSpies();
const traceMesh = toMesh(`%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.5*%
D10*
X0Y0D02*
X10000000Y0D01*
M02*
`);
assert.equal(traceMesh.length, 9, 'single trace-only Gerber must return its extruded 9-float mesh');
assert.equal(csgCalls.length, 0, 'single trace-only Gerber must skip CSG.union');
assert.deepEqual(extrudedCalls, [{ depth: 0, z: 1, zadd: undefined }]);

// Case 2: Multi-trace trace-only Gerber unions both extruded traces via CSG.union(...opnMesh).
resetSpies();
const multiTraceMesh = toMesh(`%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.5*%
D10*
X0Y0D02*
X10000000Y0D01*
X0Y5000000D02*
X10000000Y5000000D01*
M02*
`);
assert.equal(multiTraceMesh.length, 18, 'two trace-only paths must union into an 18-float mesh');
assert.deepEqual(csgCalls, [{ op: 'union', count: 1 }]);

// Case 3: Closed board outline with one open trace and zero inner pads keeps the trace and skips subtract.
resetSpies();
const boardWithTraceMesh = toMesh(`%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.3*%
D10*
X0Y0D02*
X10000000Y0D01*
X10000000Y10000000D01*
X0Y10000000D01*
X0Y0D01*
X2000000Y5000000D02*
X8000000Y5000000D01*
M02*
`);
assert.equal(boardWithTraceMesh.length, 18, 'board with trace and no pads must union board and trace');
assert.ok(!csgCalls.some(c => c.op === 'subtract'), 'board without inner pads must not call CSG.subtract');
assert.deepEqual(csgCalls, [{ op: 'union', count: 1 }]);

// Case 4: Two outer squares ([0..10, 0..10] and [20..30, 0..10]) plus an inner square listed FIRST
// test area-sorted nesting, wrapper bounds.merge across both shapes (+offset=4), depth bump [0, 1, 1, 2],
// and zadd = z0 - z1 on mid/low extrusions.
resetSpies();
const nestedGbr = `%FSLAX46Y46*%
%MOMM*%
%ADD10C,0.2*%
D10*
X3000000Y3000000D02*
X7000000Y3000000D01*
X7000000Y7000000D01*
X3000000Y7000000D01*
X3000000Y3000000D01*
X0Y0D02*
X10000000Y0D01*
X10000000Y10000000D01*
X0Y10000000D01*
X0Y0D01*
X20000000Y0D02*
X30000000Y0D01*
X30000000Y10000000D01*
X20000000Y10000000D01*
X20000000Y0D01*
M02*
`;
toMesh(nestedGbr);
// Combined span is [0..30, 0..10] centered at (0, 0), plus default offset = (2 * 2) = 4 => 34 x 14.
assert.equal(wrapperRects.length, 1, 'expected one enclosing wrapper rectangle');
assert.deepEqual(wrapperRects[0], { center: { x: 0, y: 0, z: 0 }, width: 34, height: 14 });
// Extruded order: top (depth 0), mid (depth 1 x 2 with zadd=0.75), low (depth 2 x 1 with zadd=0.75).
assert.deepEqual(extrudedCalls, [
    { depth: 0, z: 1, zadd: undefined },
    { depth: 1, z: 0.25, zadd: 0.75 },
    { depth: 1, z: 0.25, zadd: 0.75 },
    { depth: 2, z: 0.25, zadd: 0.75 },
]);
assert.ok(csgCalls.some(c => c.op === 'subtract' && c.count === 2));
assert.ok(csgCalls.some(c => c.op === 'union' && c.count === 1));

console.log('load-gerber-tomesh: all checks passed');

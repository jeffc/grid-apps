// Run with: node --experimental-vm-modules test/fdm-vase-mode.mjs
// Verify vase mode strips inner holes before top.simple and top_poly are captured
// across basic, legacy 1, and legacy 2 shell modes (fdm-05).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

const offsetInputs = [];

function makePoly(hasInner) {
    return {
        hasInner,
        open: false,
        inner: hasInner ? [{ id: 'hole' }] : undefined,
        clone(deep) {
            return makePoly(deep ? this.hasInner : false);
        },
        simple() {
            return makePoly(this.hasInner);
        },
        area() { return 100; },
        perimeter() { return 40; },
        bounds: { minx: 0, miny: 0, maxx: 10, maxy: 10 },
    };
}

const source = await readFile(new URL('../src/kiri/mode/fdm/work/post.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);
const mocks = {
    '../../../../ext/jspoly.js': {},
    '../../../../geo/base.js': { base: { config: {} } },
    '../../../../geo/polygon.js': { newPolygon: () => makePoly(false), Polygon: class {} },
    '../../../../geo/polygons.js': {
        polygons: {
            offset: (polys) => {
                offsetInputs.push(polys.map(p => ({ hasInner: p.hasInner, innerCount: p.inner ? p.inner.length : 0 })));
                return polys.map(p => p.clone(true));
            },
            expand: (polys) => {
                offsetInputs.push(polys.map(p => ({ hasInner: p.hasInner, innerCount: p.inner ? p.inner.length : 0 })));
                return polys.map(p => p.clone(true));
            },
            inset: (polys) => {
                offsetInputs.push(polys.map(p => ({ hasInner: p.hasInner, innerCount: p.inner ? p.inner.length : 0 })));
                return [{ mid: polys.map(p => p.clone(true)), gap: [] }];
            },
            renest: (polys) => polys,
            flatten: (polys) => polys,
            union: (polys) => polys,
            subtract() {},
            diff: () => [],
            nest: (polys) => polys,
        },
        fillArea: () => [],
    },
    '../core/params.js': { getRangeParameters: p => p },
    '../../../../geo/slicer.js': { slicer: { slicePost: {} } },
    '../../../../geo/point.js': { Point: class {} },
    '../../../../geo/slope.js': { Slope: class {} },
};

await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await module.evaluate();

const { layerProcessTop } = module.namespace;

for (const thinType of ['basic', 'legacy 1', 'legacy 2']) {
    offsetInputs.length = 0;
    const top = { poly: makePoly(true) };
    layerProcessTop(0.2, top, 1, 0.2, 0.4, 0.4, { vaseMode: true, thinType, useAssembly: false });
    assert.equal(top.poly.inner, undefined, `${thinType}: top.poly must strip inner holes`);
    assert.equal(top.simple.inner, undefined, `${thinType}: top.simple must be built after stripping inner holes`);
    assert.ok(offsetInputs.length > 0, `${thinType}: expected shell offset call`);
    for (const batch of offsetInputs) {
        assert.ok(batch.every(entry => !entry.hasInner && entry.innerCount === 0),
            `${thinType}: shell offset received inner hole: ${JSON.stringify(batch)}`);
    }
    assert.ok(top.last.every(poly => !poly.hasInner && !poly.inner),
        `${thinType}: top.last must not retain inner holes`);
}

console.log('fdm-vase-mode: all checks passed');

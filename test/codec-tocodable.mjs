// Run with: node --experimental-vm-modules test/codec-tocodable.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const src = await readFile(new URL('../src/kiri/core/codec.js', import.meta.url), 'utf8');
const ctx = vm.createContext({ console, Object, Float32Array, Date, self: {} });
const mod = new vm.SourceTextModule(src, { context: ctx });
await mod.link(async spec => {
    const mocks = {
        '../app/layers.js': { Layers: class {} },
        '../../geo/point.js': { newPoint: () => ({}) },
        '../../geo/polygon.js': { Polygon: class {}, newPolygon: () => ({}) },
        './slice.js': { Slice: class {}, newSlice: () => ({}), Top: class {}, newTop: () => ({}) },
        './widget.js': { Widget: class {}, newWidget: () => ({}) },
    };
    const vals = mocks[spec];
    assert.ok(vals, `unexpected import: ${spec}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    }, { context: ctx });
});
await mod.evaluate();
const { toCodable } = mod.namespace;

const out = toCodable({
    flags: [false, true],
    direct: false,
    nil: null,
    undef: undefined,
    nested: { a: null, b: [true, null, undefined, 0, 'ok'], fn: () => {} },
});
assert.deepEqual(JSON.parse(JSON.stringify(out.flags)), [false, true]);
assert.equal(out.direct, false);
assert.equal(out.nil, null);
assert.equal(out.undef, undefined);
assert.equal(out.nested.a, null);
assert.equal(out.nested.b[0], true);
assert.equal(out.nested.b[1], null);
assert.equal(out.nested.b[2], undefined);
assert.equal(out.nested.b[3], 0);
assert.equal(out.nested.b[4], 'ok');
assert.equal('fn' in out.nested, false);
assert.equal(toCodable(null), null);
assert.equal(toCodable(undefined), undefined);
assert.equal(toCodable(false), false);
assert.equal(toCodable(true), true);
assert.equal(toCodable([undefined])[0], undefined);

console.log('codec-tocodable: PASS');

// Run with: node --experimental-vm-modules test/geo-round.mjs
// Verify util.round(v, 0) and Number.prototype.round(0) avoid | 0 truncation and 32-bit overflow (cam-75).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

const source = await readFile(new URL('../src/geo/base.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const mocks = {
    './point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../ext/earcut.js': { default: () => [] },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await mod.evaluate();
const { util } = mod.namespace;

assert.equal(util.round(1.9, 0), 2);
assert.equal(util.round(-1.9, 0), -2);
assert.equal(util.round(1.5, 0), 2);
assert.equal(util.round(-1.5, 0), -1);
assert.equal(util.round(3e9, 0), 3000000000);
assert.equal(util.round(-3e9, 0), -3000000000);

assert.equal((1.9).round(0), 2);
assert.equal((-1.9).round(0), -2);
assert.equal((1.5).round(0), 2);
assert.equal((-1.5).round(0), -1);
assert.equal((3e9).round(0), 3000000000);
assert.equal((-3e9).round(0), -3000000000);

console.log('geo-round: all assertions passed');

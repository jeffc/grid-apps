// Run with: node --experimental-vm-modules test/ui-utils-and-css.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const utilsSrc = await readFile(new URL('../src/kiri/core/utils.js', import.meta.url), 'utf8');
const ctx = vm.createContext({ console, Object, Array });
const mod = new vm.SourceTextModule(utilsSrc, { context: ctx });
await mod.link(async spec => {
    const mocks = {
        '../../moto/ajax.js': { ajax: () => {} },
        '../../data/local.js': { local: {} },
    };
    const vals = mocks[spec];
    assert.ok(vals, `unexpected import: ${spec}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    }, { context: ctx });
});
await mod.evaluate();
const { avgc, areEqual, a2c } = mod.namespace;

assert.equal(a2c([0x11, 0x22, 0x33]), 0x112233);
assert.equal(avgc(0xffffff, 0xffffff, 3), 0xffffff);
assert.equal(areEqual(null, {}), false);
assert.equal(areEqual(null, { a: 1 }), false);
assert.equal(areEqual(null, null), true);

const css = await readFile(new URL('../web/kiri/index.css', import.meta.url), 'utf8');
assert.match(css, /top:\s*calc\(50% - 1\.5px\);/);
assert.doesNotMatch(css, /calc\(50%-1\.5px\)/);
assert.match(css, /#ft-rotate div/);
assert.doesNotMatch(css, /#fr-rotate/);

console.log('ui-utils-and-css: PASS');

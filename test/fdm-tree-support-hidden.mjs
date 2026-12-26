// Run with: node --experimental-vm-modules test/fdm-tree-support-hidden.mjs
// Verify unimplemented sliceSupportTree control is hidden in the FDM menu while
// defaults.js retains sliceSupportTree: false for saved-workspace compatibility (fdm-18).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const created = {};
const mockApi = {
    language: { current: new Proxy({}, { get: (_, k) => String(k) }) },
    const: { MODES: { FDM: 1 } },
    web: { $: () => ({}) },
    ui: {},
    conf: { get: () => ({ device: { bedBelt: false, extruders: [] }, process: {} }), proc: () => ({}) },
    event: { emit: () => {} },
    uc: {
        bound: (min, max) => ({ min, max }),
        toInt: v => parseInt(v, 10),
        toFloat: v => parseFloat(v),
        newBlank: opt => ({ kind: 'blank', opt }),
        newButton: (label, fn, opt) => ({ kind: 'button', label, opt }),
        newBoolean: (label, fn, opt) => ({ kind: 'boolean', label, opt }),
        newGroup: (label, el, opt) => ({ kind: 'group', label, opt }),
        newInput: (label, opt) => ({ kind: 'input', label, opt }),
        newSelect: (label, opt, src) => ({ kind: 'select', label, opt, src }),
        newRow: (children, opt) => ({ kind: 'row', children, opt }),
    },
};

const menuSrc = await readFile(new URL('../src/kiri/mode/fdm/app/init-menu.js', import.meta.url), 'utf8');
const menuMod = new vm.SourceTextModule(menuSrc);
await menuMod.link(specifier => {
    assert.equal(specifier, '../../../app/api.js');
    return new vm.SyntheticModule(['api'], function () {
        this.setExport('api', mockApi);
    });
});
await menuMod.evaluate();

const items = menuMod.namespace.menu();
assert.ok(items.sliceSupportTree, 'sliceSupportTree entry remains defined for UI bindings');
assert.equal(typeof items.sliceSupportTree.opt.show, 'function', 'sliceSupportTree must define a show guard');
assert.equal(items.sliceSupportTree.opt.show(), false, 'sliceSupportTree must be hidden in FDM menu');
assert.equal(items.sliceSupportOutline.opt.show, undefined, 'sliceSupportOutline must stay unconditionally visible');
assert.equal(items.sliceSupportOutline.opt.xshow, undefined, 'dead xshow tree guard must be removed');
assert.ok(!menuSrc.includes('isTree'), 'unused isTree helper should be removed');

// Saved-workspace compatibility: defaults.js must still carry sliceSupportTree: false.
const defaultsSrc = await readFile(new URL('../src/kiri/app/conf/defaults.js', import.meta.url), 'utf8');
assert.match(defaultsSrc, /sliceSupportTree:\s*false/, 'defaults.js must preserve sliceSupportTree default');

console.log('fdm-tree-support-hidden: all checks passed');

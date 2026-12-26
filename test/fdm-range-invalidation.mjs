// Run with: node --experimental-vm-modules test/fdm-range-invalidation.mjs
// Verify FDM slice-view range edits propagate changes to invalidate cached slices
// and skip empty range creation when only non-process fields change (fdm-10).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

if (!Object.clone) {
    Object.clone = obj => structuredClone(obj);
}

let clearCount = 0;
let sliderRange = { lo: 1, hi: 5, max: 10 };
const emitted = [];

const settings = {
    mode: 'FDM',
    controller: { units: 'mm' },
    device: { extruders: [], internal: 0 },
    process: { sliceFillSparse: 0.1, ranges: [] },
    sproc: { FDM: {} },
    cproc: { FDM: 'default' },
};

const ui = {
    sliceFillSparse: {
        type: 'text',
        value: '0.1',
        convert() { return parseFloat(this.value); },
    },
};

const api = {
    ui,
    uc: { setUnits() {}, lastChange: () => null },
    view: { is_slice: () => true },
    slider: { getRange: () => sliderRange },
    function: { clear_progress: () => { clearCount++; } },
    conf: { save() {}, update_fields() {} },
    show: { alert() {} },
    event: { emit: (name, payload) => emitted.push({ name, payload }) },
    mode: { get_id: () => 'FDM' },
    space: { is_dark: () => false },
};

const source = await readFile(new URL('../src/kiri/app/conf/manager.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);
const mocks = {
    '../../../moto/webui.js': { $: () => null, h: {} },
    '../api.js': { api },
    './defaults.js': { conf: { template: settings, defaults: { fdm: { p: {} } } } },
    '../../core/codec.js': { codec: {} },
    '../../../moto/space.js': { space: {} },
    '../../../data/local.js': { local: { getItem: () => null } },
    '../widget.js': { newWidget: () => ({}) },
    '../../core/utils.js': {
        utils: {
            areEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
            ls2o: () => ({}),
            js2o: () => null,
        },
    },
    '../../../moto/license.js': { version: 'test' },
    '../../../ext/jszip-esm.js': { JSZip: class {} },
    '../color/schemes.js': { colorSchemeRegistry: { getScheme: () => ({}) } },
};

await module.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await module.evaluate();

const manager = module.namespace.default;
assert.equal(typeof manager.update, 'function');

// 1. Sub-range edit on a process field invalidates slice cache and records the range.
sliderRange = { lo: 1, hi: 5, max: 10 };
clearCount = 0;
ui.sliceFillSparse.value = '0.8';
manager.update();
assert.equal(clearCount, 1, 'sub-range process edit must trigger clear_progress()');
assert.equal(manager.get().process.ranges.length, 1);
assert.equal(manager.get().process.ranges[0].fields.sliceFillSparse, 0.8);

// 2. Re-running update() with unchanged process value on a sub-range creates no empty range and does not clear again.
clearCount = 0;
ui.sliceFillSparse.value = '0.1';
manager.update();
assert.equal(clearCount, 0, 'unchanged process field must not trigger clear_progress()');
assert.equal(manager.get().process.ranges.length, 1, 'must not append empty range object');

// 3. Full-range edit in slice view still invalidates cache and strips overridden field from matching ranges.
sliderRange = { lo: 0, hi: 10, max: 10 };
clearCount = 0;
ui.sliceFillSparse.value = '0.3';
manager.update();
assert.equal(clearCount, 1, 'full-range slice-view edit must trigger clear_progress()');
assert.equal(manager.get().process.ranges.length, 0);

console.log('fdm-range-invalidation: all checks passed');

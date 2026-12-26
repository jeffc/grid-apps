// Run with: node --experimental-vm-modules test/print-addoutput-a-axis.mjs
// Verifies Print.addOutput compares point.a to lastPoint.a instead of z (cam-07).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../src/kiri/core/print.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const mocks = {
    '../../geo/paths.js': { arcToPath: () => [] },
    '../../moto/quickjs.js': { createVM: () => ({ eval() {}, dispose() {} }) },
    '../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../geo/base.js': { util: { numOrDefault: (v, d) => v ?? d } },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await mod.evaluate();
const { newPrint } = mod.namespace;

const print = newPrint({ controller: {} }, []);
const layer = [];
print.addOutput(layer, { x: 0, y: 0, z: 15, a: 0 }, 0, 0, undefined);
print.addOutput(layer, { x: 0, y: 0, z: 15, a: 15 }, 0, 0, undefined);
print.addOutput(layer, { x: 0, y: 0, z: 15, a: 15 }, 0, 0, undefined); // true duplicate
print.addOutput(layer, { x: 0, y: 0, z: 15, a: 90 }, 0, 0, undefined);

assert.deepEqual(
    layer.map(rec => rec.point.a),
    [0, 15, 90],
    'pure rotary move with A === Z must be preserved and consecutive duplicate dropped',
);

console.log('print-addoutput-a-axis: PASS');

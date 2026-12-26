// Run with: node --experimental-vm-modules test/sla-cxdlp-roundtrip.mjs
// Covers sla-23 (CXDLP.write() ArrayBuffer/Uint8Array subarray), sla-24 (bottom-edge runs),
// and sla-25 (get_layer_lines bounds check).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

globalThis.self = globalThis;
globalThis.THREE = { Vector3: class {} };
await import('../src/add/array.js');
await import('../src/add/class.js');
const { newPolygon } = await import('../src/geo/polygon.js');

const wasmBytes = await readFile(new URL('../src/wasm/kiri-sla.wasm', import.meta.url));
const { instance } = await WebAssembly.instantiate(wasmBytes, { env: { reportf() {}, reporti() {} } });
const SLA = {
    legacy: false,
    wasm: {
        memory: instance.exports.memory,
        heap: new Uint8Array(instance.exports.memory.buffer),
        render: instance.exports.render,
        rle_encode: instance.exports.rle_encode
    }
};

const src = await readFile(new URL('../src/kiri/mode/sla/work/x_cxdlp.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(src);
await mod.link(() => new vm.SyntheticModule(['SLA', 'ensureSLAMemory'], function () {
    this.setExport('SLA', SLA);
    this.setExport('ensureSLAMemory', () => {});
}));
await mod.evaluate();
const { CXDLP } = mod.namespace;

// 1. Export -> read -> write round-trip preserves bytes (sla-23)
{
    const thumb = new Array(26912).fill(0).map((_, i) => i & 0xff);
    const preview1 = new Array(168200).fill(0).map((_, i) => (i * 3) & 0xff);
    const preview2 = new Array(168200).fill(0).map((_, i) => (i * 5) & 0xff);
    const buf1 = CXDLP.export({
        settings: {
            device: { resolutionX: 1620, resolutionY: 2560, bedWidth: 100, bedDepth: 100 },
            process: { slaSlice: 0.05, slaLayerOn: 6, slaLayerOff: 1, slaPeelDist: 6, slaPeelLiftRate: 1, slaBaseLayers: 4, slaBaseOn: 30, slaBasePeelDist: 5, slaBasePeelLiftRate: 1 }
        },
        width: 1620,
        height: 2560,
        slices: [[{ y_start: 5, y_end: 10, x_end: 3, color: 255 }]],
        thumb,
        preview1,
        preview2
    });
    const parsed = new CXDLP().read(new DataView(buf1));
    assert.ok(parsed.thumb instanceof ArrayBuffer);
    // Replace layers array with decoded line records before calling write()
    const layerLines = parsed.get_layer_lines(0);
    assert.deepEqual(layerLines, [{ y_start: 5, y_end: 10, x_end: 3, color: 255 }]);
    parsed.layers = [{ lines: layerLines }];
    const buf2 = parsed.write();
    assert.deepEqual(new Uint8Array(buf2), new Uint8Array(buf1));

    // Also test Uint8Array subarrays with non-zero byteOffset
    const padded = new Uint8Array(26912 + 16).fill(0xaa);
    padded.set(thumb, 16);
    parsed.thumb = padded.subarray(16);
    const buf3 = parsed.write();
    assert.deepEqual(new Uint8Array(buf3), new Uint8Array(buf1));

    // 2. get_layer_lines bounds check (sla-25)
    assert.throws(() => parsed.get_layer_lines(1), e => e === 'layer out of range 0-0');
    assert.throws(() => parsed.get_layer_lines(-1), e => e === 'layer out of range 0-0');
}

// 3. Vertical runs reaching bottom edge y = height - 1 are emitted (sla-24)
{
    const rectBottom = newPolygon().add(-2, -5, 0).add(2, -5, 0).add(2, 0, 0).add(-2, 0, 0);
    const wBottom = { track: { pos: { x: 0, y: 0, z: 0 } }, slices: [{ unioned: [rectBottom], tops: [] }] };
    const rBottom = CXDLP.render({ width: 10, height: 10, index: 0, widgets: [wBottom], scaleX: 1, scaleY: 1 });
    assert.equal(rBottom.lines.length, 4);
    assert.ok(rBottom.lines.every(l => l.y_start === 6 && l.y_end === 10));

    const rectAbove = newPolygon().add(-2, -4, 0).add(2, -4, 0).add(2, 1, 0).add(-2, 1, 0);
    const wAbove = { track: { pos: { x: 0, y: 0, z: 0 } }, slices: [{ unioned: [rectAbove], tops: [] }] };
    const rAbove = CXDLP.render({ width: 10, height: 10, index: 0, widgets: [wAbove], scaleX: 1, scaleY: 1 });
    assert.equal(rAbove.lines.length, 4);
    assert.ok(rAbove.lines.every(l => l.y_start === 5 && l.y_end === 9));
}

console.log('sla-cxdlp-roundtrip tests passed');

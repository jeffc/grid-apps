// Run with: node --experimental-vm-modules test/sla-photons.mjs
// Covers sla-02, sla-03, and sla-21 across export.js, x_photon.js, and kiri-sla.wasm.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';
globalThis.self = globalThis;
await import('../src/add/class.js');

const SLA = { legacy: false, previewSmall: { data: new Uint8Array(4) }, previewLarge: { data: new Uint8Array(4) } };

// Load real kiri-sla.wasm so rle_encode type=0/type=1 output bytes are verified end-to-end.
const wasmBytes = await readFile(new URL('../src/wasm/kiri-sla.wasm', import.meta.url));
const { instance } = await WebAssembly.instantiate(wasmBytes, {
    env: { reportf() {}, reporti() {} }
});
const wasmExports = instance.exports;
const heapPattern = [255, 255, 255, 0, 0];

let lastRleType = null;
SLA.wasm = {
    memory: wasmExports.memory,
    heap: new Uint8Array(wasmExports.memory.buffer),
    render(_inputOffset, outputOffset) {
        // Populate a deterministic 8x6 (48-byte) raster at offset 0 for real rle_encode verification.
        SLA.wasm.heap.fill(0, 0, outputOffset);
        SLA.wasm.heap.set(heapPattern, 0);
    },
    rle_encode(...args) {
        lastRleType = args[5];
        return wasmExports.rle_encode(...args);
    }
};

// Stub OffscreenCanvas so real photon.renderLayer exercises RGBA-to-R channel stripping.
class FakeOffscreenCanvas {
    constructor(width, height) {
        this.width = width;
        this.height = height;
    }
    getContext() {
        const pixelCount = this.width * this.height;
        return {
            fillStyle: '',
            beginPath() {},
            moveTo() {},
            lineTo() {},
            closePath() {},
            fill() {},
            getImageData() {
                const rgba = new Uint8ClampedArray(pixelCount * 4);
                for (let i = 0; i < pixelCount; i++) {
                    rgba[i * 4] = 200;     // R channel carries mask intensity
                    rgba[i * 4 + 1] = 0;   // G must not be read
                    rgba[i * 4 + 2] = 0;   // B must not be read
                    rgba[i * 4 + 3] = 255; // A
                }
                return { data: rgba };
            }
        };
    }
}
globalThis.OffscreenCanvas = FakeOffscreenCanvas;

const xPhotonSrc = await readFile(new URL('../src/kiri/mode/sla/work/x_photon.js', import.meta.url), 'utf8');
const xPhotonMod = new vm.SourceTextModule(xPhotonSrc);
await xPhotonMod.link(specifier => {
    assert.equal(specifier, './init-work.js');
    return new vm.SyntheticModule(['SLA', 'ensureSLAMemory'], function () {
        this.setExport('SLA', SLA);
        this.setExport('ensureSLAMemory', () => {});
    });
});
await xPhotonMod.evaluate();
const { photon } = xPhotonMod.namespace;

const exportSrc = await readFile(new URL('../src/kiri/mode/sla/work/export.js', import.meta.url), 'utf8');
const exportMod = new vm.SourceTextModule(exportSrc);
let capturedRenderParam = null;
let usedRealRenderLayer = false;
const wrappedPhoton = {
    ...photon,
    renderLayerWasm(param) {
        capturedRenderParam = param;
        return photon.renderLayerWasm(param);
    },
    renderLayer(param) {
        capturedRenderParam = param;
        usedRealRenderLayer = true;
        return photon.renderLayer(param);
    }
};
const exportMocks = {
    './x_cxdlp.js': { CXDLP: {} },
    './x_ctb.js': { CTB: {} },
    './x_photon.js': { photon: wrappedPhoton },
    './x_pw.js': { PW: { supports: () => false } },
    './x_goo.js': { GOO: { supports: () => false } },
    './init-work.js': { SLA },
    './x_rsla.js': { RSLA: {} },
    './x_vsla.js': { VSLA: {} },
    '../core/formats.js': { getSLAFormat: device => device.format }
};
await exportMod.link(specifier => {
    const exportsMap = exportMocks[specifier];
    assert.ok(exportsMap, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(exportsMap), function () {
        for (const [key, value] of Object.entries(exportsMap)) {
            this.setExport(key, value);
        }
    });
});
await exportMod.evaluate();
const { sla_export } = exportMod.namespace;

function decodePhotonsRle(bytes) {
    const out = [];
    for (const val of bytes) {
        const color = val & 1;
        const count =
            ((val & 128 ? 1 : 0) |
             (val & 64 ? 2 : 0) |
             (val & 32 ? 4 : 0) |
             (val & 16 ? 8 : 0) |
             (val & 8 ? 16 : 0) |
             (val & 4 ? 32 : 0) |
             (val & 2 ? 64 : 0)) + 1;
        for (let i = 0; i < count; i++) out.push(color);
    }
    return out;
}

function decodePhotonRle(bytes) {
    const out = [];
    for (const val of bytes) {
        const color = val >> 7;
        const count = val & 0x7f;
        for (let i = 0; i < count; i++) out.push(color);
    }
    return out;
}

const expectedPixels = Array.from({ length: 48 }, (_, index) => (index < 3 ? 1 : 0));

const baseProcess = {
    slaSlice: 0.05,
    slaLayerOn: 8,
    slaLayerOff: 1,
    slaBaseOn: 60,
    slaBaseOff: 1,
    slaBaseLayers: 4,
    slaBasePeelDist: 6,
    slaBasePeelLiftRate: 1.5,
    slaPeelDist: 6,
    slaPeelLiftRate: 1.5,
    slaPeelDropRate: 3,
    slaFirstOffset: 0,
    slaAntiAlias: 1
};

function makeEmptyWidget() {
    return {
        track: { ignore: false, pos: { x: 0, y: 0, z: 0 } },
        meta: { disabled: false },
        slices: [{ unioned: [], tops: [] }]
    };
}

function runExport(format, alias) {
    capturedRenderParam = null;
    lastRleType = null;
    usedRealRenderLayer = false;
    const print = {
        widgets: [makeEmptyWidget()],
        settings: {
            device: { format, resolutionX: 8, resolutionY: 6, bedWidth: 8, bedDepth: 6 },
            process: { ...baseProcess, slaAntiAlias: alias }
        }
    };
    return new Promise(resolve => {
        sla_export(print, () => {}, result => resolve(result));
    });
}

// 1. .photons at AA=1 passes rleType=1 to wasm.rle_encode and emits valid type=1 RLE bytes (sla-02, sla-03).
const resPhotonsAA1 = await runExport('photons', 1);
assert.equal(capturedRenderParam.rleType, 1);
assert.equal(lastRleType, 1);
const dv1 = new DataView(resPhotonsAA1.file);
assert.equal(dv1.getFloat64(50, false), 6);
assert.equal(dv1.getFloat64(58, false), 1.5);
assert.equal(dv1.getFloat64(66, false), 3);
const photonsNumBytes = (dv1.getUint32(75366 + 20, false) - 32) / 8;
const photonsPayload = new Uint8Array(resPhotonsAA1.file, 75366 + 28, photonsNumBytes);
assert.equal(photonsPayload.length, 2, '.photons encodes 3 ones + 45 zeros in 2 bytes');
assert.deepEqual(decodePhotonsRle(photonsPayload), expectedPixels);

// 2. .photon at AA=1 passes rleType=0 to wasm.rle_encode and emits valid type=0 RLE bytes.
const resPhotonAA1 = await runExport('photon', 1);
assert.equal(capturedRenderParam.rleType, 0);
assert.equal(lastRleType, 0);
const dv2 = new DataView(resPhotonAA1.file);
const layerTablePos = dv2.getUint32(64, true);
const photonDataOffset = dv2.getUint32(layerTablePos + 12, true);
const photonDataLen = dv2.getUint32(layerTablePos + 16, true);
const photonPayload = new Uint8Array(resPhotonAA1.file, photonDataOffset, photonDataLen);
assert.deepEqual(Array.from(photonPayload), [0x83, 0x2d], '.photon encodes 3 ones (0x83) + 45 zeros (0x2d)');
assert.deepEqual(decodePhotonRle(photonPayload), expectedPixels);

// 3. Direct renderLayerWasm fallback when rleType is omitted and params.format is supplied.
{
    lastRleType = null;
    const photonsDirect = photon.renderLayerWasm({
        width: 8,
        height: 6,
        index: 0,
        widgets: [makeEmptyWidget()],
        scaleX: 1,
        scaleY: 1,
        masks: [255],
        format: 'photons'
    });
    assert.equal(lastRleType, 1, 'renderLayerWasm must infer rleType=1 for format=photons');
    assert.deepEqual(decodePhotonsRle(photonsDirect.layers[0]), expectedPixels);

    lastRleType = null;
    const photonDirect = photon.renderLayerWasm({
        width: 8,
        height: 6,
        index: 0,
        widgets: [makeEmptyWidget()],
        scaleX: 1,
        scaleY: 1,
        masks: [255],
        format: 'photon'
    });
    assert.equal(lastRleType, 0, 'renderLayerWasm must infer rleType=0 for format=photon');
    assert.deepEqual(decodePhotonRle(photonDirect.layers[0]), expectedPixels);
}

// 4. .photons at AA=2, 4, 8 routes through real photon.renderLayer (RGBA->R) without crashing (sla-02).
for (const alias of [2, 4, 8]) {
    SLA.legacy = false;
    const res = await runExport('photons', alias);
    assert.equal(usedRealRenderLayer, true, `AA=${alias} must invoke real photon.renderLayer`);
    assert.equal(res.layers, 1);
    const dv = new DataView(res.file);
    assert.equal(dv.getUint32(75362, false), 1);
    assert.equal(dv.getFloat64(58, false), 1.5);
    assert.equal(dv.getFloat64(66, false), 3);
    const numbytes = (dv.getUint32(75366 + 20, false) - 32) / 8;
    const payload = new Uint8Array(res.file, 75366 + 28, numbytes);
    const decoded = decodePhotonsRle(payload);
    assert.equal(decoded.length, 48, `AA=${alias} decodes all 48 pixels`);
    assert.ok(decoded.every(val => val === 1));
}

// 5. SLA.legacy=true encodes all 48 pixels and honors subarray byteOffset (sla-21).
{
    SLA.legacy = true;
    const backing = new Uint8Array(64).fill(0);
    backing.fill(200, 16, 64);
    const view = backing.subarray(16, 64);
    assert.equal(view.byteOffset, 16);
    assert.equal(view.byteLength, 48);

    const buf = photon.generatePhotons(
        { settings: { process: { ...baseProcess, slaPeelLiftRate: 2.25, slaPeelDropRate: 4.5 }, device: {} } },
        { width: 8, height: 6, lines: [view], slices: [] }
    );
    const dv = new DataView(buf);
    assert.equal(dv.getFloat64(58, false), 2.25);
    assert.equal(dv.getFloat64(66, false), 4.5);
    const numbytes = (dv.getUint32(75366 + 20, false) - 32) / 8;
    const payload = new Uint8Array(buf, 75366 + 28, numbytes);
    const decoded = decodePhotonsRle(payload);
    assert.equal(decoded.length, 48);
    assert.ok(decoded.every(val => val === 1), 'subarray offset read must yield all 1s, not leading 0s');
    SLA.legacy = false;
}

console.log('sla-photons tests passed');

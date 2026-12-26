// Run with: node --experimental-vm-modules test/sla-photon.mjs
// Covers sla-26 (36-byte sublayer headers & trimmed buffers), sla-27 (RGB >> 3),
// sla-28 (non-negative printTime & off-delay properties), and sla-29 (monotonic AA thresholds
// and full-intensity renderLayer() compatibility).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

globalThis.self = globalThis;
await import('../src/add/class.js');

const SLA = { legacy: false };
const src = await readFile(new URL('../src/kiri/mode/sla/work/x_photon.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(src);
await mod.link(() => new vm.SyntheticModule(['SLA', 'ensureSLAMemory'], function () {
    this.setExport('SLA', SLA);
    this.setExport('ensureSLAMemory', () => {});
}));
await mod.evaluate();
const { photon } = mod.namespace;

const baseProcess = {
    slaSlice: 0.05,
    slaFirstOffset: 0,
    slaLayerOn: 10,
    slaLayerOff: 0.5,
    slaBaseOn: 2,
    slaBaseOff: 1.0,
    slaBaseLayers: 5,
    slaBasePeelDist: 6,
    slaBasePeelLiftRate: 1.5,
    slaPeelDist: 6,
    slaPeelLiftRate: 1.5,
    slaPeelDropRate: 3,
    slaAntiAlias: 1
};

function decodePhotonRle(bytes) {
    const out = [];
    for (const val of bytes) {
        const color = val >> 7;
        const count = val & 0x7f;
        for (let i = 0; i < count; i++) out.push(color);
    }
    return out;
}

function readSublayerCounts(buf, pixelCount, subcount) {
    const dv = new DataView(buf);
    const layerOff = dv.getUint32(64, true);
    const counts = new Array(pixelCount).fill(0);
    for (let s = 0; s < subcount; s++) {
        const hdr = layerOff + s * 36;
        const dataPos = dv.getUint32(hdr + 12, true);
        const dataLen = dv.getUint32(hdr + 16, true);
        const decoded = decodePhotonRle(new Uint8Array(buf, dataPos, dataLen));
        assert.equal(decoded.length, pixelCount);
        for (let i = 0; i < pixelCount; i++) counts[i] += decoded[i];
    }
    return counts;
}

// Minimal OffscreenCanvas stub that paints pixels using the red/green/blue
// values from ctx.fillStyle so tests reflect renderLayer()'s real output.
class FakeOffscreenCanvas {
    constructor(width, height) {
        this.width = width;
        this.height = height;
        this.rgba = new Uint8ClampedArray(width * height * 4);
    }
    getContext() {
        const rgba = this.rgba;
        const ctx = {
            fillStyle: 'rgb(0, 0, 0)',
            beginPath() {},
            moveTo() {},
            lineTo() {},
            closePath() {},
            fill() {
                const match = /rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(this.fillStyle);
                assert.ok(match, `unexpected fillStyle: ${this.fillStyle}`);
                const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
                // Cure the first half of the canvas and leave the second half dark.
                const curedPixels = Math.floor((rgba.length / 4) / 2);
                for (let i = 0; i < curedPixels; i++) {
                    rgba[i * 4 + 0] = r;
                    rgba[i * 4 + 1] = g;
                    rgba[i * 4 + 2] = b;
                    rgba[i * 4 + 3] = 255;
                }
            },
            getImageData() {
                return { data: rgba };
            }
        };
        return ctx;
    }
}
globalThis.OffscreenCanvas = FakeOffscreenCanvas;

function makeSquareWidget() {
    const poly = {
        inner: null,
        areaDeep: () => 4,
        clone() { return this; },
        move() { return this; },
        setClockwise() { return this; },
        setCounterClockwise() { return this; },
        forEachPoint(fn) {
            fn({ x: 0, y: 0 }, 0);
            fn({ x: 1, y: 0 }, 1);
            fn({ x: 1, y: 1 }, 2);
            fn({ x: 0, y: 1 }, 3);
        }
    };
    return {
        track: { pos: { x: 0, y: 0 } },
        slices: [{ unioned: [poly] }]
    };
}

// 1. 4600 layers x AA=8 succeeds without RangeError (sla-26)
{
    const layers = 4600;
    const lines = Array.from({ length: layers }, () => new Uint8Array([255]));
    const small = new Uint8Array(200 * 125 * 4);
    const large = new Uint8Array(400 * 300 * 4);
    const buf = photon.generatePhoton(
        { settings: { process: { ...baseProcess, slaAntiAlias: 8 }, device: {} } },
        { width: 1, height: 1, lines, slices: [], small, large },
        () => {}
    );
    assert.equal(buf.byteLength, 160 + (layers * 8 * 36) + (layers * 8) + (16 + small.byteLength / 2) + (16 + large.byteLength / 2));
}

// 2. Buffer is trimmed with zero trailing slack, printTime clamped, off-delays written,
//    and distinct RGB channels encode cleanly with >> 3 (sla-26, sla-27, sla-28)
{
    const small = new Uint8Array(200 * 125 * 4);
    const large = new Uint8Array(400 * 300 * 4);
    const pixels = [
        [64, 64, 64],
        [127, 127, 127],
        [128, 128, 128],
        [200, 200, 200],
        [255, 255, 255],
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
        [128, 64, 192]
    ];
    pixels.forEach(([r, g, b], i) => {
        large[i * 4 + 0] = r;
        large[i * 4 + 1] = g;
        large[i * 4 + 2] = b;
        large[i * 4 + 3] = 255;
    });
    const buf = photon.generatePhoton(
        { settings: { process: baseProcess, device: {} } },
        { width: 1, height: 1, lines: [], slices: [[new Uint8Array([1])]], small, large }
    );
    const dv = new DataView(buf);
    // printTime at offset 0x4c (76): 1 base layer * 2s = 2 (not 4294967266)
    assert.equal(dv.getUint32(0x4c, true), 2);
    // properties block offset at 0x54 (84)
    const propOff = dv.getUint32(0x54, true);
    assert.equal(dv.getFloat32(propOff + 32, true), 1.0);
    assert.equal(dv.getFloat32(propOff + 36, true), 0.5);

    const hirezOff = dv.getUint32(60, true);
    const actualHex = pixels.map((_, i) => dv.getUint16(hirezOff + 16 + i * 2, true));
    assert.deepEqual(actualHex, [
        0x4208, 0x7bcf, 0x8410, 0xce59, 0xffdf,
        0xf800, 0x07c0, 0x001f, 0x8218
    ]);

    const lorezOff = dv.getUint32(72, true);
    assert.equal(buf.byteLength, lorezOff + 16 + small.byteLength / 2);
}

// 3. Monotonic AA sublayer thresholds for [16, 64, 128, 255] at AA=4 and AA=8 (sla-29)
for (const [aa, expected] of [[4, [0, 1, 2, 4]], [8, [0, 2, 4, 8]]]) {
    const line = new Uint8Array([16, 64, 128, 255]);
    const buf = photon.generatePhoton(
        { settings: { process: { ...baseProcess, slaAntiAlias: aa }, device: {} } },
        { width: 4, height: 1, lines: [line], slices: [], small: new Uint8Array(4), large: new Uint8Array(4) }
    );
    assert.deepEqual(readSublayerCounts(buf, 4, aa), expected, `AA=${aa} lit sublayer counts`);
}

// 4. Real renderLayer() output drives legacy AA=1 and AA=2/4/8 without blank layers or blank top sublayers
const rendered = photon.renderLayer({
    width: 4,
    height: 1,
    index: 0,
    widgets: [makeSquareWidget()],
    scaleX: 1,
    scaleY: 1
});
assert.deepEqual([...rendered.image], [255, 255, 0, 0]);
for (const [legacy, aa] of [[true, 1], [true, 2], [false, 2], [false, 4], [false, 8]]) {
    SLA.legacy = legacy;
    const buf = photon.generatePhoton(
        { settings: { process: { ...baseProcess, slaAntiAlias: aa }, device: {} } },
        { width: 4, height: 1, lines: [rendered.image], slices: [], small: new Uint8Array(4), large: new Uint8Array(4) }
    );
    assert.deepEqual(
        readSublayerCounts(buf, 4, aa),
        [aa, aa, 0, 0],
        `renderLayer legacy=${legacy} AA=${aa} should light every sublayer for cured pixels`
    );
}
SLA.legacy = false;

// 5. Non-zero byteOffset Uint8Array subarray reads the sliced window, not offset 0
{
    const backing = new Uint8Array([255, 0, 255, 255, 0, 255]);
    const subarray = backing.subarray(1, 5); // [0, 255, 255, 0]
    SLA.legacy = true;
    const buf = photon.generatePhoton(
        { settings: { process: { ...baseProcess, slaAntiAlias: 1 }, device: {} } },
        { width: 4, height: 1, lines: [subarray], slices: [], small: new Uint8Array(4), large: new Uint8Array(4) }
    );
    assert.deepEqual(readSublayerCounts(buf, 4, 1), [0, 1, 1, 0]);
    SLA.legacy = false;
}

// 6. generatePhotons trims the returned buffer to filePos (strictly smaller than filebuf.byteLength)
{
    const sublayer0 = new Uint8Array([0x01, 0x02]);
    const unusedSublayer1 = new Uint8Array([0x03, 0x04]);
    const photonsBuf = photon.generatePhotons(
        { settings: { process: { ...baseProcess, slaPeelLift: 1.5 }, device: {} } },
        {
            width: 4,
            height: 1,
            lines: [new Uint8Array(4)],
            slices: [[sublayer0, unusedSublayer1]]
        },
        () => {}
    );
    const expectedFilePos = 75366 + 28 + sublayer0.length;
    const unTrimmedLength = 75366 + sublayer0.length + unusedSublayer1.length + 28;
    assert.ok(expectedFilePos < unTrimmedLength);
    assert.equal(photonsBuf.byteLength, expectedFilePos);
}

console.log('sla-photon tests passed');

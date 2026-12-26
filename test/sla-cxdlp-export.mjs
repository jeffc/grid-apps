// Run with: node --experimental-vm-modules test/sla-cxdlp-export.mjs
// Covers sla-04 (empty gap layers do not abort export), sla-12 (CXDLP preview dims & row-major order),
// and sla-33 (rounded timing/lift fields, IEEE-754 float32 height, slaLayerOff=0, and down_speed).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

globalThis.self = globalThis;
globalThis.THREE = { Vector3: class {} };
await import('../src/add/array.js');
await import('../src/add/class.js');
const formats = await import('../src/kiri/mode/sla/core/formats.js');

const WIDTH = 1620;
const HEIGHT = 2560;
const IMAGE_LEN = WIDTH * HEIGHT;
let lastPaintedOffset = -1;

const SLA = {
    legacy: false,
    previewSmall: { data: new Uint8Array(116 * 116 * 4) },
    previewLarge: { data: new Uint8Array(290 * 290 * 4) },
    wasm: {
        memory: new WebAssembly.Memory({ initial: 68 }),
        heap: null,
        render(imageOffset, metadataOffset) {
            // Clear the previous synthetic pixel so repeated layer renders stay O(1)
            if (lastPaintedOffset >= 0) {
                SLA.wasm.heap[lastPaintedOffset] = 0;
                SLA.wasm.heap[lastPaintedOffset + 1] = 0;
                lastPaintedOffset = -1;
            }
            const view = new DataView(SLA.wasm.memory.buffer, metadataOffset);
            const polyCount = view.getUint16(4, true);
            if (polyCount > 0) {
                const start = imageOffset + 10 * HEIGHT + 20;
                SLA.wasm.heap[start] = 255;
                SLA.wasm.heap[start + 1] = 255;
                lastPaintedOffset = start;
            }
        }
    }
};
SLA.wasm.heap = new Uint8Array(SLA.wasm.memory.buffer);

// Paint asymmetric pixels so row-major order is verified (not transposed to column-major)
// Small (116x116): (x=1, y=0) pure red -> RGB565 0xf800
SLA.previewSmall.data[(0 * 116 + 1) * 4 + 0] = 255;
// Large (290x290): (x=1, y=0) pure green -> RGB565 0x07e0, (x=2, y=0) pure blue -> RGB565 0x001f
SLA.previewLarge.data[(0 * 290 + 1) * 4 + 1] = 255;
SLA.previewLarge.data[(0 * 290 + 2) * 4 + 2] = 255;

function linkMockModules(mod, mocks) {
    return mod.link(specifier => {
        const exportsObj = mocks[specifier];
        assert.ok(exportsObj, `unexpected import specifier: ${specifier}`);
        return new vm.SyntheticModule(Object.keys(exportsObj), function () {
            for (const [exportName, exportVal] of Object.entries(exportsObj)) {
                this.setExport(exportName, exportVal);
            }
        });
    });
}

const cxdlpSrc = await readFile(new URL('../src/kiri/mode/sla/work/x_cxdlp.js', import.meta.url), 'utf8');
const cxdlpMod = new vm.SourceTextModule(cxdlpSrc);
await linkMockModules(cxdlpMod, {
    './init-work.js': { SLA, ensureSLAMemory: () => {} }
});
await cxdlpMod.evaluate();
const { CXDLP } = cxdlpMod.namespace;

const exportSrc = await readFile(new URL('../src/kiri/mode/sla/work/export.js', import.meta.url), 'utf8');
const exportMod = new vm.SourceTextModule(exportSrc);
await linkMockModules(exportMod, {
    './x_cxdlp.js': { CXDLP },
    './x_ctb.js': { CTB: {} },
    './x_photon.js': { photon: {} },
    './x_pw.js': { PW: { supports: () => false } },
    './x_goo.js': { GOO: { supports: () => false } },
    './init-work.js': { SLA },
    './x_rsla.js': { RSLA: {} },
    './x_vsla.js': { VSLA: {} },
    '../core/formats.js': formats
});
await exportMod.evaluate();
const { sla_export } = exportMod.namespace;

// Helper creating a polygon with the methods CXDLP.render invokes
function makeRectPoly(x1, y1, x2, y2) {
    const pts = [
        { x: x1, y: y1 },
        { x: x2, y: y1 },
        { x: x2, y: y2 },
        { x: x1, y: y2 }
    ];
    return {
        points: pts,
        inner: undefined,
        get bounds() {
            let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
            for (const pt of this.points) {
                minx = Math.min(minx, pt.x);
                maxx = Math.max(maxx, pt.x);
                miny = Math.min(miny, pt.y);
                maxy = Math.max(maxy, pt.y);
            }
            return { minx, maxx, miny, maxy };
        },
        areaDeep() {
            return Math.abs((x2 - x1) * (y2 - y1));
        },
        clone() {
            return makeRectPoly(x1, y1, x2, y2);
        },
        move(delta) {
            for (const pt of this.points) {
                pt.x += delta.x;
                pt.y += delta.y;
            }
            return this;
        }
    };
}

// 1. Empty layers at indices 0 and 1 do not abort before solid layer 2; end flag triggers past index 3 (sla-04 & sla-33)
const emptySlice = { unioned: [], tops: [] };
const solidSlice = { unioned: [makeRectPoly(-5, -5, 5, 5)], tops: [] };
const widget = {
    track: { ignore: false, pos: { x: 0, y: 0, z: 0 } },
    meta: { disabled: false },
    slices: [emptySlice, emptySlice, solidSlice, emptySlice]
};
const res = await new Promise(resolve => sla_export({
    widgets: [widget],
    settings: {
        device: { slaFormat: 'cxdlp', resolutionX: WIDTH, resolutionY: HEIGHT, bedWidth: 100, bedDepth: 100 },
        process: {
            slaSlice: 0.5,
            slaLayerOn: 7.5,
            slaLayerOff: 0.1,
            slaBaseOn: 30.5,
            slaBaseLayers: 5,
            slaPeelDist: 6.5,
            slaBasePeelDist: 5.5,
            slaPeelLiftRate: 1.51,     // 1.51 * 60 = 90.6 -> rounds to 91
            slaBasePeelLiftRate: 1.01, // 1.01 * 60 = 60.6 -> rounds to 61
            slaPeelDropRate: 3.01      // 3.01 * 60 = 180.6 -> rounds to 181
        }
    }
}, () => {}, resolve));

assert.equal(res.layers, 4, 'all 4 slices must be exported past empty layers before and after solid layer');
assert.ok(Math.abs(res.volume - 50) < 1e-6, `expected volume 50 (100 * 0.5), got ${res.volume}`);

const parsed = new CXDLP().read(new DataView(res.file));
assert.equal(parsed.layer_count, 4);
assert.equal(parsed.get_layer_lines(0).length, 0);
assert.equal(parsed.get_layer_lines(1).length, 0);
assert.deepEqual(parsed.get_layer_lines(2), [{ y_start: 20, y_end: 22, x_end: 10, color: 255 }]);
assert.equal(parsed.get_layer_lines(3).length, 0);
assert.equal(parsed.light_off, 1);
assert.equal(parsed.light_on, 8);
assert.equal(parsed.base_light_on, 31);
assert.equal(parsed.lift_dist, 7);
assert.equal(parsed.base_lift_dist, 6);
assert.equal(parsed.lift_speed, 91);
assert.equal(parsed.base_lift_speed, 61);
assert.equal(parsed.down_speed, 181);
assert.equal(parsed.height, 2);

// Verify CXDLP.render distinguishes an empty existing slice from past-end-of-model
const renderAtEmpty = CXDLP.render({ index: 0, width: WIDTH, height: HEIGHT, widgets: [widget], scaleX: WIDTH / 100, scaleY: HEIGHT / 100 });
const renderPastEnd = CXDLP.render({ index: 4, width: WIDTH, height: HEIGHT, widgets: [widget], scaleX: WIDTH / 100, scaleY: HEIGHT / 100 });
assert.equal(renderAtEmpty.end, false, 'existing empty slice must report end: false');
assert.equal(renderPastEnd.end, true, 'index past last slice must report end: true');

// 2. Check row-major order for thumb (116x116) AND preview1/preview2 (290x290) (sla-12)
const thumbDv = new DataView(parsed.thumb);
assert.equal(thumbDv.getUint16(1 * 2, false), 0xf800, 'thumb pixel (1,0) must be pure red in row-major order');
assert.equal(thumbDv.getUint16(116 * 2, false), 0x0000, 'thumb pixel (0,1) must remain black');

for (const [label, buf] of [['preview1', parsed.preview1], ['preview2', parsed.preview2]]) {
    const dv = new DataView(buf);
    assert.equal(dv.getUint16(1 * 2, false), 0x07e0, `${label} pixel (1,0) must be pure green in row-major order`);
    assert.equal(dv.getUint16(2 * 2, false), 0x001f, `${label} pixel (2,0) must be pure blue in row-major order`);
    assert.equal(dv.getUint16(290 * 2, false), 0x0000, `${label} pixel (0,1) must remain black`);
    assert.equal(dv.getUint16(2 * 290 * 2, false), 0x0000, `${label} pixel (0,2) must remain black`);
}

// 3. Fractional float32 height round-trip at default slaSlice=0.05, slaLayerOff=0, and slaPeelDropRate=undefined (sla-33)
const device = { resolutionX: WIDTH, resolutionY: HEIGHT, bedWidth: 100, bedDepth: 100 };
const zeroOffBuf = CXDLP.export({
    settings: {
        device,
        process: {
            slaSlice: 0.05,
            slaLayerOn: 2.5,
            slaLayerOff: 0,
            slaBaseOn: 20,
            slaBaseLayers: 4,
            slaPeelDist: 5,
            slaBasePeelDist: 5,
            slaPeelLiftRate: 1,
            slaBasePeelLiftRate: 1,
            slaPeelDropRate: undefined
        }
    },
    width: WIDTH,
    height: HEIGHT,
    slices: new Array(10).fill([]), // 10 * 0.05 = 0.5 mm
    thumb: undefined,
    preview1: undefined,
    preview2: undefined
});
const zeroOffParsed = new CXDLP().read(new DataView(zeroOffBuf));
assert.equal(zeroOffParsed.height, 0.5, '10 slices * 0.05 mm must round-trip as float32 0.5');
assert.equal(zeroOffParsed.light_off, 0, 'slaLayerOff=0 must stay 0');
assert.equal(zeroOffParsed.down_speed, 150, 'undefined slaPeelDropRate must preserve default down_speed');

const tallBuf = CXDLP.export({
    settings: {
        device,
        process: {
            slaSlice: 0.05,
            slaLayerOn: 2.5,
            slaLayerOff: 0.5,
            slaBaseOn: 20,
            slaBaseLayers: 4,
            slaPeelDist: 5,
            slaBasePeelDist: 5,
            slaPeelLiftRate: 1,
            slaBasePeelLiftRate: 1,
            slaPeelDropRate: 2
        }
    },
    width: WIDTH,
    height: HEIGHT,
    slices: new Array(30).fill([]), // 30 * 0.05 = 1.5 mm
    thumb: undefined,
    preview1: undefined,
    preview2: undefined
});
const tallParsed = new CXDLP().read(new DataView(tallBuf));
assert.equal(tallParsed.height, 1.5, '30 slices * 0.05 mm must round-trip as float32 1.5');

const smallFracBuf = CXDLP.export({
    settings: {
        device,
        process: {
            slaSlice: 0.05,
            slaLayerOn: 2.5,
            slaLayerOff: 0,
            slaBaseOn: 20,
            slaBaseLayers: 4,
            slaPeelDist: 5,
            slaBasePeelDist: 5,
            slaPeelLiftRate: 1,
            slaBasePeelLiftRate: 1,
            slaPeelDropRate: 2
        }
    },
    width: WIDTH,
    height: HEIGHT,
    slices: new Array(3).fill([]), // 3 * 0.05 = 0.15 mm
    thumb: undefined,
    preview1: undefined,
    preview2: undefined
});
const smallFracParsed = new CXDLP().read(new DataView(smallFracBuf));
assert.ok(Math.abs(smallFracParsed.height - 0.15) < 1e-6, `3 * 0.05 must stay ~0.15, got ${smallFracParsed.height}`);

// 4. Execute real sla_slice verifying preview dimensions for Halot Lite, CT-005 Pro, custom CXDLP, and Photon (sla-12)
class MockPNG {
    parse(_bin, callback) {
        this.width = 400;
        this.height = 400;
        this.data = new Uint8Array(400 * 400 * 4).fill(128);
        callback(null, this);
    }
}

const sliceSrc = await readFile(new URL('../src/kiri/mode/sla/work/slice.js', import.meta.url), 'utf8');
const sliceMod = new vm.SourceTextModule(sliceSrc);
await linkMockModules(sliceMod, {
    '../../../../geo/slicer.js': {
        slicer: {
            slice: async () => ({ slices: [] }),
            sliceZ: () => {}
        }
    },
    '../../../../geo/point.js': { newPoint: () => ({}) },
    '../../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../../../geo/polygons.js': { polygons: {} },
    '../../../core/slice.js': { newSlice: () => ({}), newTop: () => ({}) },
    '../../fdm/work/slice.js': { layerProcessTops: () => {}, layerDiff: () => {} },
    '../../../../ext/pngjs.esm.js': { PNG: MockPNG },
    './init-work.js': { SLA },
    '../core/formats.js': formats
});
await sliceMod.evaluate();
const { sla_slice } = sliceMod.namespace;

const halotLiteDef = JSON.parse(await readFile(new URL('../src/kiri/dev/sla/Creality.Halot.Lite.json', import.meta.url), 'utf8'));
const ct005ProDef = JSON.parse(await readFile(new URL('../src/kiri/dev/sla/Creality.CT-005.Pro.json', import.meta.url), 'utf8'));

globalThis.self.kiri_worker = {
    minions: { concurrent: false },
    current: { snap: { url: 'data:image/png;base64,AA==' } }
};

const sliceCases = [
    {
        label: 'Creality.Halot.Lite',
        device: { deviceName: 'Creality.Halot.Lite', slaFormat: halotLiteDef.settings.sla_format },
        small: [116, 116],
        large: [290, 290]
    },
    {
        label: 'Creality.CT-005.Pro',
        device: { deviceName: 'Creality.CT-005.Pro', slaFormat: ct005ProDef.settings.sla_format },
        small: [116, 116],
        large: [290, 290]
    },
    {
        label: 'Custom.CXDLP.Device',
        device: { deviceName: 'Custom.CXDLP.Device' },
        small: [116, 116],
        large: [290, 290]
    },
    {
        label: 'Anycubic.Photon',
        device: { deviceName: 'Anycubic.Photon' },
        small: [200, 125],
        large: [400, 300]
    }
];

for (const tc of sliceCases) {
    SLA.previewSmall = undefined;
    SLA.previewLarge = undefined;
    const emptyWidget = {
        slices: [],
        getBoundingBox: () => ({ min: { z: 0 }, max: { z: 0 } }),
        getPoints: () => []
    };
    await new Promise(resolve => sla_slice({
        device: tc.device,
        process: { slaSlice: 0.05, slaOpenTop: true, slaShell: 0 },
        controller: { threaded: false, healMesh: false }
    }, emptyWidget, () => {}, resolve));

    assert.equal(SLA.previewSmall.width, tc.small[0], `${tc.label} small width`);
    assert.equal(SLA.previewSmall.height, tc.small[1], `${tc.label} small height`);
    assert.equal(SLA.previewSmall.data.length, tc.small[0] * tc.small[1] * 4, `${tc.label} small RGBA length`);
    assert.equal(SLA.previewLarge.width, tc.large[0], `${tc.label} large width`);
    assert.equal(SLA.previewLarge.height, tc.large[1], `${tc.label} large height`);
    assert.equal(SLA.previewLarge.data.length, tc.large[0] * tc.large[1] * 4, `${tc.label} large RGBA length`);
}

console.log('sla-cxdlp-export tests passed');

// Run with: node --experimental-vm-modules test/sla-raster-multi-widget.mjs
// Covers sla-10 (multi-widget layermax) and sla-22 (no in-place mutation of slice.unioned or polys).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

globalThis.self = globalThis;
globalThis.THREE = { Vector3: class {} };
await import('../src/add/array.js');
await import('../src/add/class.js');
const { newPolygon } = await import('../src/geo/polygon.js');

const SLA = {
    legacy: false,
    previewSmall: { data: new Uint8Array(4) },
    previewLarge: { data: new Uint8Array(4) },
    wasm: {
        memory: new WebAssembly.Memory({ initial: 1 }),
        heap: new Uint8Array(65536),
        render() {},
        rle_encode() { return 0; }
    }
};

function loadWithMock(src) {
    const mod = new vm.SourceTextModule(src);
    return mod.link(() => new vm.SyntheticModule(['SLA', 'ensureSLAMemory'], function () {
        this.setExport('SLA', SLA);
        this.setExport('ensureSLAMemory', () => {});
    })).then(() => mod.evaluate()).then(() => mod.namespace);
}

const { photon } = await loadWithMock(await readFile(new URL('../src/kiri/mode/sla/work/x_photon.js', import.meta.url), 'utf8'));
const { CXDLP } = await loadWithMock(await readFile(new URL('../src/kiri/mode/sla/work/x_cxdlp.js', import.meta.url), 'utf8'));

// 1. Multi-widget layermax keeps max regardless of widget ordering (sla-10)
const exportSrc = await readFile(new URL('../src/kiri/mode/sla/work/export.js', import.meta.url), 'utf8');
const exportMod = new vm.SourceTextModule(exportSrc);
let seenLayerCount = 0;
const exportMocks = {
    './x_cxdlp.js': { CXDLP: { render: () => ({ lines: [{ y_start: 0, y_end: 1, x_end: 0, color: 255 }], area: 1 }), export: ({ slices }) => { seenLayerCount = slices.length; return new ArrayBuffer(0); } } },
    './x_ctb.js': { CTB: {} },
    './x_photon.js': { photon: { renderLayerWasm: () => ({ image: new Uint8Array(1), layers: [], end: false, area: 1 }), generatePhoton: (_p, c) => { seenLayerCount = c.lines.length; return new ArrayBuffer(0); }, generatePhotons: (_p, c) => { seenLayerCount = c.lines.length; return new ArrayBuffer(0); } } },
    './x_pw.js': { PW: { supports: () => false } },
    './x_goo.js': { GOO: { supports: () => false } },
    './init-work.js': { SLA },
    './x_rsla.js': { RSLA: {} },
    './x_vsla.js': { VSLA: {} },
    '../core/formats.js': { getSLAFormat: d => d.format }
};
await exportMod.link(specifier => {
    const vals = exportMocks[specifier];
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    });
});
await exportMod.evaluate();
const { sla_export } = exportMod.namespace;

const makeWidget = len => ({
    track: { ignore: false, pos: { x: 0, y: 0, z: 0 } },
    meta: { disabled: false },
    slices: Array.from({ length: len }, () => ({}))
});

for (const format of ['photon', 'photons', 'cxdlp']) {
    for (const order of [[makeWidget(12), makeWidget(3)], [makeWidget(3), makeWidget(12)]]) {
        seenLayerCount = 0;
        await new Promise(resolve => sla_export({
            widgets: order,
            settings: {
                device: { format, resolutionX: 4, resolutionY: 4, bedWidth: 4, bedDepth: 4 },
                process: { slaSlice: 0.05, slaAntiAlias: 1 }
            }
        }, () => {}, resolve));
        assert.equal(seenLayerCount, 12, `format=${format} must preserve taller 12-layer widget`);
    }
}

// 2. Repeated renderLayerWasm and CXDLP.render do not mutate slice.unioned (sla-22)
const makePoly = x => newPolygon().add(x, 0, 0).add(x + 2, 0, 0).add(x + 2, 2, 0).add(x, 2, 0);
const slice = { unioned: [makePoly(0)], supports: [makePoly(5)], tops: [] };
const widget = { track: { pos: { x: 3, y: 4, z: 0 } }, slices: [slice] };

for (let i = 0; i < 3; i++) {
    photon.renderLayerWasm({ width: 16, height: 16, index: 0, widgets: [widget], scaleX: 1, scaleY: 1, masks: [] });
    CXDLP.render({ width: 16, height: 16, index: 0, widgets: [widget], scaleX: 1, scaleY: 1 });
    assert.equal(slice.unioned.length, 1, `slice.unioned.length mutated on pass ${i + 1}`);
    assert.equal(slice.unioned[0].points[0].x, 0, 'cached polygon coordinate must not shift');
}

// 3. Repeated JS fallback renderLayer does not shift cached polygon coordinates or flip winding (sla-22)
globalThis.OffscreenCanvas = class {
    getContext() {
        return {
            fillStyle: '',
            beginPath() {},
            moveTo() {},
            lineTo() {},
            closePath() {},
            fill() {},
            getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) })
        };
    }
};
const origX = slice.unioned[0].points[0].x;
const origCW = slice.unioned[0].isClockwise();
for (let i = 0; i < 2; i++) {
    photon.renderLayer({ width: 8, height: 8, index: 0, widgets: [widget], scaleX: 1, scaleY: 1 });
    assert.equal(slice.unioned.length, 1);
    assert.equal(slice.unioned[0].points[0].x, origX);
    assert.equal(slice.unioned[0].isClockwise(), origCW);
}

console.log('sla-raster-multi-widget tests passed');

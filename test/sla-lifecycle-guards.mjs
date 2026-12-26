// Run with: node --experimental-vm-modules test/sla-lifecycle-guards.mjs
// Covers sla-17 (missing current.snap, empty slices, async PNG await),
// sla-19 (computeSupports pillar vertex counts 3..10 / default 4, defaults.js + meta.js integration),
// and sla-20 (clearing rejected SLA.wasmPromise so retries succeed).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

globalThis.self = {
    kiri_worker: {
        minions: { concurrent: false },
        current: { snap: null }
    }
};
globalThis.THREE = { Vector3: class {} };
globalThis.atob = s => Buffer.from(s, 'base64').toString('binary');
await import('../src/add/array.js');

const { newPoint } = await import('../src/geo/point.js');
const { newPolygon } = await import('../src/geo/polygon.js');
const { polygons: POLY } = await import('../src/geo/polygons.js');
const { conf } = await import('../src/kiri/app/conf/defaults.js');
const { createProcessMetadata, estimatePrintTime } = await import('../src/kiri/mode/sla/work/meta.js');

function makeSlice(z) {
    const noopRender = { setLayer() {}, addZVolume() {}, addAreas() {} };
    return {
        z,
        height: 0.05,
        index: 0,
        tops: [],
        addTops(polys) {
            this.tops = polys.map(poly => ({ poly }));
            return this;
        },
        topPolys() {
            return this.tops.map(t => t.poly);
        },
        output() {
            return noopRender;
        }
    };
}

function makeRect(cx, cy, halfSize, z) {
    return newPolygon().addPoints([
        newPoint(cx - halfSize, cy - halfSize, z),
        newPoint(cx + halfSize, cy - halfSize, z),
        newPoint(cx + halfSize, cy + halfSize, z),
        newPoint(cx - halfSize, cy + halfSize, z)
    ]).setZ(z);
}

// Track async PNG behavior across sla_slice calls
let pngMode = 'ok';
let pngResolved = false;
let slicerOutputSlices = [];
const SLA_OBJ = { legacy: false, preview: 'stale', previewSmall: 'stale', previewLarge: 'stale' };

class MockPNG {
    constructor() {
        this.width = 4;
        this.height = 4;
        this.data = new Uint8Array(4 * 4 * 4).fill(200);
    }
    parse(_bin, cb) {
        setTimeout(() => {
            pngResolved = true;
            if (pngMode === 'error') {
                cb(new Error('corrupt png'), null);
            } else {
                cb(null, this);
            }
        }, 10);
    }
}

const sliceSrc = await readFile(new URL('../src/kiri/mode/sla/work/slice.js', import.meta.url), 'utf8');
const sliceMod = new vm.SourceTextModule(sliceSrc);
const sliceMocks = {
    '../../../../geo/slicer.js': {
        slicer: {
            slice: async () => ({ slices: slicerOutputSlices }),
            sliceZ: () => {}
        }
    },
    '../../../../geo/point.js': { newPoint },
    '../../../../geo/polygon.js': { newPolygon },
    '../../../../geo/polygons.js': { polygons: POLY },
    '../../../core/slice.js': { newSlice: makeSlice, newTop: poly => ({ poly }) },
    '../core/formats.js': { getSLAFormat: () => '' },
    '../../fdm/work/slice.js': {
        layerProcessTops: () => {},
        layerDiff(slice) {
            // Expose the overhang slice at index 2 as unsupported bridge geometry
            if (slice.index === 2) {
                slice.bridges = slice.topPolys().map(poly => poly.clone(true));
            }
        }
    },
    '../../../../ext/pngjs.esm.js': { PNG: MockPNG },
    './init-work.js': { SLA: SLA_OBJ }
};
await sliceMod.link(specifier => {
    const vals = sliceMocks[specifier];
    assert.ok(vals, `unexpected import specifier: ${specifier}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [exportName, exportVal] of Object.entries(vals)) {
            this.setExport(exportName, exportVal);
        }
    });
});
await sliceMod.evaluate();
const { sla_slice } = sliceMod.namespace;

// 1. sla_slice handles missing current.snap, clears stale previews, and guards empty slices (sla-17)
const emptyWidget = {
    slices: [],
    getBoundingBox: () => ({ min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 0.01 } }),
    getPoints: () => []
};
const baseSettings = {
    device: { deviceName: 'Test' },
    controller: { healMesh: false, threaded: false },
    process: { slaSlice: 0.05, slaShell: 0, slaOpenTop: false, slaSupportEnable: false }
};

slicerOutputSlices = [];
await new Promise(resolve => sla_slice(baseSettings, emptyWidget, () => {}, resolve));
assert.equal(SLA_OBJ.preview, undefined);
assert.equal(SLA_OBJ.previewSmall, undefined);
assert.equal(SLA_OBJ.previewLarge, undefined);
assert.equal(emptyWidget.slices.length, 0);

// Async PNG parse is awaited before ondone fires and populates all three preview fields
pngMode = 'ok';
pngResolved = false;
globalThis.self.kiri_worker.current.snap = { url: 'data:image/png;base64,AA==' };
await new Promise(resolve => sla_slice(baseSettings, emptyWidget, () => {}, resolve));
assert.equal(pngResolved, true, 'sla_slice must await async PNG parsing before completing');
assert.ok(SLA_OBJ.preview, 'SLA.preview must be populated when ondone fires');
assert.equal(SLA_OBJ.previewSmall.width, 200, 'SLA.previewSmall must be populated');
assert.equal(SLA_OBJ.previewLarge.width, 400, 'SLA.previewLarge must be populated');

// Corrupt PNG callback resolves cleanly without populating SLA.preview
SLA_OBJ.preview = undefined;
SLA_OBJ.previewSmall = undefined;
SLA_OBJ.previewLarge = undefined;
pngMode = 'error';
pngResolved = false;
await new Promise(resolve => sla_slice(baseSettings, emptyWidget, () => {}, resolve));
assert.equal(pngResolved, true);
assert.equal(SLA_OBJ.preview, undefined);
assert.equal(SLA_OBJ.previewSmall, undefined);
assert.equal(SLA_OBJ.previewLarge, undefined);

// 2. Real computeSupports execution verifies slaSupportPoints default=4 and clamp=[3, 10] (sla-19)
globalThis.self.kiri_worker.current.snap = null;
async function runSupportVertexTest(supportPointsValue) {
    const anchor = makeRect(20, 20, 0.5, 0.05);
    const overhang = makeRect(0, 0, 0.4, 0.15);
    slicerOutputSlices = [
        { z: 0.05, lines: [], groups: [anchor] },
        { z: 0.10, lines: [], groups: [anchor.clone(true).setZ(0.10)] },
        { z: 0.15, lines: [], groups: [overhang] }
    ];
    const widget = {
        slices: [],
        getBoundingBox: () => ({ min: { x: -1, y: -1, z: 0 }, max: { x: 21, y: 21, z: 0.2 } }),
        getPoints: () => []
    };
    const process = {
        slaSlice: 0.05,
        slaShell: 0,
        slaOpenTop: true,
        slaOpenBase: false,
        slaSupportEnable: true,
        slaSupportLayers: 0,
        slaSupportGap: 0,
        slaSupportDensity: 0.1,
        slaSupportSize: 0.4,
        slaSupportAngle: 35
    };
    if (supportPointsValue !== undefined) {
        process.slaSupportPoints = supportPointsValue;
    }
    await new Promise(resolve => sla_slice({
        device: { deviceName: 'Test' },
        controller: { healMesh: false, threaded: false },
        process
    }, widget, () => {}, resolve));

    const supportSlice = widget.slices.find(slice => slice.supports?.length > 0);
    assert.ok(supportSlice, `expected generated support polygon for slaSupportPoints=${supportPointsValue}`);
    return supportSlice.supports[0].points.length;
}

assert.equal(await runSupportVertexTest(undefined), 4, 'default slaSupportPoints must produce 4-sided pillars');
assert.equal(await runSupportVertexTest(3), 3, 'slaSupportPoints=3 must produce 3-sided pillars');
assert.equal(await runSupportVertexTest(2), 3, 'slaSupportPoints=2 must clamp up to 3');
assert.equal(await runSupportVertexTest(15), 10, 'slaSupportPoints=15 must clamp down to 10');

// 3. Real defaults.js + meta.js integration: non-UI keys must not shadow user-editable settings (sla-19)
const slaDefaults = conf.defaults.sla.p;
assert.equal(slaDefaults.slaSupportPoints, 4);
assert.deepEqual(
    {
        slaTransitionLayers: slaDefaults.slaTransitionLayers,
        slaLightPWM: slaDefaults.slaLightPWM,
        slaBaseLightPWM: slaDefaults.slaBaseLightPWM,
        slaWaitAfterCure: slaDefaults.slaWaitAfterCure,
        slaBaseWaitAfterCure: slaDefaults.slaBaseWaitAfterCure,
        slaWaitAfterLift: slaDefaults.slaWaitAfterLift,
        slaBaseWaitAfterLift: slaDefaults.slaBaseWaitAfterLift
    },
    {
        slaTransitionLayers: 0,
        slaLightPWM: 255,
        slaBaseLightPWM: 255,
        slaWaitAfterCure: 0,
        slaBaseWaitAfterCure: 0,
        slaWaitAfterLift: 0,
        slaBaseWaitAfterLift: 0
    }
);
for (const omittedKey of ['slaBasePeelDropRate', 'slaWaitBeforeCure', 'slaBaseWaitBeforeCure']) {
    assert.equal(Object.hasOwn(slaDefaults, omittedKey), false, `defaults.js must omit non-UI key ${omittedKey}`);
}

const slaSettings = structuredClone(conf.template);
slaSettings.mode = 'SLA';
slaSettings.device = structuredClone(conf.defaults.sla.d);
slaSettings.process = structuredClone(conf.defaults.sla.p);
conf.normalize(slaSettings);

const baselineMeta = createProcessMetadata(slaSettings.device, slaSettings.process);
const baselineTime = estimatePrintTime(slaSettings.device, slaSettings.process, 10);
assert.equal(baselineMeta.waitBeforeCure, 0.1);
assert.equal(baselineMeta.bottomWaitBeforeCure, 0.1);
assert.equal(baselineMeta.retractSpeed, 180);
assert.equal(baselineMeta.bottomRetractSpeed, 180);
// PR-SLA-13 includes non-tilt Z-axis lift/retract travel (6s/layer * 10 layers = +60s over old 186s).
assert.equal(baselineTime, 246);

// Edit user-facing timing/retract settings and normalize again
slaSettings.process.slaLayerOff = 2.0;
slaSettings.process.slaBaseOff = 3.0;
slaSettings.process.slaPeelDropRate = 1.0;
conf.normalize(slaSettings);

const editedMeta = createProcessMetadata(slaSettings.device, slaSettings.process);
const editedTime = estimatePrintTime(slaSettings.device, slaSettings.process, 10);
assert.equal(editedMeta.waitBeforeCure, 2);
assert.equal(editedMeta.bottomWaitBeforeCure, 3);
assert.equal(editedMeta.retractSpeed, 60);
assert.equal(editedMeta.bottomRetractSpeed, 60);
// PR-SLA-13 includes non-tilt Z-axis lift/retract travel (10s/layer * 10 layers = +100s over old 210s).
assert.equal(editedTime, 310);
assert.notEqual(editedTime, baselineTime);

// Direct meta.js calls still honor explicitly passed overrides
const overrideMeta = createProcessMetadata(slaSettings.device, {
    ...slaSettings.process,
    slaWaitBeforeCure: 1.2,
    slaBaseWaitBeforeCure: 2.3,
    slaBasePeelDropRate: 4
});
assert.equal(overrideMeta.waitBeforeCure, 1.2);
assert.equal(overrideMeta.bottomWaitBeforeCure, 2.3);
assert.equal(overrideMeta.bottomRetractSpeed, 240);

// 4. sla_prepare clears rejected SLA.wasmPromise so transient failure retries (sla-20)
let fetchCalls = 0;
const wasmBytes = await readFile(new URL('../src/wasm/kiri-sla.wasm', import.meta.url));
globalThis.fetch = async () => {
    fetchCalls++;
    if (fetchCalls === 1) throw new Error('network blip');
    return { arrayBuffer: async () => wasmBytes };
};
const initSrc = await readFile(new URL('../src/kiri/mode/sla/work/init-work.js', import.meta.url), 'utf8');
const initMod = new vm.SourceTextModule(initSrc);
const initMocks = {
    '../../../core/print.js': { newPrint: () => ({}) },
    './slice.js': { sla_slice: () => {} },
    './export.js': { sla_export: () => {} }
};
await initMod.link(specifier => {
    const vals = initMocks[specifier];
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    });
});
await initMod.evaluate();
const { SLA } = initMod.namespace;

await assert.rejects(() => SLA.prepare([], {}, () => {}), /network blip/);
assert.equal(SLA.wasmPromise, null);
await Promise.all([
    SLA.prepare([], {}, () => {}),
    SLA.prepare([], {}, () => {})
]);
assert.equal(fetchCalls, 2, 'concurrent retry calls share single second fetch');
assert.ok(SLA.wasm && typeof SLA.wasm.render === 'function');

console.log('sla-lifecycle-guards tests passed');

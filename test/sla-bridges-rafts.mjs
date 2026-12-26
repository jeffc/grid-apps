// Run with: node --experimental-vm-modules test/sla-bridges-rafts.mjs
// Covers sla-11 (no phantom bridge supports inside holes, nested islands preserved,
// concave/holed !emitted fallback guarded) and sla-18 (tall narrow SLA rafts clamp
// starting offset to 0 and grow monotonically with real POLY.expand).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

globalThis.self = globalThis;
globalThis.THREE = {
    Vector3: class {
        constructor(x = 0, y = 0, z = 0) {
            this.x = x;
            this.y = y;
            this.z = z;
        }
    }
};
globalThis.atob = () => '';
await import('../src/add/array.js');

// Load real geometry, core slice, and FDM layer processing modules.
const pointMod = await import('../src/geo/point.js');
const polygonMod = await import('../src/geo/polygon.js');
const polygonsMod = await import('../src/geo/polygons.js');
const coreSliceMod = await import('../src/kiri/core/slice.js');
const fdmSliceMod = await import('../src/kiri/mode/fdm/work/slice.js');

const { newPolygon } = polygonMod;
const { polygons: realPolys } = polygonsMod;
const { layerDiff: realLayerDiff } = fdmSliceMod;

globalThis.self.kiri_worker = {
    minions: { concurrent: false },
    current: { snap: { url: 'data:image/png;base64,' } }
};

let seenOffsets = [];
let activeSlicesFactory = () => [];
let layerDiffHook = null;

// Wrap real POLY.expand so Clipper executes faithfully while recording offsets.
const trackedPolys = {
    ...realPolys,
    expand: (polys, off, z, out, count, join, miter, minArea) => {
        seenOffsets.push(off);
        return realPolys.expand(polys, off, z, out, count, join, miter, minArea);
    }
};

// Wrap real layerDiff so the !emitted fallback test can attach a zero-segment holed bridge polygon.
const trackedFdmSlice = {
    ...fdmSliceMod,
    layerDiff: (slice, options) => {
        const result = realLayerDiff(slice, options);
        if (layerDiffHook) layerDiffHook(slice, options);
        return result;
    }
};

const src = await readFile(new URL('../src/kiri/mode/sla/work/slice.js', import.meta.url), 'utf8');
const sliceMod = new vm.SourceTextModule(src);
const links = {
    '../../../../geo/slicer.js': {
        slicer: {
            slice: async () => ({ slices: activeSlicesFactory() }),
            sliceZ: () => {}
        }
    },
    '../../../../geo/point.js': pointMod,
    '../../../../geo/polygon.js': polygonMod,
    '../../../../geo/polygons.js': { ...polygonsMod, polygons: trackedPolys },
    '../../../core/slice.js': coreSliceMod,
    '../../fdm/work/slice.js': trackedFdmSlice,
    '../../../../ext/pngjs.esm.js': { PNG: class { parse(_bin, cb) { cb?.(null, null); } } },
    '../core/formats.js': { getSLAFormat: () => '' },
    './init-work.js': { SLA: { legacy: false } }
};
await sliceMod.link(specifier => {
    const vals = links[specifier];
    assert.ok(vals, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [key, value] of Object.entries(vals)) {
            this.setExport(key, value);
        }
    });
});
await sliceMod.evaluate();
const { sla_slice } = sliceMod.namespace;

// Helper to build a square centered at (cx, cy) with half-size r.
function squareAt(cx, cy, r, z = 5) {
    return newPolygon()
        .add(cx - r, cy - r, z)
        .add(cx + r, cy - r, z)
        .add(cx + r, cy + r, z)
        .add(cx - r, cy + r, z);
}

// Compute the total area of polygons on a slice.
function totalArea(polys = []) {
    return polys.reduce((sum, poly) => sum + poly.areaDeep(), 0);
}

// Collect centers of every support polygon emitted on a slice.
function supportCenters(slice) {
    return (slice.supports || []).map(poly => poly.center());
}

function runSlice(proc, slicesFactory, bbox, hook = null) {
    seenOffsets = [];
    activeSlicesFactory = slicesFactory;
    layerDiffHook = hook;
    const widget = {
        slices: [],
        getBoundingBox: () => bbox,
        getPoints: () => []
    };
    const settings = {
        device: { deviceName: 'Test' },
        controller: { healMesh: false, threaded: false },
        process: {
            slaSlice: 0.25,
            slaShell: 0,
            slaFillDensity: 0,
            slaOpenBase: true,
            slaOpenTop: true,
            slaSupportEnable: true,
            slaSupportLayers: 0,
            slaSupportGap: 0,
            slaSupportDensity: 0,
            slaSupportSize: 0.8,
            slaSupportPoints: 8,
            slaSupportAngle: 35,
            ...proc
        }
    };
    return new Promise(resolve => sla_slice(settings, widget, () => {}, () => {
        resolve({ widget, slices: widget.slices, offsets: seenOffsets.slice() });
    }));
}

// 1. Hollow ring overhang driven through full sla_slice -> computeSupports pipeline.
// A distant base pillar at (100, 100) lets the hollow ring at layer 2 form a real overhang bridge.
{
    const { slices } = await runSlice(
        { slaSlice: 0.5, slaSupportDensity: 0.4, slaSupportSize: 0.8 },
        () => [
            { z: 0.25, lines: [], groups: [squareAt(100, 100, 2, 0.25)] },
            { z: 0.75, lines: [], groups: [squareAt(100, 100, 2, 0.75)] },
            { z: 1.25, lines: [], groups: [squareAt(100, 100, 2, 1.25), squareAt(0, 0, 10, 1.25), squareAt(0, 0, 6, 1.25)] },
            { z: 1.75, lines: [], groups: [squareAt(100, 100, 2, 1.75), squareAt(0, 0, 10, 1.75), squareAt(0, 0, 6, 1.75)] }
        ],
        { min: { x: -12, y: -12, z: 0 }, max: { x: 105, y: 105, z: 2 } }
    );
    const bridgeSlice = slices[2];
    assert.ok(bridgeSlice.bridges.some(p => p.inner && p.inner.length === 1), 'layerDiff produced a holed bridge polygon');
    const underRing = supportCenters(slices[1]).filter(c => Math.abs(c.x) < 12 && Math.abs(c.y) < 12);
    assert.ok(underRing.length > 0, 'hollow ring solid annulus receives supports');
    for (const c of underRing) {
        assert.ok(
            !(Math.abs(c.x) < 5.0 && Math.abs(c.y) < 5.0),
            `phantom support placed inside empty hole at (${c.x.toFixed(2)}, ${c.y.toFixed(2)})`
        );
    }
}

// 2. Nested island inside a hollow ring overhang driven through sla_slice -> computeSupports.
{
    const { slices } = await runSlice(
        { slaSlice: 0.5, slaSupportDensity: 0.4, slaSupportSize: 0.8 },
        () => [
            { z: 0.25, lines: [], groups: [squareAt(100, 100, 2, 0.25)] },
            { z: 0.75, lines: [], groups: [squareAt(100, 100, 2, 0.75)] },
            { z: 1.25, lines: [], groups: [squareAt(100, 100, 2, 1.25), squareAt(0, 0, 10, 1.25), squareAt(0, 0, 6, 1.25), squareAt(0, 0, 2, 1.25)] },
            { z: 1.75, lines: [], groups: [squareAt(100, 100, 2, 1.75), squareAt(0, 0, 10, 1.75), squareAt(0, 0, 6, 1.75), squareAt(0, 0, 2, 1.75)] }
        ],
        { min: { x: -12, y: -12, z: 0 }, max: { x: 105, y: 105, z: 2 } }
    );
    const underRing = supportCenters(slices[1]).filter(c => Math.abs(c.x) < 12 && Math.abs(c.y) < 12);
    assert.ok(
        underRing.some(c => Math.hypot(c.x, c.y) < 1.5),
        'nested solid island inside hole receives center support'
    );
    assert.ok(
        !underRing.some(c => Math.abs(c.x) > 3.0 && Math.abs(c.x) < 5.2 && Math.abs(c.y) < 5.2),
        'moat between nested island and hole wall receives no support'
    );
}

// 3. !emitted fallback guard inside sampleBridgePolygon via computeSupports:
// When a holed ring yields zero sampled segments (emitted === 0), center (0, 0) lies
// inside the hole so center.isInPolygon(poly) is false and no support may be emitted.
{
    const { slices } = await runSlice(
        { slaSlice: 0.5, slaSupportLayers: 1, slaSupportGap: 1, slaSupportDensity: 0.4, slaSupportSize: 0.8 },
        () => [
            { z: 0.25, lines: [], groups: [squareAt(0, 0, 10, 0.25), squareAt(0, 0, 6, 0.25)] },
            { z: 0.75, lines: [], groups: [squareAt(0, 0, 10, 0.75), squareAt(0, 0, 6, 0.75)] }
        ],
        { min: { x: -12, y: -12, z: 0 }, max: { x: 12, y: 12, z: 1 } },
        slice => {
            if (!slice.synth && slice.down && !slice.down.tops.length) {
                const outer = squareAt(0, 0, 10, slice.z);
                const hole = squareAt(0, 0, 6, slice.z);
                outer.inner = [hole];
                // Make clone() preserve a no-op forEachSegment so emitted remains 0
                // and sampleBridgePolygon reaches the !emitted fallback center check.
                outer.clone = function () {
                    const copy = squareAt(0, 0, 10, slice.z);
                    copy.inner = [squareAt(0, 0, 6, slice.z)];
                    copy.forEachSegment = () => {};
                    return copy;
                };
                slice.bridges = [outer];
            }
        }
    );
    const gapSlice = slices[1];
    assert.equal(gapSlice.tops.length, 0, 'gap slice sits empty directly below first model slice');
    assert.equal(
        (gapSlice.supports || []).length,
        0,
        'fallback center inside empty hole must not emit a support point'
    );
}

// 4. Tall narrow SLA rafts (sla-18): starting offset is clamped to 0 and raft layers
// expand monotonically with real POLY.expand instead of eroding away.
for (const layers of [20, 40, 100]) {
    const { slices, offsets } = await runSlice(
        {
            slaSlice: 0.05,
            slaSupportLayers: layers,
            slaSupportGap: 0,
            slaSupportDensity: 0
        },
        () => [{ z: 0.025, lines: [], groups: [squareAt(0, 0, 0.75, 0.025)] }],
        { min: { x: -0.75, y: -0.75, z: 0 }, max: { x: 0.75, y: 0.75, z: 2 } }
    );
    assert.equal(offsets[0], 0, `layers=${layers} initial raft offset must be clamped to 0, got ${offsets[0]}`);
    for (let i = 1; i <= layers; i++) {
        assert.ok(
            Math.abs(offsets[i] - 0.05) < 1e-9,
            `layers=${layers} raft expand step ${i} must equal layer height 0.05, got ${offsets[i]}`
        );
    }
    const synthSlices = slices.filter(s => s.synth);
    assert.equal(synthSlices.length, layers);
    let prevArea = 0;
    for (let i = 0; i < synthSlices.length; i++) {
        const area = totalArea(synthSlices[i].topPolys());
        assert.ok(area > 0, `layers=${layers} raft slice ${i} must keep non-empty geometry`);
        assert.ok(area > prevArea, `layers=${layers} raft slice ${i} area (${area}) must exceed previous (${prevArea})`);
        prevArea = area;
    }
}

console.log('sla-bridges-rafts tests passed');

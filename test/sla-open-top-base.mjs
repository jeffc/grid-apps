// Run with: node --experimental-vm-modules test/sla-open-top-base.mjs
// Covers sla-05: real layerDiff (including synthetic rafts and fakedown), real
// polygon union/trimTo cap clipping, stepped shelves, all four open-base/open-top
// combinations, no empty trailing cap slice, and 0 < slaShell < slaSlice / 2.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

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

// Load real geometry, slice, and FDM layer processing modules.
const pointMod = await import('../src/geo/point.js');
const polygonMod = await import('../src/geo/polygon.js');
const polygonsMod = await import('../src/geo/polygons.js');
const coreSliceMod = await import('../src/kiri/core/slice.js');
const fdmSliceMod = await import('../src/kiri/mode/fdm/work/slice.js');

const { newPoint } = pointMod;
const { newPolygon } = polygonMod;
const { polygons: POLY } = polygonsMod;
const { newSlice } = coreSliceMod;
const { layerDiff } = fdmSliceMod;

// Create a closed CCW rectangular polygon at elevation z.
function makeRect(x0, y0, x1, y1, z = 0) {
    return newPolygon()
        .add(x0, y0, z)
        .add(x1, y0, z)
        .add(x1, y1, z)
        .add(x0, y1, z);
}

// Return true when any unioned outer polygon contains a non-trivial inner void.
function hasHole(slice) {
    return slice.unioned.some(poly =>
        poly.inner && poly.inner.some(hole => hole.area() > 1)
    );
}

// Sum net filled area (outer minus holes) across a list of polygons.
function netArea(polys) {
    return polys.reduce((sum, poly) => sum + poly.areaDeep(), 0);
}

// Compute the X/Y bounding box across all polygons in a list.
function boundsOf(polys) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const poly of polys) {
        for (const pt of poly.points) {
            if (pt.x < minX) minX = pt.x;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y < minY) minY = pt.y;
            if (pt.y > maxY) maxY = pt.y;
        }
    }
    return { minX, maxX, minY, maxY };
}

// Check whether a point (x, y) lies inside the filled region of any polygon (outside its holes).
function isFilledAt(polys, x, y) {
    const pt = newPoint(x, y, 0);
    return polys.some(poly => {
        if (!pt.isInPolygon(poly)) return false;
        if (poly.inner && poly.inner.some(hole => pt.isInPolygon(hole))) return false;
        return true;
    });
}

// Ensure worker context expected by sla_slice is initialized.
globalThis.self.kiri_worker = {
    minions: { concurrent: false },
    current: { snap: { url: 'data:image/png;base64,' } }
};

let activeSlicesFactory = () => [];

const source = await readFile(new URL('../src/kiri/mode/sla/work/slice.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const links = {
    '../../../../geo/slicer.js': {
        slicer: {
            slice: async () => ({ slices: activeSlicesFactory() }),
            sliceZ: () => {}
        }
    },
    '../../../../geo/point.js': pointMod,
    '../../../../geo/polygon.js': polygonMod,
    '../../../../geo/polygons.js': polygonsMod,
    '../../../core/slice.js': coreSliceMod,
    '../../fdm/work/slice.js': fdmSliceMod,
    '../../../../ext/pngjs.esm.js': { PNG: class { parse(_bin, cb) { cb?.(null, null); } } },
    '../core/formats.js': { getSLAFormat: () => '' },
    './init-work.js': { SLA: { legacy: false } }
};
await mod.link(specifier => {
    const vals = links[specifier];
    assert.ok(vals, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [key, value] of Object.entries(vals)) {
            this.setExport(key, value);
        }
    });
});
await mod.evaluate();
const { sla_slice } = mod.namespace;

function runSlice(proc, slicesFactory, maxZ = 3) {
    activeSlicesFactory = slicesFactory;
    const widget = {
        slices: [],
        getBoundingBox: () => ({ min: { x: 0, y: 0, z: 0 }, max: { x: 20, y: 20, z: maxZ } }),
        getPoints: () => []
    };
    const settings = {
        device: { deviceName: 'Test' },
        controller: { healMesh: false, threaded: false },
        process: { slaSlice: 0.5, slaShell: 1.0, slaFillDensity: 0, slaSupportEnable: false, ...proc }
    };
    return new Promise(resolve => sla_slice(settings, widget, () => {}, () => resolve(widget.slices)));
}

const boxLayers = () => [0, 1, 2, 3, 4, 5].map(i => {
    const z = i * 0.5 + 0.25;
    return { z, lines: [], groups: [makeRect(0, 0, 20, 20, z)] };
});

// 1. Both closed: no empty trailing cap slice; bottom 2 and top 2 solid, middle 2 hollow.
const closed = await runSlice({ slaOpenBase: false, slaOpenTop: false }, boxLayers);
assert.equal(closed.length, 6, 'no empty cap slice appended');
assert.deepEqual(closed.map(hasHole), [false, false, true, true, false, false]);
assert.ok(Math.abs(netArea(closed[0].unioned) - 400) < 1, 'bottom slice is solid 20x20');
assert.ok(netArea(closed[2].unioned) < 120, 'middle slice is hollowed to perimeter shell');
assert.ok(Math.abs(netArea(closed[5].unioned) - 400) < 1, 'top slice is solid 20x20');

// 2. Open base only: bottom stays hollow, top 2 closed.
const openBase = await runSlice({ slaOpenBase: true, slaOpenTop: false }, boxLayers);
assert.deepEqual(openBase.map(hasHole), [true, true, true, true, false, false]);
assert.equal(openBase[0].bridges.length, 0, 'open base emits no base bridges');

// 3. Open top only: bottom 2 closed, top stays hollow.
const openTop = await runSlice({ slaOpenBase: false, slaOpenTop: true }, boxLayers);
assert.deepEqual(openTop.map(hasHole), [false, false, true, true, true, true]);
assert.ok(openTop[0].bridges.length > 0, 'closed base emits base bridge');

// 4. Both open: all 6 layers remain hollow.
const bothOpen = await runSlice({ slaOpenBase: true, slaOpenTop: true }, boxLayers);
assert.deepEqual(bothOpen.map(hasHole), [true, true, true, true, true, true]);

// 5. Tiny positive shell (0 < slaShell < slaSlice / 2) still clamps solidLayers >= 1.
const thinOpen = await runSlice({ slaShell: 0.1, slaSlice: 0.5, slaOpenBase: true, slaOpenTop: true }, boxLayers);
assert.deepEqual(thinOpen.map(hasHole), [true, true, true, true, true, true]);
assert.ok(netArea(thinOpen[0].unioned) < 20, 'thin shell hollows slices instead of falling back to solid');

const thinClosed = await runSlice({ slaShell: 0.1, slaSlice: 0.5, slaOpenBase: false, slaOpenTop: false }, boxLayers);
assert.deepEqual(thinClosed.map(hasHole), [false, true, true, true, true, false]);

// 6. Hollow box sitting on a synthetic raft: real layerDiff must treat down.synth as empty.
const raftClosed = await runSlice({
    slaOpenBase: false,
    slaOpenTop: false,
    slaSupportEnable: true,
    slaSupportLayers: 2,
    slaSupportGap: 0,
    slaSupportDensity: 0
}, boxLayers);
const raftClosedModels = raftClosed.filter(s => !s.synth);
assert.equal(raftClosedModels.length, 6);
assert.equal(raftClosedModels[0].down.synth, true, 'first model slice sits directly on synthetic raft');
assert.ok(raftClosedModels[0].bridges.length > 0, 'closed base over synthetic raft emits base bridges');
assert.ok(Math.abs(netArea(raftClosedModels[0].bridges) - 400) < 1, 'base bridge covers full 20x20 footprint');
assert.deepEqual(raftClosedModels.map(hasHole), [false, false, true, true, false, false]);

const raftOpenBase = await runSlice({
    slaOpenBase: true,
    slaOpenTop: false,
    slaSupportEnable: true,
    slaSupportLayers: 2,
    slaSupportGap: 0,
    slaSupportDensity: 0
}, boxLayers);
const raftOpenModels = raftOpenBase.filter(s => !s.synth);
assert.equal(raftOpenModels[0].down.synth, true);
assert.equal(raftOpenModels[0].bridges.length, 0, 'open base over synthetic raft suppresses base bridges');
assert.deepEqual(raftOpenModels.map(hasHole), [true, true, true, true, false, false]);

// 7. Direct real layerDiff checks for synthetic raft handling (larger and smaller rafts) and fakedown.
function buildDiffPair(downRect, topRect, downSynth) {
    const down = newSlice(0.25).addTops([makeRect(...downRect, 0.25)]);
    down.index = 0;
    down.synth = downSynth;
    const top = newSlice(0.75).addTops([makeRect(...topRect, 0.75)]);
    top.index = 1;
    const up = newSlice(1.25).addTops([makeRect(...topRect, 1.25)]);
    up.index = 2;
    down.up = top;
    top.down = down;
    top.up = up;
    up.down = top;
    return { down, top, up };
}

// Larger synthetic raft with fakedown=true must still detect the full 20x20 base bridge.
{
    const { top } = buildDiffPair([-1, -1, 21, 21], [0, 0, 20, 20], true);
    layerDiff(top, { sla: true, area: 1e-6, thick: 0, fakedown: true });
    assert.equal(top.bridges.length, 1, 'synth raft treated as empty when fakedown is true');
    assert.ok(Math.abs(netArea(top.bridges) - 400) < 1, 'full base bridge area emitted over larger synth raft');
}

// Larger synthetic raft with fakedown=false must emit no base bridge.
{
    const { top } = buildDiffPair([-1, -1, 21, 21], [0, 0, 20, 20], true);
    layerDiff(top, { sla: true, area: 1e-6, thick: 0, fakedown: false });
    assert.equal(top.bridges.length, 0, 'fakedown=false suppresses base bridges over larger synth raft');
}

// Smaller synthetic raft with fakedown=false must still suppress base bridge generation completely.
{
    const { top } = buildDiffPair([5, 5, 15, 15], [0, 0, 20, 20], true);
    layerDiff(top, { sla: true, area: 1e-6, thick: 0, fakedown: false });
    assert.equal(top.bridges.length, 0, 'fakedown=false suppresses bridges even when synth raft is smaller');
}

// Smaller synthetic raft with fakedown=true must emit the full 20x20 base (not just the overhang ring).
{
    const { top } = buildDiffPair([5, 5, 15, 15], [0, 0, 20, 20], true);
    layerDiff(top, { sla: true, area: 1e-6, thick: 0, fakedown: true });
    assert.equal(top.bridges.length, 1);
    assert.ok(Math.abs(netArea(top.bridges) - 400) < 1, 'fakedown=true over smaller synth raft yields full 400 mm^2 base');
}

// Non-synthetic real model slice below with fakedown=false still detects real overhang bridges and shelf flats.
{
    const { down, top } = buildDiffPair([0, 0, 20, 10], [0, 0, 20, 20], false);
    layerDiff(top, { sla: true, area: 1e-6, thick: 0, fakedown: false });
    assert.ok(Math.abs(netArea(top.bridges) - 200) < 1, 'real overhang bridge preserved when down is not synth');
    assert.equal(down.flats.length, 0, 'no flat shelf on smaller lower layer');
}

// 8. Stepped geometry: base cap projection trims to narrower upper slice via real POLY.trimTo.
const stepNarrowAbove = () => [
    { z: 0.25, lines: [], groups: [makeRect(0, 0, 20, 20, 0.25)] },
    { z: 0.75, lines: [], groups: [makeRect(0, 0, 10, 20, 0.75)] },
    { z: 1.25, lines: [], groups: [makeRect(0, 0, 10, 20, 1.25)] },
    { z: 1.75, lines: [], groups: [makeRect(0, 0, 10, 20, 1.75)] },
    { z: 2.25, lines: [], groups: [makeRect(0, 0, 10, 20, 2.25)] }
];
const trimmedBase = await runSlice({ slaOpenBase: false, slaOpenTop: false }, stepNarrowAbove, 2.5);
assert.equal(hasHole(trimmedBase[1]), false, 'base cap projects upward onto slice 1');
assert.ok(Math.abs(netArea(trimmedBase[1].unioned) - 200) < 1, 'projected 20x20 base cap trimmed to 10x20 slice 1');
assert.ok(boundsOf(trimmedBase[1].unioned).maxX <= 10.01, 'trimmed cap does not extend outside slice 1 outline');
assert.equal(hasHole(trimmedBase[2]), true, 'slice 2 above solidLayers remains hollow');

// 9. Stepped internal horizontal shelf: top flat projection caps the exposed shelf without closing the tower shaft.
const shelfLayers = () => [
    { z: 0.25, lines: [], groups: [makeRect(0, 0, 20, 20, 0.25)] },
    { z: 0.75, lines: [], groups: [makeRect(0, 0, 20, 20, 0.75)] },
    { z: 1.25, lines: [], groups: [makeRect(0, 0, 20, 20, 1.25)] },
    { z: 1.75, lines: [], groups: [makeRect(0, 0, 20, 20, 1.75)] },
    { z: 2.25, lines: [], groups: [makeRect(0, 0, 10, 20, 2.25)] },
    { z: 2.75, lines: [], groups: [makeRect(0, 0, 10, 20, 2.75)] },
    { z: 3.25, lines: [], groups: [makeRect(0, 0, 10, 20, 3.25)] }
];
const shelfClosed = await runSlice({ slaOpenBase: true, slaOpenTop: false }, shelfLayers, 3.5);
assert.ok(Math.abs(netArea(shelfClosed[3].flats) - 200) < 1, 'real layerDiff emits 10x20 shelf flat on slice 3');
assert.equal(isFilledAt(shelfClosed[3].unioned, 15, 10), true, 'closed top caps exposed shelf on slice 3');
assert.equal(isFilledAt(shelfClosed[2].unioned, 15, 10), true, 'closed top projects shelf downward onto slice 2');
assert.equal(isFilledAt(shelfClosed[3].unioned, 5, 10), false, 'tower shaft stays hollow beneath open tower interior');
assert.equal(isFilledAt(shelfClosed[2].unioned, 5, 10), false, 'tower shaft stays hollow on slice 2');

const shelfOpen = await runSlice({ slaOpenBase: true, slaOpenTop: true }, shelfLayers, 3.5);
assert.equal(isFilledAt(shelfOpen[3].unioned, 15, 10), false, 'open top leaves exposed shelf hollow on slice 3');
assert.equal(isFilledAt(shelfOpen[2].unioned, 15, 10), false, 'open top leaves slice 2 hollow under shelf');

console.log('sla-open-top-base tests passed');

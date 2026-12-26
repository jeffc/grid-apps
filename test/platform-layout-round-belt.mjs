// Run with: node --experimental-vm-modules test/platform-layout-round-belt.mjs
// Verify round-bed depth lookup and block sorting in platform.layout() (fdm-42),
// plus group root promotion in Group.remove() and single-move-per-group belt layout (fdm-43).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = {};

// 1. Test Group.remove root reassignment directly on src/kiri/core/widget.js.
const widgetSrc = await readFile(new URL('../src/kiri/core/widget.js', import.meta.url), 'utf8');
const widgetMod = new vm.SourceTextModule(widgetSrc);
await widgetMod.link(specifier => {
    const mocks = {
        '../core/codec.js': { decode: () => null },
        '../../mesh/util.js': { util: {} },
        '../../mesh/tool.js': { tool: {} },
        '../../geo/points.js': { verticesToPoints: () => [] },
        '../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../geo/polygon.js': { newPolygon: () => ({}) },
        '../../geo/polygons.js': { polygons: {} },
        '../../geo/slicer.js': { checkOverUnderOn: () => {}, intersectPoints: () => [] },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected widget import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await widgetMod.evaluate();
const { Widget: RealWidget } = widgetMod.namespace;
const g = RealWidget.Groups.forid('w1');
g.push({ id: 'w1' }, { id: 'w2' });
assert.equal(g.id, 'w1');
RealWidget.Groups.remove(g[0]);
assert.equal(g.length, 1);
assert.equal(g.id, 'w2', 'removing root widget must promote surviving member id');

// 2. Test platform.layout() directly on src/kiri/app/platform.js.
const platformSrc = await readFile(new URL('../src/kiri/app/platform.js', import.meta.url), 'utf8');
const platformMod = new vm.SourceTextModule(platformSrc);

let settings = {
    mode: 'FDM',
    device: { bedRound: true, bedBelt: false, bedWidth: 250, bedDepth: 250 },
    controller: { spaceLayout: 1, spaceRandoX: false, spaceSnap: false },
    process: { firstLayerBeltLead: 0, firstLayerBrim: 0, outputBrimCount: 0, outputBrimOffset: 0 },
};
let widgetsList = [];
let blocks = [];
const packerCalls = [];

class MockPacker {
    constructor(w, h) {
        this.w = w;
        this.h = h;
        packerCalls.push({ w, h });
    }
    fit(items) {
        packerCalls[packerCalls.length - 1].order = items.map(it => it.id);
        let x = 0, y = 0, rowH = 0, maxW = 0, maxH = 0, packed = true;
        for (const it of items) {
            if (x + it.w > this.w) { x = 0; y += rowH + 1; rowH = 0; }
            if (y + it.h > this.h || it.w > this.w) { packed = false; break; }
            it.fit = { x, y };
            x += it.w + 1;
            rowH = Math.max(rowH, it.h);
            maxW = Math.max(maxW, x - 1);
            maxH = Math.max(maxH, y + rowH);
        }
        this.packed = packed;
        this.max = { w: maxW, h: maxH };
        return this;
    }
}

await platformMod.link(specifier => {
    const mocks = {
        '../../moto/webui.js': { $: () => null, h: {} },
        '../core/utils.js': { ajax: () => {}, js2o: () => null },
        './api.js': {
            api: {
                conf: { get: () => settings },
                mode: { get_id: () => settings.mode },
                device: { isBelt: () => Boolean(settings.device.bedBelt) },
                widgets: { all: () => widgetsList, count: () => widgetsList.length, each: fn => widgetsList.forEach(fn) },
                space: { update() {}, auto_save() {} },
                view: { is_arrange: () => true, set_arrange() {}, hide_slices() {}, unit_scale: () => 1 },
                event: { emit() {} },
                show: { alert: () => {} },
                hide: { alert: () => {} },
                uc: {}, ui: { autoLayout: { checked: true }, spaceLayout: { checked: true } },
                const: { VIEWS: { ARRANGE: 0 } },
                language: { current: {} },
            },
        },
        './consts.js': { MODES: { FDM: 1 } },
        './color/schemes.js': { colorSchemeRegistry: { getScheme: () => ({}) } },
        '../../load/file.js': { load: () => {} },
        '../../load/url.js': { load_url: () => {} },
        '../../geo/bounds.js': { newBounds: () => ({ isEmpty: () => true, update() {}, minx: 0, maxx: 0, miny: 0, maxy: 0 }) },
        './pack.js': { Packer: MockPacker },
        '../../moto/space.js': {
            space: {
                platform: { size: () => ({ x: 250, y: 5, z: 250 }), update_bounds() {}, set_origin() {}, setMaxZ() {}, set_bounds() {}, setRulers() {}, setOrigin() {} },
                update() {},
            },
        },
        '../../ext/three.js': {
            THREE: {
                Vector3: class { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } },
                Box3: class {
                    constructor() { this.min = { x: 0, y: 0, z: 0 }; this.max = { x: 0, y: 0, z: 0 }; }
                    isEmpty() { return true; }
                    set(min, max) { this.min = { ...min }; this.max = { ...max }; return this; }
                    expandByObject() {}
                    union() {}
                    makeEmpty() {}
                },
            },
        },
        './widget.js': { Widget: { Groups: { blocks: () => blocks.slice() } }, newWidget: () => ({}), clearPendingSaveTimer: () => {} },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected platform import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await platformMod.evaluate();
const { platform } = platformMod.namespace;

// fdm-42: round bed reads sz.z (250), not plate height sz.y (5), and sorts blocks largest first.
blocks = [
    { id: 'small', w: 10, h: 10, move() {} },
    { id: 'large', w: 100, h: 100, move() {} },
    { id: 'med', w: 50, h: 50, move() {} },
];
platform.layout();
assert.equal(packerCalls[0].w, 125);
assert.equal(packerCalls[0].h, 125, 'round bed must use sz.z (depth), not sz.y (plate thickness)');
assert.deepEqual(packerCalls[0].order, ['large', 'med', 'small'], 'blocks must be sorted descending before packing');

// fdm-43: belt mode spaceLayout=0 and spaceRandoX call move() once per group (root only).
settings.device.bedBelt = true;
settings.controller.spaceLayout = 0;
settings.controller.spaceRandoX = true;
const moveCounts = { w1: 0, w2: 0 };
const sharedGroup = { id: 'w1' };
const makeW = (id, y) => ({
    id,
    group: sharedGroup,
    mesh: { getBoundingBox: () => ({ max: { z: 20 } }) },
    track: { pos: { x: 0, y, z: 0 }, box: { w: 20, h: 20, d: 20 }, ignore: false },
    meta: { disabled: false },
    getBoundingBox: () => ({ min: { x: -10, y: -10, z: 0 }, max: { x: 10, y: 10, z: 20 }, clone() { return this; } }),
    setTopZ() {},
    move() { moveCounts[id]++; },
});
widgetsList = [makeW('w1', 0), makeW('w2', 5)];
platform.layout();
assert.equal(moveCounts.w1, 3, 'root moves once in each of the 3 belt layout passes');
assert.equal(moveCounts.w2, 0, 'non-root group member must not be moved directly');

console.log('platform-layout-round-belt: all checks passed');

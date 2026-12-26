// Run with: node --experimental-vm-modules test/dragknife.mjs
// Verify DragKnife isKnife handling (laser-01), prepare immutability/simple (laser-12), and corner overcut/open paths (laser-13).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = globalThis;
globalThis.THREE = {
    Vector3: class Vector3 {
        constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    },
    Box3: class Box3 {
        constructor() {
            this.min = { x: Infinity, y: Infinity, z: Infinity };
            this.max = { x: -Infinity, y: -Infinity, z: -Infinity };
        }
        expandByPoint(p) {
            this.min.x = Math.min(this.min.x, p.x);
            this.min.y = Math.min(this.min.y, p.y);
            this.min.z = Math.min(this.min.z, p.z);
            this.max.x = Math.max(this.max.x, p.x);
            this.max.y = Math.max(this.max.y, p.y);
            this.max.z = Math.max(this.max.z, p.z);
            return this;
        }
    },
};

const moduleCache = new Map();
async function loadModule(url) {
    const key = url.href;
    if (moduleCache.has(key)) return moduleCache.get(key);
    const source = await readFile(url, 'utf8');
    const mod = new vm.SourceTextModule(source, { identifier: key });
    moduleCache.set(key, mod);
    return mod;
}

async function loadRealWithOverrides(entryUrl, overrides) {
    const mod = await loadModule(entryUrl);
    await mod.link(async (specifier, ref) => {
        const resolved = specifier.startsWith('.') ? new URL(specifier, ref.identifier).href : specifier;
        if (specifier in overrides || resolved in overrides) {
            const values = specifier in overrides ? overrides[specifier] : overrides[resolved];
            const cacheKey = `override:${resolved}`;
            if (moduleCache.has(cacheKey)) return moduleCache.get(cacheKey);
            const syn = new vm.SyntheticModule(Object.keys(values), function () {
                for (const [key, value] of Object.entries(values)) {
                    this.setExport(key, value);
                }
            });
            moduleCache.set(cacheKey, syn);
            return syn;
        }
        return loadModule(new URL(specifier, ref.identifier));
    });
    await mod.evaluate();
    return mod.namespace;
}

// Pre-load real geo modules (Polygon.clone(deep) only clones inner when deep is truthy)
const earcutUrl = new URL('../src/ext/earcut.js', import.meta.url).href;
const packUrl = new URL('../src/kiri/app/pack.js', import.meta.url).href;
const printUrl = new URL('../src/kiri/core/print.js', import.meta.url).href;
const renderUrl = new URL('../src/kiri/core/render.js', import.meta.url).href;
const slicerUrl = new URL('../src/geo/slicer.js', import.meta.url).href;
const sliceUrl = new URL('../src/kiri/core/slice.js', import.meta.url).href;
const objUrl = new URL('../src/load/obj.js', import.meta.url).href;
const quickjsUrl = new URL('../src/moto/quickjs.js', import.meta.url).href;

let lastRenderOpts = null;
const capturedPolyPrintCalls = [];

const baseOverrides = {
    [earcutUrl]: { default: () => [] },
    [quickjsUrl]: { createVM: () => Promise.resolve({ eval() {} }) },
    [packUrl]: {
        Packer: class {
            pack(tiles) {
                tiles.forEach(tile => { tile.fit = { x: 0, y: 0 }; });
                return { max: { w: 100, h: 100 } };
            }
        },
    },
    [renderUrl]: {
        render: {
            path(output, cb, opts) {
                lastRenderOpts = opts;
                return output;
            },
        },
    },
    [slicerUrl]: { slicer: {} },
    [sliceUrl]: { newSlice: () => ({}) },
    [objUrl]: { encode: () => '' },
};

const { newPoint } = await loadRealWithOverrides(new URL('../src/geo/point.js', import.meta.url), baseOverrides);
const { newPolygon } = await loadRealWithOverrides(new URL('../src/geo/polygon.js', import.meta.url), baseOverrides);
const printRealMod = await loadRealWithOverrides(new URL('../src/kiri/core/print.js', import.meta.url), baseOverrides);

const laserMod = await loadRealWithOverrides(new URL('../src/kiri/mode/laser/init-work.js', import.meta.url), {
    ...baseOverrides,
    [printUrl]: {
        newPrint: (s) => ({
            settings: s,
            polyPrintPath(poly, currentPos, group, options) {
                capturedPolyPrintCalls.push({ poly, options });
                poly.points.forEach(pt => group.push({ point: pt.clone(), emit: 1, thick: 1 }));
                return poly.points.at(-1);
            },
        }),
    },
});
const { LASER, FUNC, TYPE } = laserMod;

const dragMod = await loadRealWithOverrides(new URL('../src/kiri/mode/drag/init-work.js', import.meta.url), {
    ...baseOverrides,
    '../laser/init-work.js': { LASER, FUNC, TYPE },
});
const { DRAG } = dragMod;
DRAG.init({});

function coordsOf(poly) {
    return poly.points.map(p => [Number(p.x.toFixed(4)), Number(p.y.toFixed(4)), Number(p.z.toFixed(4))]);
}

// --- Verify real Polygon.clone() stays shallow when deep is omitted ---
const cloneCheckOuter = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 40, 40);
cloneCheckOuter.addInner(newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 10, 10));
assert.equal(cloneCheckOuter.clone().inner, undefined, 'real Polygon.clone() without deep=true must drop inner holes');
assert.equal(cloneCheckOuter.clone(true).inner?.length, 1, 'real Polygon.clone(true) must preserve inner holes');

// --- laser-13: corner overcut point and open-path direction ---
const cwSquare = newPolygon([newPoint(0, 0), newPoint(0, 10), newPoint(10, 10), newPoint(10, 0)]);
const comp = DRAG.generateDragKnifePath(cwSquare, 2);
const pts = comp.points.map(p => [Number(p.x.toFixed(4)), Number(p.y.toFixed(4))]);
assert.deepEqual(pts[0], [0, 2], 'first offset point should be (0, 2)');
assert.deepEqual(pts[1], [0, 12], 'tangent overcut point (0, 12) must follow (0, 2)');

const openCCW = newPolygon([newPoint(0, 0), newPoint(10, 0), newPoint(10, 10)]);
openCCW.open = true;
const compOpen = DRAG.generateDragKnifePath(openCCW, 2);
assert.deepEqual(
    [Number(compOpen.points[0].x.toFixed(2)), Number(compOpen.points[0].y.toFixed(2))],
    [2, 0],
    'open CCW path must not reverse start'
);
assert.deepEqual(
    [Number(compOpen.points.at(-1).x.toFixed(2)), Number(compOpen.points.at(-1).y.toFixed(2))],
    [10, 12],
    'open CCW path must not reverse end'
);

const ccwSquare = newPolygon([newPoint(0, 0), newPoint(10, 0), newPoint(10, 10), newPoint(0, 10)]);
assert.equal(ccwSquare.isClockwise(), false, 'input square starts CCW');
DRAG.generateDragKnifePath(ccwSquare, 2);
assert.equal(ccwSquare.isClockwise(), true, 'closed CCW polygon still normalizes to CW');

// Verify polyPrintPath in real src/kiri/core/print.js preserves open-path direction
const openPrintPoly = newPolygon([newPoint(0, 0), newPoint(10, 0), newPoint(10, 10)]);
openPrintPoly.open = true;
const printer = printRealMod.newPrint({
    controller: { devel: false },
    device: { extruders: [] },
    process: { outputShellMult: 1, outputFeedrate: 100, outputSeekrate: 100, outputMinSpeed: 10, outputShortPoly: 0 },
}, []);
let setCwCalled = false;
openPrintPoly.setClockwise = () => { setCwCalled = true; };
printer.polyPrintPath(openPrintPoly, newPoint(0, 0), [], { simple: true, open: true });
assert.equal(setCwCalled, false, 'polyPrintPath must not call setClockwise() on open paths');

// --- laser-01 + laser-12: prepare immutability, moves: isKnife, simple: isKnife, and Z lifts ---
const rawPoly = newPolygon([newPoint(0, 0), newPoint(0, 10), newPoint(10, 10), newPoint(10, 0)]);
const initialCoords = coordsOf(rawPoly);
const widget = {
    track: { ignore: false },
    meta: { disabled: false },
    bounds: { max: { z: 1 } },
    slices: [{ z: 0, thick: 1, index: 0, offset: [rawPoly] }],
};
const settings = {
    mode: 'DRAG',
    device: { bedWidth: 200, bedDepth: 200, gcodeSpace: true, gcodePre: [], gcodePost: [], gcodeKnifeDn: [';; dn'], gcodeKnifeUp: [';; up'] },
    process: {
        ctOutLayer: false, ctOutTileSpacing: 1, ctSliceSingle: true,
        ctOriginCenter: true, ctOriginBounds: false, ctOriginOffX: 0, ctOriginOffY: 0,
        ctOutStack: false, ctOutMerged: false, ctOutKnifeTip: 2, ctOutKnifeDepth: 1,
        ctOutKnifePasses: 2, ctOutShaper: false, ctOutGroup: true, ctOutMark: false,
        ctOutPower: 100, ctOutSpeed: 1000, outputInvertX: false, outputInvertY: false,
    },
};
self.kiri_worker = { current: { mode: 'DRAG' } };

const out1 = await LASER.prepare([widget], settings, () => {});
assert.equal(lastRenderOpts.moves, true, 'DRAG prepare must pass moves: true to render.path');
assert.deepEqual(coordsOf(widget.slices[0].offset[0]), initialCoords, 'slice.offset vertices and winding must remain unmutated after prepare');
assert.equal(capturedPolyPrintCalls[0].options.simple, true, 'unmerged DRAG prepare passes simple: true');

const out2 = await LASER.prepare([widget], settings, () => {});
assert.deepEqual(
    out1[0].map(r => [Number(r.point.x.toFixed(4)), Number(r.point.y.toFixed(4)), Number(r.point.z.toFixed(4))]),
    out2[0].map(r => [Number(r.point.x.toFixed(4)), Number(r.point.y.toFixed(4)), Number(r.point.z.toFixed(4))]),
    'repeat prepare must produce identical vertex coordinates'
);

// ctOutKnifeTip === 0 keeps exact original vertices and leaves slice.offset isolated
capturedPolyPrintCalls.length = 0;
const outZeroTip = await LASER.prepare([widget], { ...settings, process: { ...settings.process, ctOutKnifeTip: 0 } }, () => {});
assert.equal(outZeroTip[0].length, 4, 'zero knife tip offset must keep 4 vertices');
assert.notEqual(capturedPolyPrintCalls[0].poly.points[0], widget.slices[0].offset[0].points[0], 'zero knife tip offset must deep-clone points');
assert.ok(outZeroTip[0].every(r => Number.isFinite(r.point.x) && Number.isFinite(r.point.y)), 'zero knife tip offset must produce finite coordinates');

// merged mode passes simple: true and emits the drag-compensated path
capturedPolyPrintCalls.length = 0;
const mergedOut = await LASER.prepare([widget], { ...settings, process: { ...settings.process, ctOutMerged: true } }, () => {});
assert.equal(capturedPolyPrintCalls[0].options.simple, true, 'merged DRAG prepare must pass simple: true');
assert.equal(mergedOut.length, 1, 'merged mode must emit 1 combined layer');
assert.equal(mergedOut[0].length, out1[0].length, 'merged DRAG path must match single-slice drag-knife vertex count');
assert.deepEqual(coordsOf(widget.slices[0].offset[0]), initialCoords, 'merged prepare must not mutate slice.offset');

// Non-DRAG LASER mode with real Polygon containing an inner hole on a widget translated off-origin
const holedOuter = newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 40, 40);
holedOuter.addInner(newPolygon().centerRectangle({ x: 0, y: 0, z: 0 }, 10, 10));
const movedWidget = {
    track: { ignore: false, pos: { x: 15, y: 10, z: 0 } },
    meta: { disabled: false },
    bounds: { max: { z: 1 } },
    slices: [{ z: 0, thick: 1, index: 0, offset: [holedOuter] }],
};
capturedPolyPrintCalls.length = 0;
self.kiri_worker = { current: { mode: 'LASER' } };
await LASER.prepare([movedWidget], { ...settings, mode: 'LASER' }, () => {});
assert.equal(capturedPolyPrintCalls.length, 2, 'translated LASER widget with inner hole must emit both inner and outer loops');
assert.equal(lastRenderOpts.moves, false, 'non-DRAG LASER prepare must pass moves: false to render.path');

// exportGCode emits Z lifts, multi-pass depth, and numeric poly id
const gcode = LASER.exportGCode(settings, [
    [
        { point: newPoint(0, 0, 0), emit: 0, thick: 1 },
        { point: newPoint(10, 0, 0), emit: 1, thick: 1 },
        { point: newPoint(10, 10, 0), emit: 1, thick: 1 },
    ],
]);
assert.ok(gcode.includes('; start new poly id=0 len=3'), 'poly comment must use numeric id, not undefined');
assert.ok(!gcode.includes('id=undefined'), 'must not emit id=undefined');
assert.ok(gcode.includes('G0 Z5'), 'must lift to Z5');
assert.ok(gcode.includes('G0 Z-1'), 'pass 1 must plunge to Z-1');
assert.ok(gcode.includes('G0 Z-2'), 'pass 2 must plunge to Z-2');

console.log('dragknife: all assertions passed');

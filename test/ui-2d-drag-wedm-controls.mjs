// Run with: node --experimental-vm-modules test/ui-2d-drag-wedm-controls.mjs
// Executes all five modified modules via vm.SourceTextModule with faithful dependency stubs:
// defaults.js, laser/init-menu.js, app/export.js, laser/init-work.js, and wedm/init-ui.js.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = {};

// Helper to load an ES module from source with an explicit import mock map.
async function loadModule(relPath, mocks, context = undefined) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const options = context ? { context, identifier: relPath } : { identifier: relPath };
    const mod = new vm.SourceTextModule(source, options);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} from ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) {
                this.setExport(key, value);
            }
        }, context ? { context } : undefined);
    });
    await mod.evaluate();
    return mod.namespace;
}

// 1. ui-07: defaults.js sets ctOutStack=false for DRAG (matching LASER, WJET, WEDM).
const { conf } = await loadModule('../src/kiri/app/conf/defaults.js', {});
assert.equal(conf.defaults.drag.p.ctOutStack, false, 'drag.p.ctOutStack must default to false');
assert.equal(conf.defaults.laser.p.ctOutStack, false, 'laser.p.ctOutStack must default to false');
assert.equal(conf.defaults.wjet.p.ctOutStack, false, 'wjet.p.ctOutStack must default to false');
assert.equal(conf.defaults.wedm.p.ctOutStack, false, 'wedm.p.ctOutStack must default to false');

// 2. ui-07 & ui-08: laser/init-menu.js gates visibility on LASER mode and omits dead ctAdaptive.
let menuIsLaser = false;
const menuUi = {
    ctSliceHeight: { value: '0' },
    ctSliceSingle: { checked: false },
    ctOutStack: { checked: true },
    ctOutMark: { checked: false },
    ctOutMerged: { checked: false },
    ctOriginCenter: { checked: false },
    ctOriginBounds: { checked: true },
};
const menuLang = new Proxy({}, { get: (_target, key) => String(key) });
const menuMod = await loadModule('../src/kiri/mode/laser/init-menu.js', {
    '../../app/api.js': {
        api: {
            language: { current: menuLang },
            const: { MODES: { LASER: 0, DRAG: 1, WJET: 2, WEDM: 3 } },
            web: { $: id => ({ id }) },
            event: { emit() {} },
            mode: { is_laser: () => menuIsLaser },
            ui: menuUi,
            uc: {
                bound: (lo, hi) => ({ lo, hi }),
                toInt: v => parseInt(v, 10),
                toFloat: v => parseFloat(v),
                newBlank: opt => ({ kind: 'blank', ...opt }),
                newButton: (label, fn, opt) => ({ kind: 'button', label, fn, ...opt }),
                newBoolean: (label, fn, opt) => ({ kind: 'boolean', label, fn, ...opt }),
                newGroup: (label, el, opt) => ({ kind: 'group', label, el, ...opt }),
                newInput: (label, opt) => ({ kind: 'input', label, ...opt }),
                newRow: (items, opt) => ({ kind: 'row', items, ...opt }),
            },
        },
    },
});
const controls = menuMod.menu();
assert.equal('ctAdaptive' in controls, false, 'dead ctAdaptive WireEDM control must be removed');

// Outside LASER mode, stale ctOutStack=true must NOT hide merged, group, layer, or mark toggles.
menuIsLaser = false;
menuUi.ctOutStack.checked = true;
menuUi.ctOutMark.checked = false;
assert.equal(controls.ctOutMerged.show(), true, 'ctOutMerged stays visible in non-LASER with stale ctOutStack');
assert.equal(controls.ctOutGroup.show(), true, 'ctOutGroup stays visible in non-LASER with stale ctOutStack');
assert.equal(controls.ctOutLayer.show(), true, 'ctOutLayer stays visible in non-LASER with stale ctOutStack');
assert.equal(controls.ctOutMark.show(), true, 'ctOutMark stays visible in non-LASER with stale ctOutStack');

// ctOutMark still hides ctOutGroup even outside LASER mode.
menuUi.ctOutMark.checked = true;
assert.equal(controls.ctOutGroup.show(), false, 'ctOutGroup still hides when ctOutMark is checked');
menuUi.ctOutMark.checked = false;

// In LASER mode, ctOutStack=true hides those four controls as intended.
menuIsLaser = true;
assert.equal(controls.ctOutMerged.show(), false, 'ctOutMerged hides when LASER + ctOutStack');
assert.equal(controls.ctOutGroup.show(), false, 'ctOutGroup hides when LASER + ctOutStack');
assert.equal(controls.ctOutLayer.show(), false, 'ctOutLayer hides when LASER + ctOutStack');
assert.equal(controls.ctOutMark.show(), false, 'ctOutMark hides when LASER + ctOutStack');

menuUi.ctOutStack.checked = false;
assert.equal(controls.ctOutMerged.show(), true, 'ctOutMerged visible when LASER + !ctOutStack');

// 3. ui-07: app/export.js hides #print-obj outside LASER mode even if ctOutStack is stale-true.
const domElements = new Map();
function getEl(id) {
    if (!domElements.has(id)) {
        const classes = new Set();
        domElements.set(id, {
            value: '',
            onclick: null,
            classList: {
                add: cls => classes.add(cls),
                remove: cls => classes.delete(cls),
                contains: cls => classes.has(cls),
            },
        });
    }
    return domElements.get(id);
}
let exportMode = 'DRAG';
let exportSettings = { process: { ctOutStack: true } };
const exportStorage = {};
const exportMod = await loadModule('../src/kiri/app/export.js', {
    '../../moto/webui.js': { $: getEl },
    './api.js': {
        api: {
            mode: {
                get: () => exportMode,
                is_laser: () => exportMode === 'LASER',
            },
            widgets: { all: () => [{ meta: { file: 'part.svg' } }] },
            event: { emit() {} },
            conf: { get: () => exportSettings },
            local: {
                get: key => exportStorage[key],
                set: (key, val) => { exportStorage[key] = val; },
            },
            modal: { show() {} },
            show: { alert() {} },
            hide: { alert() {} },
            util: { download() {} },
        },
    },
    './workers.js': {
        client: {
            export(_settings, _onLine, onDone) {
                onDone([[{ emit: 0, point: { x: 0, y: 0, z: 0 } }]], null);
            },
        },
    },
    '../../data/local.js': { local: exportStorage },
    '../../geo/base.js': { util: { comma: n => String(n) } },
    './consts.js': { MODES: { LASER: 0, DRAG: 1, WJET: 2, WEDM: 3 } },
    '../mode/laser/init-work.js': {
        LASER: { exportSVG: () => '', exportDXF: () => '', exportOBJ: () => '', exportGCode: () => '' },
    },
    '../mode/sla/app/init-ui.js': { SLA: { printDownload() {} } },
    '../../ext/md5.js': { hash: s => s },
});

for (const nonLaserMode of ['DRAG', 'WJET', 'WEDM']) {
    exportMode = nonLaserMode;
    exportSettings = { process: { ctOutStack: true } };
    exportMod.exportFile();
    assert.equal(getEl('print-obj').classList.contains('hide'), true,
        `#print-obj must stay hidden in ${nonLaserMode} with stale ctOutStack=true`);
}
exportMode = 'LASER';
exportSettings = { process: { ctOutStack: true } };
exportMod.exportFile();
assert.equal(getEl('print-obj').classList.contains('hide'), false,
    '#print-obj must be shown in LASER mode with ctOutStack=true');
exportSettings = { process: { ctOutStack: false } };
exportMod.exportFile();
assert.equal(getEl('print-obj').classList.contains('hide'), true,
    '#print-obj must be hidden in LASER mode with ctOutStack=false');

// 4. ui-07: laser/init-work.js gates exportSVG ctOutStack on LASER mode, keeps exportDXF 2D,
// and runs laser_slice cleanly in DRAG/WJET/WEDM with stale ctOutStack=true.
function makeSquarePolygon(size = 10) {
    return {
        area: () => size * size,
        clean() {},
        inner: [{ area: () => 4 }],
    };
}
function makeSliceStub(z) {
    return {
        z,
        index: 0,
        layers: {},
        addTops(tops) { this.tops = tops; return this; },
        output() {
            const selfSlice = this;
            return {
                setLayer(name) {
                    const entry = { addPolys(polys) { selfSlice.layers[name] = polys; return entry; } };
                    return entry;
                },
            };
        },
    };
}
const { LASER: laserDriver } = await loadModule('../src/kiri/mode/laser/init-work.js', {
    '../../../geo/base.js': {
        base: { util: { round: (n, d) => Number(n.toFixed(d)) } },
    },
    '../../app/pack.js': { Packer: class {} },
    '../../../geo/bounds.js': {
        newBounds: () => ({ update() {} }),
    },
    '../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../../core/print.js': { newPrint: () => ({}) },
    '../../../geo/polygons.js': {
        polygons: {
            nest: groups => groups,
            setZ() {},
            offset: polys => polys,
        },
    },
    '../../core/render.js': { render: {} },
    '../../../geo/slicer.js': {
        slicer: {
            slice(_points, opt) {
                const zList = opt.zGen({ zMin: 0, zMax: 2, zIndexes: [0, 2] });
                return Promise.resolve({
                    slices: zList.map(z => ({ z, lines: [], groups: [makeSquarePolygon(10)] })),
                });
            },
        },
    },
    '../../core/slice.js': { newSlice: makeSliceStub },
    '../../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../../load/obj.js': { encode: () => '' },
});

function makeCutData() {
    // One closed square at z=5 so stacked LASER SVG emits <path z="5"> while 2D emits <polyline>.
    return [[
        { emit: 0, thick: 1, point: { x: 0, y: 0, z: 5 } },
        { emit: 1, thick: 1, point: { x: 10, y: 0, z: 5 } },
        { emit: 1, thick: 1, point: { x: 10, y: 10, z: 5 } },
        { emit: 1, thick: 1, point: { x: 0, y: 10, z: 5 } },
    ]];
}
for (const nonLaserMode of ['DRAG', 'WJET', 'WEDM']) {
    const modeSettings = {
        mode: nonLaserMode,
        device: { bedWidth: 300, bedDepth: 200 },
        controller: { dark: false },
        process: {
            ctOutStack: true,
            ctOutInches: false,
            ctOutShaper: false,
            ctOutZColor: false,
            ctOriginCenter: true,
            ctOriginBounds: false,
            ctOutPower: 100,
            ctOutSpeed: 1000,
            ctSliceSingle: true,
            ctSliceHeight: 1,
            ctSliceHeightMin: 0,
            ctSliceKerf: 0,
            ctOmitInner: false,
        },
    };
    const svg = laserDriver.exportSVG(modeSettings, makeCutData());
    assert.match(svg, /<polyline\b/, `${nonLaserMode} SVG must emit <polyline> even with stale ctOutStack=true`);
    assert.doesNotMatch(svg, /<path\b/, `${nonLaserMode} SVG must not emit 3D stack <path>`);
    assert.doesNotMatch(svg, /\bz="5"/, `${nonLaserMode} SVG must not attach stack Z attribute`);

    const dxf = laserDriver.exportDXF(modeSettings, makeCutData());
    assert.match(dxf, /VERTEX/, `${nonLaserMode} DXF must emit VERTEX records`);
    assert.doesNotMatch(dxf, /^ 30$/m, `${nonLaserMode} DXF must not emit 3D Z group code 30`);

    const widget = { getBoundingBox: () => ({ min: { z: 0 }, max: { z: 2 } }), getPoints: () => [] };
    await new Promise(resolve => laserDriver.slice(modeSettings, widget, () => {}, resolve));
    assert.equal(widget.slices.length, 1, `${nonLaserMode} laser_slice produces one slice`);
    assert.equal(widget.slices[0].tops.length, 1, `${nonLaserMode} laser_slice preserves polygon`);
}

const laserSvg = laserDriver.exportSVG({
    mode: 'LASER',
    device: { bedWidth: 300, bedDepth: 200 },
    process: {
        ctOutStack: true,
        ctOutInches: false,
        ctOutShaper: false,
        ctOutZColor: false,
        ctOriginCenter: true,
        ctOriginBounds: false,
        ctOutPower: 100,
        ctOutSpeed: 1000,
    },
}, makeCutData());
assert.match(laserSvg, /<path\b/, 'LASER mode SVG with ctOutStack=true emits <path>');
assert.match(laserSvg, /\bz="5"/, 'LASER mode SVG with ctOutStack=true includes z attribute');

// 5. ui-09: wedm/init-ui.js preview.view listener guards is_wedm(), ctOriginBounds,
// and inverts WORLD.rotation.x (-PI/2) across all X, Y, and Z bounds.
const listeners = {};
let lastBounds = null;
let isWedm = false;
let ctOriginBounds = true;
class Box3 {
    constructor(min, max) { this.min = min; this.max = max; }
    expandByObject() {
        // World y in [5, 25] maps to scene z in [-25, -5] under WORLD.rotation.x = -PI/2.
        this.min = { x: -10, y: 0, z: -25 };
        this.max = { x: 10, y: 2, z: -5 };
        return this;
    }
}
class Vector3 { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } }
const wedmCtx = vm.createContext({ console, THREE: { Box3, Vector3 } });
const wedmMod = await loadModule('../src/kiri/mode/wedm/init-ui.js', {
    '../../app/api.js': {
        api: {
            event: { on: (name, fn) => { listeners[name] = fn; } },
            mode: { is_wedm: () => isWedm },
            conf: { get: () => ({ process: { ctOriginBounds } }) },
            platform: { set_bounds: bounds => { lastBounds = bounds; } },
        },
    },
}, wedmCtx);
wedmMod.init();

isWedm = false;
ctOriginBounds = true;
listeners['preview.view']({});
assert.equal(lastBounds, null, 'non-WEDM mode must not be overwritten by WEDM preview.view listener');

isWedm = true;
ctOriginBounds = false;
listeners['preview.view']({});
assert.equal(lastBounds, null, 'ctOriginBounds=false must skip set_bounds()');

isWedm = true;
ctOriginBounds = true;
listeners['preview.view']({});
assert.ok(lastBounds, 'WEDM mode updates bounds when ctOriginBounds=true');
assert.equal(lastBounds.min.x, -10, 'world min.x preserved');
assert.equal(lastBounds.max.x, 10, 'world max.x preserved');
assert.equal(lastBounds.min.y, 5, 'world min.y = -scene.max.z = 5');
assert.equal(lastBounds.max.y, 25, 'world max.y = -scene.min.z = 25');
assert.equal(lastBounds.min.z, 0, 'world min.z = scene.min.y = 0');
assert.equal(lastBounds.max.z, 2, 'world max.z = scene.max.y = 2');

console.log('ui-2d-drag-wedm-controls: PASS');

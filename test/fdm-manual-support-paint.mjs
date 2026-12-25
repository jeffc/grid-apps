// Run with: node --experimental-vm-modules test/fdm-manual-support-paint.mjs
// Verify widget-local 3D supportUpdate matching (fdm-26), empty-click guards and
// shared belt-mode overhang check (fdm-35), and 1x1 empty paint DataTexture (fdm-44).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const createdTextures = [];
class MockDataTexture {
    constructor(data, width, height) {
        this.data = data;
        this.width = width;
        this.height = height;
        this.needsUpdate = false;
        createdTextures.push(this);
    }
    dispose() {}
}
class MockVector2 {
    constructor(x, y) { this.x = x; this.y = y; }
    set(x, y) { this.x = x; this.y = y; }
}
class MockColor { constructor(v) { this.v = v; } }
globalThis.THREE = { DataTexture: MockDataTexture, Vector2: MockVector2, Color: MockColor, RGBAFormat: 1, FloatType: 2 };
globalThis.document = { getElementsByClassName: () => [] };

// 1. Test fdm-44 against src/kiri/app/paint.js.
const paintSrc = await readFile(new URL('../src/kiri/app/paint.js', import.meta.url), 'utf8');
const paintMod = new vm.SourceTextModule(paintSrc);
await paintMod.link(specifier => {
    assert.equal(specifier, '../../ext/three.js');
    return new vm.SyntheticModule(['THREE'], function () {
        this.setExport('THREE', globalThis.THREE);
    });
});
await paintMod.evaluate();

const { addPaintOverlayTexture, updatePaintOverlay } = paintMod.namespace;
const mockMaterial = {
    userData: {},
    onBeforeCompile: null,
    customProgramCacheKey: () => '',
};
addPaintOverlayTexture(mockMaterial, [], new MockColor(0x4488ff));
const mockShader = { uniforms: {}, vertexShader: '#include <common>\n#include <begin_vertex>', fragmentShader: '#include <common>\n#include <color_fragment>' };
mockMaterial.onBeforeCompile(mockShader);
assert.equal(mockShader.uniforms.paintCount.value, 0);
assert.equal(mockShader.uniforms.paintTexture.value.width, 1);
assert.equal(mockShader.uniforms.paintTexture.value.height, 1);
assert.equal(mockShader.uniforms.paintTexSize.value.x, 1);
assert.equal(mockShader.uniforms.paintTexSize.value.y, 1);

mockMaterial.userData.paintShader = mockShader;
updatePaintOverlay(mockMaterial, []);
assert.equal(mockShader.uniforms.paintTexture.value.width, 1);
assert.equal(mockShader.uniforms.paintTexture.value.height, 1);
assert.equal(mockShader.uniforms.paintTexSize.value.x, 1);
assert.equal(mockShader.uniforms.paintTexSize.value.y, 1);

// 2. Test fdm-26 and fdm-35 against src/kiri/mode/fdm/app/init-ui.js.
const events = {};
let settings = {
    mode: 'FDM',
    device: { bedBelt: false },
    process: { sliceSupportAngle: 45, sliceAngle: 45, sliceSupportType: 'manual' },
};
const ui = {
    ssmAdd: { onclick: null },
    ssmDel: { onclick: null },
    ssmClr: { onclick: null },
};
const widget = {
    mesh: { material: [{ clone() { return { ...this, userData: {}, needsUpdate: false }; } }] },
    anno: { paint: [] },
    track: { pos: { x: 30, y: 0, z: 0 } },
    cache: {},
    pushVisualState() {},
    popVisualState() {},
};
const api = {
    const: { VIEWS: { ARRANGE: 0 } },
    language: { current: {} },
    ui,
    feature: { hover: false, on_mouse_down: null, on_mouse_drag: null },
    event: {
        on(name, fn) { (events[name] = events[name] || []).push(fn); },
        emit() {},
    },
    mode: { get_id: () => 'FDM' },
    uc: { setClass() {} },
    space: { is_dark: () => false, update() {}, save() {} },
    conf: { get: () => settings, save() {} },
    show: { alert: () => [] },
    hide: { alert() {} },
    widgets: { each: fn => fn(widget), meshes: () => [widget.mesh] },
};

const initUiSrc = await readFile(new URL('../src/kiri/mode/fdm/app/init-ui.js', import.meta.url), 'utf8');
const initUiMod = new vm.SourceTextModule(initUiSrc);
await initUiMod.link(specifier => {
    const mocks = {
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../../../moto/webui.js': { $: () => null },
        '../../../app/api.js': { api },
        '../../../app/color/schemes.js': { colorSchemeRegistry: { getScheme: () => ({}) } },
        '../../../app/conf/defaults.js': { conf: { defaults: { fdm: { p: {} } } } },
        '../../../app/paint.js': { addPaintOverlayTexture() {}, updatePaintOverlay() {} },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await initUiMod.evaluate();
initUiMod.namespace.init();
(events['mode.set'] || []).forEach(fn => fn('FDM'));

// Enter add support mode via button handler or event (inspect button.add / supportStart).
assert.ok(events['mouse.hover.up']?.length, 'expected mouse.hover.up listener');
// Wire button clicks to locate ssmAdd/ssmDel (init-ui binds via api.event.on('button.click')).
const btnListeners = events['button.click'] || [];
const fireBtn = el => btnListeners.forEach(fn => fn(el));
const fireUp = payload => events['mouse.hover.up'].forEach(fn => fn(payload));

// Start add mode.
fireBtn(ui.ssmAdd);
// fdm-35: empty-canvas click leaves down undefined; drag and hover.up must not throw or paint.
api.feature.on_mouse_down(null);
assert.deepEqual(api.feature.on_mouse_drag({ int: [{ point: { x: 30, y: 10, z: 0 }, face: { normal: { x: 0, y: 0, z: -1 } } }] }), []);
fireUp({ object: { point: { x: 30, y: 10, z: 0 }, object: { widget } } });
assert.equal(widget.anno.paint.length, 0);

// fdm-26: moved widget at x=30 deduplicates repeated paints and deletes only matching Z height.
api.feature.on_mouse_down({ point: { x: 30, y: 10, z: 0 }, object: { widget }, face: { normal: { x: 0, y: 0, z: -1 } } });
fireUp({ object: { point: { x: 30, y: 10, z: 0 }, object: { widget } } });
fireUp({ object: { point: { x: 30, y: 10, z: 0 }, object: { widget } } });
assert.equal(widget.anno.paint.length, 1, 'duplicate paint on moved widget must be ignored');
// Add a second dot stacked at same XY but Z=20.
fireUp({ object: { point: { x: 30, y: 20, z: 0 }, object: { widget } } });
assert.equal(widget.anno.paint.length, 2);

// Switch to delete mode and delete upper dot (Z=20); lower dot (Z=10) must survive.
fireBtn(ui.ssmDel);
api.feature.on_mouse_down({ point: { x: 30, y: 20, z: 0 }, object: { widget }, face: { normal: { x: 0, y: 0, z: -1 } } });
fireUp({ object: { point: { x: 30, y: 20, z: 0 }, object: { widget } } });
assert.equal(widget.anno.paint.length, 1, 'only matching Z dot should be deleted');
assert.equal(widget.anno.paint[0].point.z, 10);

// fdm-35: belt mode single-click places dot when unrotated normal.z >= 0 but rotatedZ < -threshold.
settings.device.bedBelt = true;
settings.process.sliceAngle = 60;
fireBtn(ui.ssmAdd);
api.feature.on_mouse_down({ point: { x: 30, y: 30, z: 0 }, object: { widget }, face: { normal: { x: 0, y: -1, z: 0 } } });
fireUp({ object: { point: { x: 30, y: 30, z: 0 }, object: { widget } } });
assert.equal(widget.anno.paint.length, 2, 'belt-mode single click must use rotated overhang check');

console.log('fdm-manual-support-paint: all checks passed');

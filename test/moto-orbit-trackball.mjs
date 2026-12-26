// Run with: node --experimental-vm-modules test/moto-orbit-trackball.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class Vec3 {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
    copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; return this; }
    clone() { return new Vec3(this.x, this.y, this.z); }
    add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
    sub(v) { this.x -= v.x; this.y -= v.y; this.z -= v.z; return this; }
    multiplyScalar(s) { this.x *= s; this.y *= s; this.z *= s; return this; }
    length() { return Math.hypot(this.x, this.y, this.z); }
    lengthSq() { return this.x * this.x + this.y * this.y + this.z * this.z; }
    distanceTo(v) { return Math.hypot(this.x - v.x, this.y - v.y, this.z - v.z); }
    distanceToSquared(v) { const dx = this.x - v.x, dy = this.y - v.y, dz = this.z - v.z; return dx * dx + dy * dy + dz * dz; }
    normalize() { const l = this.length() || 1; this.x /= l; this.y /= l; this.z /= l; return this; }
    applyQuaternion() { return this; }
    projectOnPlane() { return this; }
}
class Vec2 {
    constructor(x = 0, y = 0) { this.x = x; this.y = y; }
    set(x, y) { this.x = x; this.y = y; return this; }
    copy(v) { this.x = v.x; this.y = v.y; return this; }
    subVectors(a, b) { this.x = a.x - b.x; this.y = a.y - b.y; return this; }
}
class Quat {
    setFromUnitVectors() { return this; }
    clone() { return this; }
    invert() { return this; }
    copy() { return this; }
    dot() { return 1; }
}
class EventDispatcher {
    dispatchEvent() {}
}
class Obj3D {
    constructor() {
        this.position = new Vec3();
        this.scale = new Vec3(1, 1, 1);
        this.rotation = { x: 0, y: 0, z: 0 };
        this.up = new Vec3(0, 1, 0);
        this.quaternion = new Quat();
        this.children = [];
        this.visible = true;
        this.matrixAutoUpdate = true;
        this.parent = null;
    }
    add(child) { this.children.push(child); child.parent = this; }
    remove(child) { this.children = this.children.filter(c => c !== child); }
    lookAt() {}
    updateMatrix() {}
    updateProjectionMatrix() {}
    traverse(fn) { fn(this); for (const c of this.children) c.traverse?.(fn); }
}
class Scene extends Obj3D {}
class Group extends Obj3D {}
class Mesh extends Obj3D {
    constructor(geo, mat) { super(); this.geometry = geo; this.material = mat; }
}
class OrthographicCamera extends Obj3D {
    constructor(left, right, top, bottom, near, far) {
        super();
        this.isOrthographicCamera = true;
        this.isPerspectiveCamera = false;
        this.left = left;
        this.right = right;
        this.top = top;
        this.bottom = bottom;
        this.near = near;
        this.far = far;
        this.zoom = 1;
        this.projectionUpdated = 0;
    }
    updateProjectionMatrix() { this.projectionUpdated++; }
}
class PerspectiveCamera extends Obj3D {
    constructor(fov, aspect, near, far) {
        super();
        this.isPerspectiveCamera = true;
        this.isOrthographicCamera = false;
        this.fov = fov;
        this.aspect = aspect;
        this.near = near;
        this.far = far;
        this.zoom = 1;
        this.projectionUpdated = 0;
    }
    updateProjectionMatrix() { this.projectionUpdated++; }
}
class WebGLRenderer {
    constructor() {
        this.domElement = { style: {} };
        this.localClippingEnabled = false;
    }
    setOpaqueSort() {}
    setSize() {}
    render() {}
    getContext() {
        return { VERSION: 1, VENDOR: 2, RENDERER: 3, getParameter: () => 'mock' };
    }
}
class MockTrackballControls {
    constructor() {
        this.target = new Vec3();
        this.addEventListener = () => {};
        this.update = () => {};
        this.handleResize = () => {};
        this.dispose = () => {};
    }
}
const mockThree = {
    Vector3: Vec3,
    Vector2: Vec2,
    Quaternion: Quat,
    EventDispatcher,
    MOUSE: { LEFT: 0, MIDDLE: 1, RIGHT: 2 },
    WebGLRenderer,
    Scene,
    Group,
    Mesh,
    OrthographicCamera,
    PerspectiveCamera,
    AmbientLight: Obj3D,
    DirectionalLight: Obj3D,
    BoxGeometry: class {},
    PlaneGeometry: class {},
    BufferGeometry: class { constructor() { this.attrs = {}; } setAttribute(k, v) { this.attrs[k] = v; } },
    BufferAttribute: class { constructor(arr, size) { this.array = arr; this.itemSize = size; } },
    LineSegments: class extends Obj3D { constructor(geo, mat) { super(); this.geometry = geo; this.material = mat; } },
    LineBasicMaterial: class { constructor(o) { Object.assign(this, o); } },
    MeshPhongMaterial: class { constructor(o) { Object.assign(this, o); } },
    MeshBasicMaterial: class { constructor(o) { Object.assign(this, o); } },
    Raycaster: class { constructor() { this.params = { Line: { threshold: 1 } }; } },
    FrontSide: 0,
    DoubleSide: 2,
    dispose() {},
};

function makeLinker(context, mocks) {
    return async spec => {
        const vals = mocks[spec];
        assert.ok(vals, `unexpected import: ${spec}`);
        return new vm.SyntheticModule(Object.keys(vals), function () {
            for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
        }, { context });
    };
}

function makeDom(width = 800, height = 600) {
    const listeners = {};
    const dom = {
        clientWidth: width,
        clientHeight: height,
        offsetWidth: width,
        offsetHeight: height,
        style: {},
        children: [],
        addEventListener(type, fn) { listeners[type] = fn; },
        removeEventListener() {},
        appendChild(el) { this.children.push(el); },
        getBoundingClientRect() { return { left: 0, top: 0, width, height }; },
    };
    return { dom, listeners };
}

function assertClose(actual, expected, eps, msg) {
    assert.ok(Math.abs(actual - expected) < eps, `${msg}: expected ${expected}, got ${actual}`);
}

// --- Load Orbit ---
const orbitSrc = await readFile(new URL('../src/moto/orbit.js', import.meta.url), 'utf8');
const orbitCtx = vm.createContext({
    console,
    Math,
    Object,
    Array,
    Number,
    isFinite,
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {} },
});
const orbitMod = new vm.SourceTextModule(orbitSrc, { context: orbitCtx });
await orbitMod.link(makeLinker(orbitCtx, { '../ext/three.js': { THREE: mockThree } }));
await orbitMod.evaluate();
const { Orbit } = orbitMod.namespace;

const { dom, listeners } = makeDom();
const orthoCam = new OrthographicCamera(-133, 133, 100, -100, -10000, 100000);
orthoCam.position.set(0, 100, 100);

// ui-38: wheel without slider callback handles deltaY (pixel, line, page), wheelDelta, and detail fallback
const orbitNoSlider = new Orbit(orthoCam, dom);
orbitNoSlider.setZoom(true, 1);
const zoomBefore = orthoCam.zoom;
listeners.wheel({ deltaY: -120, detail: 0, deltaMode: 0, preventDefault() {}, stopPropagation() {} });
assert.ok(orthoCam.zoom > zoomBefore, `wheel deltaY=-120 with reverseZoom=true should zoom in (${orthoCam.zoom} > ${zoomBefore})`);
const zoomAfterDeltaY = orthoCam.zoom;

orthoCam.zoom = zoomBefore;
orbitNoSlider.setPosition({ scale: 1, absoluteScale: true });
listeners.wheel({ wheelDelta: 120, detail: 0, preventDefault() {}, stopPropagation() {} });
assertClose(orthoCam.zoom, zoomAfterDeltaY, 1e-9, 'deltaY=-120 matches wheelDelta=+120');

// LINE mode (deltaMode=1) multiplies deltaY by 10, so deltaY=-12 matches deltaY=-120 in pixel mode
orthoCam.zoom = zoomBefore;
orbitNoSlider.setPosition({ scale: 1, absoluteScale: true });
listeners.wheel({ deltaY: -12, deltaMode: 1, detail: 0, preventDefault() {}, stopPropagation() {} });
assertClose(orthoCam.zoom, zoomAfterDeltaY, 1e-9, 'deltaMode=1 LINE matches pixel delta');

// PAGE mode (deltaMode=2) multiplies deltaY by 120, so deltaY=-1 matches deltaY=-120 in pixel mode
orthoCam.zoom = zoomBefore;
orbitNoSlider.setPosition({ scale: 1, absoluteScale: true });
listeners.wheel({ deltaY: -1, deltaMode: 2, detail: 0, preventDefault() {}, stopPropagation() {} });
assertClose(orthoCam.zoom, zoomAfterDeltaY, 1e-9, 'deltaMode=2 PAGE matches pixel delta');

// Old Firefox DOMMouseScroll detail fallback (detail=-3 -> +120) when deltaY and wheelDelta are absent
orthoCam.zoom = zoomBefore;
orbitNoSlider.setPosition({ scale: 1, absoluteScale: true });
listeners.wheel({ detail: -3, preventDefault() {}, stopPropagation() {} });
assertClose(orthoCam.zoom, zoomAfterDeltaY, 1e-9, 'detail=-3 fallback matches wheelDelta=+120');

// ui-36: ortho getPosition(true) and getPosition({ scaled: true }) emit finite scale + absoluteScale
const savedBool = orbitNoSlider.getPosition(true);
const savedObj = orbitNoSlider.getPosition({ scaled: true });
assert.ok(Number.isFinite(savedBool.scale) && savedBool.scale > 0);
assert.equal(savedBool.scale, savedObj.scale);
assert.equal(savedBool.absoluteScale, true);

// ui-36/37: repeated setPosition(getPosition(true)) in ortho Orbit does not compound zoom
const zOrbit = orthoCam.zoom;
orbitNoSlider.setPosition(savedBool);
assertClose(orthoCam.zoom, zOrbit, 1e-6, 'Orbit ortho load 1');
orbitNoSlider.setPosition(savedBool);
assertClose(orthoCam.zoom, zOrbit, 1e-6, 'Orbit ortho load 2');

// ui-36: perspective Orbit omits scale/absoluteScale and preserves exact camera position across save/load
const { dom: pDom, listeners: pListeners } = makeDom();
const perspCam = new PerspectiveCamera(35, 800 / 600, 0.1, 100000);
perspCam.position.set(0, 100, 100);
const orbitPersp = new Orbit(perspCam, pDom);
orbitPersp.setZoom(true, 1);
const initialDist = perspCam.position.length();
pListeners.wheel({ deltaY: -120, deltaMode: 0, detail: 0, preventDefault() {}, stopPropagation() {} });
pListeners.wheel({ deltaY: -120, deltaMode: 0, detail: 0, preventDefault() {}, stopPropagation() {} });
const zoomedDist = perspCam.position.length();
assert.ok(zoomedDist < initialDist, `perspective wheel should zoom closer (${zoomedDist} < ${initialDist})`);
const zoomedPos = perspCam.position.clone();
const perspSavedObj = orbitPersp.getPosition({ scaled: true });
const perspSavedBool = orbitPersp.getPosition(true);
assert.equal(perspSavedObj.scale, undefined, 'perspective getPosition({ scaled: true }) must omit scale');
assert.equal(perspSavedObj.absoluteScale, undefined, 'perspective getPosition({ scaled: true }) must omit absoluteScale');
assert.equal(perspSavedBool.scale, undefined, 'perspective getPosition(true) must omit scale');
orbitPersp.setPosition(perspSavedObj);
assertClose(perspCam.position.x, zoomedPos.x, 1e-6, 'persp reload 1 x');
assertClose(perspCam.position.y, zoomedPos.y, 1e-6, 'persp reload 1 y');
assertClose(perspCam.position.z, zoomedPos.z, 1e-6, 'persp reload 1 z');
orbitPersp.setPosition({ ...perspSavedObj, scale: 0.5, absoluteScale: true });
assertClose(perspCam.position.length(), zoomedDist, 1e-6, 'persp ignores absoluteScale snapshots');
orbitPersp.setPosition({ scale: 0.5 });
assertClose(perspCam.position.length(), zoomedDist * 0.5, 1e-6, 'persp still honors relative scale');

// ui-39: pinch gestures with reverseZoom=true, reverseZoom=false, and narrow horizontal slider
let sliderCalls = 0;
const camPinch = new OrthographicCamera(-133, 133, 100, -100, -10000, 100000);
camPinch.position.set(0, 100, 100);
const orbitPinch = new Orbit(camPinch, dom, null, () => { sliderCalls++; });
orbitPinch.setZoom(true, 1); // reverseZoom = true (Kiri:Moto default)
listeners.touchstart({
    touches: [{ pageX: 50, pageY: 300 }, { pageX: 350, pageY: 300 }],
    preventDefault() {}, stopPropagation() {}
});
listeners.touchmove({
    touches: [{ pageX: 20, pageY: 300 }, { pageX: 380, pageY: 300 }], // spread fingers wider (300 -> 360)
    preventDefault() {}, stopPropagation() {}
});
assert.equal(sliderCalls, 0, 'wide horizontal pinch (dx=-300) must not trigger slider');
const zAfterSpread = camPinch.zoom;
assert.ok(zAfterSpread > 1, `reverseZoom spread fingers must zoom in (${zAfterSpread} > 1)`);

listeners.touchstart({
    touches: [{ pageX: 100, pageY: 200 }, { pageX: 100, pageY: 400 }],
    preventDefault() {}, stopPropagation() {}
});
listeners.touchmove({
    touches: [{ pageX: 100, pageY: 250 }, { pageX: 100, pageY: 350 }], // pinch closer (200 -> 100)
    preventDefault() {}, stopPropagation() {}
});
assert.ok(camPinch.zoom < zAfterSpread, `reverseZoom vertical pinch-in must dollyOut on first move (${camPinch.zoom} < ${zAfterSpread})`);

// reverseZoom=false: spreading fingers zooms out, pinching in zooms in
const camPinchNoRev = new OrthographicCamera(-133, 133, 100, -100, -10000, 100000);
camPinchNoRev.position.set(0, 100, 100);
const orbitPinchNoRev = new Orbit(camPinchNoRev, dom, null, () => { sliderCalls++; });
orbitPinchNoRev.setZoom(false, 1);
listeners.touchstart({
    touches: [{ pageX: 50, pageY: 300 }, { pageX: 350, pageY: 300 }],
    preventDefault() {}, stopPropagation() {}
});
listeners.touchmove({
    touches: [{ pageX: 20, pageY: 300 }, { pageX: 380, pageY: 300 }],
    preventDefault() {}, stopPropagation() {}
});
assert.ok(camPinchNoRev.zoom < 1, `reverseZoom=false spread fingers should dollyOut (${camPinchNoRev.zoom} < 1)`);
const zNoRevAfterSpread = camPinchNoRev.zoom;
listeners.touchstart({
    touches: [{ pageX: 100, pageY: 200 }, { pageX: 100, pageY: 400 }],
    preventDefault() {}, stopPropagation() {}
});
listeners.touchmove({
    touches: [{ pageX: 100, pageY: 250 }, { pageX: 100, pageY: 350 }],
    preventDefault() {}, stopPropagation() {}
});
assert.ok(camPinchNoRev.zoom > zNoRevAfterSpread, `reverseZoom=false pinch-in should dollyIn (${camPinchNoRev.zoom} > ${zNoRevAfterSpread})`);

// Narrow horizontal pinch (|dx| < 200, |dy/dx| < 1) still routes to slider callback
sliderCalls = 0;
const zBeforeNarrow = camPinchNoRev.zoom;
listeners.touchstart({
    touches: [{ pageX: 100, pageY: 300 }, { pageX: 200, pageY: 310 }],
    preventDefault() {}, stopPropagation() {}
});
listeners.touchmove({
    touches: [{ pageX: 100, pageY: 280 }, { pageX: 200, pageY: 290 }],
    preventDefault() {}, stopPropagation() {}
});
assert.equal(sliderCalls, 1, 'narrow horizontal two-finger drag should invoke slider');
assertClose(camPinchNoRev.zoom, zBeforeNarrow, 1e-9, 'narrow slider drag should not alter zoom');

// --- Load Trackball ---
const tbSrc = await readFile(new URL('../src/moto/trackball.js', import.meta.url), 'utf8');
const tbCtx = vm.createContext({ console, Math, Object, Number, isFinite, document: {} });
const tbMod = new vm.SourceTextModule(tbSrc, { context: tbCtx });
await tbMod.link(makeLinker(tbCtx, { '../ext/three.js': { THREE: mockThree, TrackballControls: MockTrackballControls } }));
await tbMod.evaluate();
const { Trackball } = tbMod.namespace;

const tbCam = new OrthographicCamera(-133, 133, 100, -100, -10000, 100000);
tbCam.position.set(10, 20, 30);
tbCam.zoom = 3;
const tb = new Trackball(tbCam, dom);
const tbSaved = tb.getPosition(true);
assertClose(tbSaved.scale, 1 / 3, 1e-9, 'Trackball ortho scale');
assert.equal(tbSaved.absoluteScale, true);
tb.setPosition(tbSaved);
assertClose(tbCam.zoom, 3, 1e-9, 'Trackball ortho load 1');
tb.setPosition(tbSaved);
assertClose(tbCam.zoom, 3, 1e-9, 'Trackball ortho load 2');
tb.setPosition({ scale: 0.5 });
assertClose(tbCam.zoom, 6, 1e-9, 'relative scale 0.5 doubles zoom 3 -> 6');

// Cross-controller posX/posY/posZ <-> camX/camY/camZ preserve exact coordinates
tb.setPosition({ posX: 50, posY: 60, posZ: 70 });
assert.equal(tbCam.position.x, 50);
assert.equal(tbCam.position.y, 60);
assert.equal(tbCam.position.z, 70);
orbitNoSlider.setPosition({ camX: 12, camY: 34, camZ: 56 });
assertClose(orthoCam.position.x, 12, 1e-6, 'Orbit camX');
assertClose(orthoCam.position.y, 34, 1e-6, 'Orbit camY');
assertClose(orthoCam.position.z, 56, 1e-6, 'Orbit camZ');

// --- Load real src/moto/space.js with real Orbit and Trackball ---
const spaceSrc = await readFile(new URL('../src/moto/space.js', import.meta.url), 'utf8');
const winObj = {
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
};
const spaceCtx = vm.createContext({
    console,
    Math,
    Object,
    Array,
    Number,
    Date,
    Float32Array,
    isFinite,
    navigator: { platform: 'Linux', maxTouchPoints: 0, userAgent: 'node' },
    performance: { now: () => 0 },
    setTimeout: () => 0,
    clearTimeout() {},
    requestAnimationFrame() {},
    self: {
        window: winObj,
        document: {
            addEventListener() {},
            removeEventListener() {},
            hidden: false,
        },
        TWEEN: { update() {} },
    },
    window: winObj,
    document: { addEventListener() {}, removeEventListener() {} },
});
let lastSpaceOrbit = null;
const spaceMod = new vm.SourceTextModule(spaceSrc, { context: spaceCtx });
await spaceMod.link(makeLinker(spaceCtx, {
    '../ext/three.js': { THREE: mockThree },
    './orbit.js': {
        Orbit: class extends Orbit {
            constructor(...args) {
                super(...args);
                lastSpaceOrbit = this;
            }
        }
    },
    './trackball.js': { Trackball },
    './text3d.js': { Text3D: class {} },
    './occlude.js': { occluder: { attach() {} } },
    '../ext/tween.js': {},
}));
await spaceMod.evaluate();
const { space } = spaceMod.namespace;

const { dom: spaceDom, listeners: spaceListeners } = makeDom(800, 600);
space.init(spaceDom, null, false); // Start in perspective mode with Orbit
space.platform.setSize(200, 200, 2.5, 100); // Initialize platform volume so onViewControlMove runs cleanly
space.view.setZoom(true, 1); // Match Kiri:Moto default zoom direction

// Zoom perspective camera in via real Orbit wheel handler (scaleSave shrinks, distance shrinks)
const spacePerspCam = space.internals().camera;
const spaceInitialDist = spacePerspCam.position.length();
spaceListeners.wheel({ deltaY: -120, deltaMode: 0, detail: 0, preventDefault() {}, stopPropagation() {} });
spaceListeners.wheel({ deltaY: -120, deltaMode: 0, detail: 0, preventDefault() {}, stopPropagation() {} });
spaceListeners.wheel({ deltaY: -120, deltaMode: 0, detail: 0, preventDefault() {}, stopPropagation() {} });
const spaceZoomedDist = spacePerspCam.position.length();
assert.ok(spaceZoomedDist < spaceInitialDist, 'space perspective wheel zooms closer');

// space.view.save() in perspective omits scale so reloading does not compound distance
const spacePerspSaved = space.view.save();
assert.equal(spacePerspSaved.scale, undefined, 'space.view.save() in perspective omits scale');
assert.equal(spacePerspSaved.absoluteScale, undefined, 'space.view.save() in perspective omits absoluteScale');
space.view.load(spacePerspSaved);
assertClose(space.internals().camera.position.length(), spaceZoomedDist, 1e-6, 'space persp reload keeps distance');

// Switching zoomed perspective -> orthographic sizes frustum from distance without double-zooming
const expectedOrthoTop = spaceZoomedDist * Math.tan(35 * Math.PI / 180 / 2);
space.setProjection('orthographic');
const spaceOrthoCam = space.internals().camera;
assert.equal(spaceOrthoCam.isOrthographicCamera, true);
assertClose(spaceOrthoCam.top, expectedOrthoTop, 1e-6, 'ortho frustum top matches zoomed perspective distance');
assertClose(spaceOrthoCam.zoom, 1, 1e-9, 'setProjection orthographic must not apply perspective scaleSave');

// Legacy ortho snapshot without absoluteScale must not compound zoom across repeated space.view.load() calls
const legacyOrthoSnap = { posX: 0, posY: 200, posZ: 200, panX: 0, panY: 0, panZ: 0, scale: 0.5 };
space.view.load(legacyOrthoSnap);
assertClose(space.internals().camera.zoom, 2, 1e-6, 'legacy ortho load 1 zoom=2');
space.view.load(legacyOrthoSnap);
assertClose(space.internals().camera.zoom, 2, 1e-6, 'legacy ortho load 2 zoom=2 (no compounding)');

// Also confirm space.setProjection('orthographic') drops scale even if controller emits a perspective scale
space.setProjection('perspective');
const ctrlBefore = lastSpaceOrbit;
const origGetPos = ctrlBefore.getPosition.bind(ctrlBefore);
ctrlBefore.getPosition = () => ({ ...origGetPos(), scale: 0.5, absoluteScale: true });
const distBeforeSwitch = space.internals().camera.position.length();
space.setProjection('orthographic');
assertClose(space.internals().camera.top, distBeforeSwitch * Math.tan(35 * Math.PI / 180 / 2), 1e-6, 'ortho frustum matches distance');
assertClose(space.internals().camera.zoom, 1, 1e-9, 'setProjection drops perspective scale even when emitted by controller');

console.log('moto-orbit-trackball: PASS');

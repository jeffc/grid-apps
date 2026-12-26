// Run with: node --experimental-vm-modules test/moto-space-camera-grid.mjs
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
    applyMatrix4(m) {
        this.x += m.tx;
        this.y += m.ty;
        this.z += m.tz;
        return this;
    }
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
class Matrix4 {
    constructor() { this.tx = 0; this.ty = 0; this.tz = 0; }
    makeRotationX() { return this; }
    makeTranslation(x, y, z) { this.tx = x; this.ty = y; this.tz = z; return this; }
    premultiply(m) { this.tx += m.tx; this.ty += m.ty; this.tz += m.tz; return this; }
}
class Color {
    constructor(value) { this.value = value; }
    getHex() { return typeof this.value === 'number' ? this.value : 0x333333; }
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
        this.renderOrder = 0;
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
class BufferAttribute {
    constructor(array, itemSize) { this.array = array; this.itemSize = itemSize; }
    setXY(index, x, y) {
        this.array[index * 2] = x;
        this.array[index * 2 + 1] = y;
    }
}
class BufferGeometry {
    constructor() { this.attributes = {}; }
    setAttribute(name, attr) { this.attributes[name] = attr; }
}
class PlaneGeometry extends BufferGeometry {
    constructor() {
        super();
        this.attributes.uv = new BufferAttribute(new Float32Array(8), 2);
    }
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
        this.projectionUpdates = 0;
    }
    updateProjectionMatrix() { this.projectionUpdates++; }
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
        this.projectionUpdates = 0;
    }
    updateProjectionMatrix() { this.projectionUpdates++; }
}
class WebGLRenderer {
    constructor() {
        this.domElement = {
            style: {},
            getBoundingClientRect: () => ({ left: 0, top: 0, width: containerSize.w, height: containerSize.h }),
        };
        this.localClippingEnabled = false;
    }
    setOpaqueSort() {}
    setSize() {}
    render() {}
    getContext() { return { VERSION: 1, VENDOR: 2, RENDERER: 3, getParameter: () => 'mock' }; }
}
class Material {
    constructor(opts = {}) { Object.assign(this, opts); }
    clone() { return new Material(this); }
}

const containerSize = { w: 500, h: 500 };

const mockThree = {
    Vector3: Vec3,
    Vector2: Vec2,
    Quaternion: Quat,
    Matrix4,
    Color,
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
    PlaneGeometry,
    CircleGeometry: class { constructor() { this.isCircle = true; } },
    RingGeometry: class { constructor() { this.isRing = true; } },
    BufferGeometry,
    BufferAttribute,
    Float32BufferAttribute: BufferAttribute,
    LineSegments: class extends Obj3D { constructor(geo, mat) { super(); this.geometry = geo; this.material = mat; } },
    LineBasicMaterial: Material,
    MeshPhongMaterial: Material,
    MeshBasicMaterial: Material,
    CanvasTexture: class { constructor(canvas) { this.canvas = canvas; } },
    LinearFilter: 1,
    Raycaster: class {
        constructor() { this.params = { Line: { threshold: 1 } }; }
        setFromCamera() {}
        intersectObjects() { return []; }
    },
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

function makeDocument(drawnChars) {
    return {
        hidden: false,
        activeElement: { blur() {} },
        addEventListener() {},
        removeEventListener() {},
        createElement(tag) {
            if (tag === 'canvas') {
                return {
                    width: 0,
                    height: 0,
                    getContext() {
                        return {
                            clearRect() {},
                            fillText(char) { drawnChars.push(char); },
                        };
                    },
                };
            }
            return { style: {} };
        },
    };
}

function assertClose(actual, expected, eps, msg) {
    assert.ok(Math.abs(actual - expected) < eps, `${msg}: expected ${expected}, got ${actual}`);
}

// --- Test 1: Load real src/moto/text3d.js and verify default atlas includes 'Z' and '.' ---
const text3dDrawn = [];
const text3dSrc = await readFile(new URL('../src/moto/text3d.js', import.meta.url), 'utf8');
const text3dCtx = vm.createContext({
    console,
    self: { debug: false },
    document: makeDocument(text3dDrawn),
});
const text3dMod = new vm.SourceTextModule(text3dSrc, { context: text3dCtx });
await text3dMod.link(makeLinker(text3dCtx, { '../ext/three.js': { THREE: mockThree } }));
await text3dMod.evaluate();
const { Text3D } = text3dMod.namespace;

const defaultText = new Text3D();
assert.ok(defaultText.atlas.uvMap['Z'], 'default Text3D atlas must contain Z');
assert.ok(defaultText.atlas.uvMap['.'], 'default Text3D atlas must contain .');
assert.ok(text3dDrawn.includes('Z'), 'default Text3D atlas canvas must draw Z');
assert.ok(text3dDrawn.includes('.'), 'default Text3D atlas canvas must draw .');

const labelGroup = defaultText.createLabel('Z.5', 10);
assert.equal(labelGroup.children.length, 1, 'label group contains merged mesh');
const labelPos = labelGroup.children[0].geometry.attributes.position.array;
const labelUv = labelGroup.children[0].geometry.attributes.uv.array;
// 3 glyphs * 6 vertices * 3 position components = 54 floats
assert.equal(labelPos.length, 54, 'Z.5 must emit vertices for all 3 glyphs');
assert.equal(labelUv.length, 36, 'Z.5 must emit UVs for all 3 glyphs');
assertClose(labelUv[0], defaultText.atlas.uvMap['Z'].uStart, 1e-6, 'first glyph UV matches Z');
assertClose(labelUv[12], defaultText.atlas.uvMap['.'].uStart, 1e-6, 'second glyph UV matches .');

// --- Test 2: Load real src/moto/space.js linked with real Text3D ---
const spaceDrawn = [];
const spaceWinListeners = {};
const spaceDoc = makeDocument(spaceDrawn);
const spaceWin = {
    devicePixelRatio: 1,
    innerWidth: 500,
    innerHeight: 500,
    addEventListener(type, fn) { spaceWinListeners[type] = fn; },
    removeEventListener() {},
};
let capturedZoomCallback = null;
class MockOrbit {
    constructor(cam, dom, onMove, onZoom) {
        this.object = cam;
        this.target = new Vec3();
        this.enabled = true;
        this.onMove = onMove;
        this.onZoom = onZoom;
        capturedZoomCallback = onZoom;
    }
    setMouse() {}
    setZoom() {}
    setTarget(t) { this.target.copy(t); }
    getTarget() { return this.target; }
    getPosition() {
        return {
            left: 0, up: Math.PI / 4,
            panX: 0, panY: 0, panZ: 0,
            posX: this.object.position.x, posY: this.object.position.y, posZ: this.object.position.z,
        };
    }
    setPosition() {}
    onMouseUp() {}
    update() {}
    dispose() {}
}

const spaceSrc = await readFile(new URL('../src/moto/space.js', import.meta.url), 'utf8');
const spaceCtx = vm.createContext({
    console,
    navigator: { platform: 'Linux', maxTouchPoints: 0, userAgent: 'node' },
    performance: { now: () => 0 },
    setTimeout: () => 0,
    clearTimeout() {},
    requestAnimationFrame() {},
    self: {
        debug: false,
        window: spaceWin,
        document: spaceDoc,
        TWEEN: { update() {} },
    },
    window: spaceWin,
    document: spaceDoc,
});
// Match Kiri's runtime array/number helpers used by updateGrid() and updateRulers()
vm.runInContext(`
    Array.prototype.append = function(v) { this.push(v); return this; };
    Number.prototype.round = function(n) { const f = Math.pow(10, n); return Math.round(this * f) / f; };
`, spaceCtx);

// Reuse the real Text3D class compiled inside spaceCtx so its document/THREE match space.js
const spaceText3dMod = new vm.SourceTextModule(text3dSrc, { context: spaceCtx });
await spaceText3dMod.link(makeLinker(spaceCtx, { '../ext/three.js': { THREE: mockThree } }));
await spaceText3dMod.evaluate();

const spaceMod = new vm.SourceTextModule(spaceSrc, { context: spaceCtx });
await spaceMod.link(makeLinker(spaceCtx, {
    '../ext/three.js': { THREE: mockThree },
    './orbit.js': { Orbit: MockOrbit },
    './trackball.js': { Trackball: MockOrbit },
    './text3d.js': { Text3D: spaceText3dMod.namespace.Text3D },
    './occlude.js': { occluder: { attach() {} } },
    '../ext/tween.js': {},
}));
await spaceMod.evaluate();
const { space } = spaceMod.namespace;

const container = {
    style: {},
    get clientWidth() { return containerSize.w; },
    get clientHeight() { return containerSize.h; },
    get offsetWidth() { return containerSize.w; },
    get offsetHeight() { return containerSize.h; },
    appendChild() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: containerSize.w, height: containerSize.h }),
};

space.init(container, null, true); // Start in orthographic mode
space.platform.setSize(200, 200, 2.5, 100);
space.platform.setGrid(50, 25);

// ui-42 via space.js: atlas created by space.js includes 'Z' and '.', and ruler emits them
assert.ok(spaceDrawn.includes('Z'), 'space.js Text3D atlas must draw Z');
assert.ok(spaceDrawn.includes('.'), 'space.js Text3D atlas must draw .');
const origAdd = Scene.prototype.add;
const origRemove = Scene.prototype.remove;
const addedGroups = [];
const removedGroups = [];
Scene.prototype.add = function (child) {
    addedGroups.push(child);
    return origAdd.call(this, child);
};
Scene.prototype.remove = function (child) {
    removedGroups.push(child);
    return origRemove.call(this, child);
};

// With factor=0.25 and major=50, numeric ticks include 12.5 and 37.5 plus ylabel 'Z'
space.platform.setRulers(true, true, 0.25, 'X', 'Z');
const rulerGroup = addedGroups.find(g => g.children?.length === 1 && g.children[0].geometry?.attributes?.uv);
assert.ok(rulerGroup, 'updateRulers must add a label mesh group to Scene');
// With factor=0.25 and major=50, numeric ticks include 12.5 and 37.5 plus ylabel 'Z'
// Both 'Z' and '.' must contribute vertices (count total vertices > count without them).
const rulerUv = rulerGroup.children[0].geometry.attributes.uv.array;
assert.ok(rulerUv.length > 0, 'ruler label mesh must contain UVs');
// Each character in '0123456789.-XYZ' occupies 1/15th of the atlas width
const zUStart = '0123456789.-XYZ'.indexOf('Z') / '0123456789.-XYZ'.length;
const dotUStart = '0123456789.-XYZ'.indexOf('.') / '0123456789.-XYZ'.length;
let sawZ = false;
let sawDot = false;
for (let i = 0; i < rulerUv.length; i += 2) {
    if (Math.abs(rulerUv[i] - zUStart) < 1e-6) sawZ = true;
    if (Math.abs(rulerUv[i] - dotUStart) < 1e-6) sawDot = true;
}
assert.ok(sawZ, 'space.js ruler label mesh must render Z glyph UVs');
assert.ok(sawDot, 'space.js ruler label mesh must render . glyph UVs');

// ui-40: onResize preserves orthographic halfHeight, handles top === bottom fallback, and updates perspective aspect
const orthoCam = space.internals().camera;
orthoCam.top = 256.3;
orthoCam.bottom = -256.3;
orthoCam.left = -300;
orthoCam.right = 300;
containerSize.w = 1200;
containerSize.h = 600;
spaceWinListeners.resize();
assertClose(orthoCam.top, 256.3, 1e-6, 'ortho resize preserves top');
assertClose(orthoCam.bottom, -256.3, 1e-6, 'ortho resize preserves bottom');
assertClose(orthoCam.left, -512.6, 1e-6, 'ortho resize scales left by aspect');
assertClose(orthoCam.right, 512.6, 1e-6, 'ortho resize scales right by aspect');

// Degenerate top === bottom falls back to halfHeight = 100
orthoCam.top = 0;
orthoCam.bottom = 0;
spaceWinListeners.resize();
assertClose(orthoCam.top, 100, 1e-6, 'ortho resize fallback top=100');
assertClose(orthoCam.bottom, -100, 1e-6, 'ortho resize fallback bottom=-100');
assertClose(orthoCam.left, -200, 1e-6, 'ortho resize fallback left=-200');
assertClose(orthoCam.right, 200, 1e-6, 'ortho resize fallback right=200');

// Perspective camera branch updates camera.aspect and projection matrix
space.setProjection('perspective');
const perspCam = space.internals().camera;
const updatesBefore = perspCam.projectionUpdates;
containerSize.w = 900;
containerSize.h = 600;
spaceWinListeners.resize();
assertClose(perspCam.aspect, 1.5, 1e-6, 'perspective resize updates aspect');
assert.ok(perspCam.projectionUpdates > updatesBefore, 'perspective resize calls updateProjectionMatrix');

// ui-41: onMouseUp rejects diagonal drag (dx === -dy in NDC) and fires on true click
let selectCalls = 0;
space.mouse.upSelect(() => {
    selectCalls++;
    return [{}];
});
// In eventToNDC, y is inverted, so moving (+50, +50) yields dx === -dy (sum is 0)
spaceWinListeners.mousedown({ target: {}, clientX: 100, clientY: 100, button: 0, preventDefault() {} });
spaceWinListeners.mouseup({ target: {}, clientX: 150, clientY: 150, button: 0, preventDefault() {} });
assert.equal(selectCalls, 0, 'diagonal drag (dx === -dy) must not fire click selection');

spaceWinListeners.mousedown({ target: {}, clientX: 100, clientY: 100, button: 0, preventDefault() {} });
spaceWinListeners.mouseup({ target: {}, clientX: 100, clientY: 100, button: 0, preventDefault() {} });
assert.equal(selectCalls, 2, 'true click (dx === 0 && dy === 0) invokes upSelect query and handler');

// ui-43: setOrigin(false) removes origin group, clears grid.origin, and calls updateDraws()
addedGroups.length = 0;
removedGroups.length = 0;
space.platform.setOrigin(10, 20, 0, true);
const originGroup = addedGroups.find(g => g.children?.some(c => c.geometry?.isRing));
assert.ok(originGroup, 'setOrigin(..., true) must add origin group to Scene');

addedGroups.length = 0;
removedGroups.length = 0;
originGroup.scale.set(99, 99, 99);
space.platform.setOrigin(10, 20, 0, false);
assert.ok(removedGroups.includes(originGroup), 'setOrigin(..., false) must remove origin group from Scene');
assert.ok(addedGroups.some(g => g.children?.length === 2), 'setOrigin(..., false) must redraw grid via updateDraws()');
assert.ok(addedGroups.some(g => g.children?.length === 1 && g.children[0].geometry?.attributes?.uv), 'setOrigin(..., false) must redraw rulers via updateDraws()');

// Zoom callback must NOT rescale the detached origin group (grid.origin must be cleared)
assert.ok(capturedZoomCallback, 'captured Orbit zoom callback');
capturedZoomCallback(1);
assert.equal(originGroup.scale.x, 99, 'grid.origin must be cleared so zoom does not scale detached origin group');

// setGridZOff triggers updateDraws() so grid line Z coordinate updates immediately
addedGroups.length = 0;
space.platform.setGridZOff(15);
const gridGroupAfterZOff = addedGroups.find(g => g.children?.length === 2);
assert.ok(gridGroupAfterZOff, 'setGridZOff must redraw grid via updateDraws()');
const linesGroup = gridGroupAfterZOff.children[0];
const firstLinePos = linesGroup.children[0].geometry.attributes.position.array;
// zp = -(height / 2) - platformZOff + gridZOff = -(2.5 / 2) - 0 + 15 = 13.75
assertClose(firstLinePos[2], 13.75, 1e-6, 'grid line Z coordinate updated by setGridZOff(15)');

Scene.prototype.add = origAdd;
Scene.prototype.remove = origRemove;

console.log('moto-space-camera-grid: PASS');

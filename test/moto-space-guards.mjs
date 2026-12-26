// Run with: node --experimental-vm-modules test/moto-space-guards.mjs
// Executes real src/moto/space.js inside vm.SourceTextModule with minimal
// faithful stubs for THREE, Orbit, Trackball, Text3D, occluder, and DOM APIs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const spaceSourcePath = new URL('../src/moto/space.js', import.meta.url);
const spaceSourceText = await readFile(spaceSourcePath, 'utf8');

/**
 * Load a fresh instance of src/moto/space.js in an isolated VM context so each
 * scenario starts with clean module-level state (cameraType, volume, handlers).
 */
async function loadSpaceModule() {
    const windowListeners = new Map();
    const documentListeners = new Map();
    const sceneChildren = [];
    const raycastCalls = [];
    const orbitInstances = [];
    let raycastResults = [];
    let nextTimerId = 1;

    // Minimal 3D vector supporting the operations called by space.js.
    class Vector3 {
        constructor(x = 0, y = 0, z = 0) {
            this.x = x;
            this.y = y;
            this.z = z;
        }
        set(x, y, z) {
            this.x = x;
            this.y = y;
            this.z = z;
            return this;
        }
        copy(other) {
            this.x = other.x;
            this.y = other.y;
            this.z = other.z;
            return this;
        }
        clone() {
            return new Vector3(this.x, this.y, this.z);
        }
        sub(other) {
            this.x -= other.x;
            this.y -= other.y;
            this.z -= other.z;
            return this;
        }
        distanceTo(other) {
            const dx = this.x - other.x;
            const dy = this.y - other.y;
            const dz = this.z - other.z;
            return Math.sqrt(dx * dx + dy * dy + dz * dz);
        }
    }

    class Vector2 {
        constructor(x = 0, y = 0) {
            this.x = x;
            this.y = y;
        }
    }

    class Quaternion {
        copy() {
            return this;
        }
    }

    class Object3D {
        constructor() {
            this.children = [];
            this.parent = null;
            this.visible = true;
            this.position = new Vector3();
            this.rotation = new Vector3();
            this.scale = new Vector3(1, 1, 1);
            this.quaternion = new Quaternion();
            this.matrixAutoUpdate = true;
            this.renderOrder = 0;
        }
        add(child) {
            this.children.push(child);
            child.parent = this;
            return this;
        }
        remove(child) {
            const index = this.children.indexOf(child);
            if (index >= 0) {
                this.children.splice(index, 1);
                child.parent = null;
            }
            return this;
        }
        updateMatrix() {
            return this;
        }
        traverse(callback) {
            callback(this);
            for (const child of this.children) {
                child.traverse(callback);
            }
        }
    }

    class Scene extends Object3D {
        add(child) {
            super.add(child);
            sceneChildren.push(child);
            return this;
        }
        remove(child) {
            super.remove(child);
            const index = sceneChildren.indexOf(child);
            if (index >= 0) {
                sceneChildren.splice(index, 1);
            }
            return this;
        }
    }

    class Group extends Object3D {}

    class Mesh extends Object3D {
        constructor(geometry, material) {
            super();
            this.geometry = geometry;
            this.material = material;
        }
    }

    class LineSegments extends Object3D {
        constructor(geometry, material) {
            super();
            this.geometry = geometry;
            this.material = material;
            this.isLineSegments = true;
        }
    }

    class BufferGeometry {
        constructor() {
            this.attributes = {};
        }
        setAttribute(name, attribute) {
            this.attributes[name] = attribute;
        }
        dispose() {}
    }

    class BufferAttribute {
        constructor(array, itemSize) {
            this.array = array;
            this.itemSize = itemSize;
        }
    }

    class Camera extends Object3D {
        constructor() {
            super();
            this.up = new Vector3(0, 1, 0);
        }
        lookAt() {}
        updateProjectionMatrix() {}
    }

    class PerspectiveCamera extends Camera {
        constructor(fov, aspect, near, far) {
            super();
            this.isPerspectiveCamera = true;
            this.fov = fov;
            this.aspect = aspect;
            this.near = near;
            this.far = far;
        }
    }

    class OrthographicCamera extends Camera {
        constructor(left, right, top, bottom, near, far) {
            super();
            this.isOrthographicCamera = true;
            this.left = left;
            this.right = right;
            this.top = top;
            this.bottom = bottom;
            this.near = near;
            this.far = far;
        }
    }

    class Color {
        constructor(value = 0) {
            this.value = value;
        }
        set(value) {
            this.value = value;
        }
        getHex() {
            return this.value;
        }
    }

    class Material {
        constructor(params = {}) {
            Object.assign(this, params);
            this.color = new Color(params.color ?? 0xffffff);
        }
        dispose() {}
    }

    const canvasElement = {
        offsetWidth: 800,
        offsetHeight: 600,
        closest() {
            return null;
        },
        getBoundingClientRect() {
            return { left: 0, top: 0, width: 800, height: 600 };
        },
    };

    class WebGLRenderer {
        constructor() {
            this.domElement = canvasElement;
            this.localClippingEnabled = false;
            this.info = {};
        }
        setOpaqueSort() {}
        setSize() {}
        render() {}
        getContext() {
            return {
                VERSION: 'VERSION',
                VENDOR: 'VENDOR',
                RENDERER: 'RENDERER',
                getParameter(key) {
                    return `mock-${key}`;
                },
            };
        }
    }

    class Raycaster {
        constructor() {
            this.params = { Line: { threshold: 1 } };
        }
        setFromCamera() {}
        intersectObjects(objects, recurse) {
            // Copy array so callers mutating it afterward cannot alter records.
            raycastCalls.push({ objects: objects.slice(), recurse });
            return raycastResults;
        }
    }

    const mockThree = {
        WebGLRenderer,
        Scene,
        Group,
        Mesh,
        LineSegments,
        MeshPhongMaterial: Material,
        MeshBasicMaterial: Material,
        LineBasicMaterial: Material,
        BoxGeometry: BufferGeometry,
        PlaneGeometry: BufferGeometry,
        CylinderGeometry: BufferGeometry,
        SphereGeometry: BufferGeometry,
        CircleGeometry: BufferGeometry,
        RingGeometry: BufferGeometry,
        BufferGeometry,
        BufferAttribute,
        DirectionalLight: class DirectionalLight extends Object3D {
            constructor(color, intensity) {
                super();
                this.color = new Color(color);
                this.intensity = intensity;
            }
        },
        AmbientLight: class AmbientLight extends Object3D {
            constructor(color) {
                super();
                this.color = new Color(color);
            }
        },
        PerspectiveCamera,
        OrthographicCamera,
        Raycaster,
        Vector3,
        Vector2,
        Color,
        FrontSide: 0,
        DoubleSide: 2,
        dispose() {},
    };

    // Match src/moto/orbit.js constructor signature: (object, dom, notify, slider).
    class MockOrbit {
        constructor(object, domElement, notify, slider) {
            this.object = object;
            this.domElement = domElement;
            this.notify = notify;
            this.slider = slider;
            this.enabled = true;
            this.noKeys = false;
            this.minDistance = 0;
            this.maxDistance = Infinity;
            this.reverseZoom = false;
            this.zoomSpeed = 1;
            this.target = new Vector3();
            this.mouseDefault = {};
            this.mouseOnshape = {};
            this.mouseVoid = {};
            this.position = { left: 0, up: 0, panX: 0, panY: 0, panZ: 0 };
            orbitInstances.push(this);
        }
        setMouse(bindings) {
            this.mouseButtons = bindings;
        }
        getPosition() {
            return { ...this.position };
        }
        setPosition(nextPosition) {
            this.position = { ...this.position, ...nextPosition };
        }
        getTarget() {
            return this.target;
        }
        setTarget(nextTarget) {
            this.target.copy(nextTarget);
        }
        update() {}
        onMouseUp() {}
        dispose() {}
    }

    class MockTrackball extends MockOrbit {
        constructor(object, domElement, notify, slider) {
            super(object, domElement, notify, slider);
            this.isTrackballAdapter = true;
        }
    }

    class MockText3D {
        createLabelSet() {
            return null;
        }
    }

    const mockOccluder = {
        attach() {},
        update() {},
    };

    const mockWindow = {
        devicePixelRatio: 1,
        innerWidth: 800,
        innerHeight: 600,
        addEventListener(eventName, handler) {
            windowListeners.set(eventName, handler);
        },
    };

    const mockDocument = {
        hidden: false,
        body: {},
        activeElement: { blur() {} },
        addEventListener(eventName, handler) {
            documentListeners.set(eventName, handler);
        },
    };

    const context = vm.createContext({
        self: {
            window: mockWindow,
            document: mockDocument,
        },
        document: mockDocument,
        window: mockWindow,
        navigator: {
            platform: 'Linux',
            maxTouchPoints: 0,
            userAgent: 'node-test',
        },
        performance: {
            now() {
                return 0;
            },
        },
        requestAnimationFrame() {
            return 0;
        },
        // Stub timers so tweenit() and freeze reset do not keep the event loop open.
        setTimeout() {
            return nextTimerId++;
        },
        clearTimeout() {},
        Date,
        Math,
        Float32Array,
        console,
    });

    // src/moto/space.js relies on Array.prototype.append and .contains from src/add/array.js.
    vm.runInContext(
        `
        Array.prototype.append = function(item) {
            this.push(item);
            return this;
        };
        Array.prototype.contains = function(item) {
            return this.indexOf(item) >= 0;
        };
        `,
        context
    );

    const syntheticModules = new Map([
        ['../ext/three.js', { THREE: mockThree }],
        ['./orbit.js', { Orbit: MockOrbit }],
        ['./trackball.js', { Trackball: MockTrackball }],
        ['./text3d.js', { Text3D: MockText3D }],
        ['./occlude.js', { occluder: mockOccluder }],
        ['../ext/tween.js', {}],
    ]);

    const spaceModule = new vm.SourceTextModule(spaceSourceText, {
        context,
        identifier: spaceSourcePath.href,
    });

    await spaceModule.link(async (specifier) => {
        const exportsObj = syntheticModules.get(specifier);
        assert.ok(exportsObj, `Unexpected import specifier: ${specifier}`);
        const exportNames = Object.keys(exportsObj);
        return new vm.SyntheticModule(
            exportNames,
            function () {
                for (const name of exportNames) {
                    this.setExport(name, exportsObj[name]);
                }
            },
            { context, identifier: specifier }
        );
    });

    await spaceModule.evaluate();
    const { space } = spaceModule.namespace;

    const containerElement = {
        clientWidth: 800,
        clientHeight: 600,
        style: {},
        children: [],
        appendChild(child) {
            this.children.push(child);
        },
        getBoundingClientRect() {
            return { left: 0, top: 0, width: 800, height: 600 };
        },
    };

    const makeVmArray = vm.runInContext('(...items) => items', context);

    return {
        space,
        containerElement,
        canvasElement,
        windowListeners,
        sceneChildren,
        raycastCalls,
        orbitInstances,
        Vector3,
        makeVmArray,
        setRaycastResults(results) {
            raycastResults = results;
        },
    };
}

// 1. run-25-space-isortho-space-isperspective:
// isOrtho() and isPerspective() must read cameraType instead of undeclared `type`.
{
    const env = await loadSpaceModule();
    env.space.init(env.containerElement, null, false);
    assert.equal(env.space.isPerspective(), true, 'init(..., false) should be perspective');
    assert.equal(env.space.isOrtho(), false, 'init(..., false) should not be ortho');

    env.space.setProjection('orthographic');
    assert.equal(env.space.isOrtho(), true, 'setProjection(orthographic) should report isOrtho() true');
    assert.equal(env.space.isPerspective(), false, 'setProjection(orthographic) should report isPerspective() false');

    env.space.setProjection('perspective');
    assert.equal(env.space.isPerspective(), true, 'setProjection(perspective) should report isPerspective() true');
    assert.equal(env.space.isOrtho(), false, 'setProjection(perspective) should report isOrtho() false');

    const orthoEnv = await loadSpaceModule();
    orthoEnv.space.init(orthoEnv.containerElement, null, true);
    assert.equal(orthoEnv.space.isOrtho(), true, 'init(..., true) should start in ortho mode');
    assert.equal(orthoEnv.space.isPerspective(), false, 'init(..., true) should not start in perspective mode');
}

// 2. run-26-space-js-onmousedown-throws:
// onMouseDown() must handle null/undefined selection in default 'platform' tracking mode.
{
    const env = await loadSpaceModule();
    env.space.init(env.containerElement, null, false);
    const { platform } = env.space.internals();
    const onMouseDown = env.windowListeners.get('mousedown');
    assert.equal(typeof onMouseDown, 'function', 'space.init should register window mousedown listener');

    const downEvents = [];
    env.space.mouse.down((event, hits) => {
        downEvents.push({ event, hits });
    });

    const hitList = [{ object: platform, point: new env.Vector3(10, 0, 20) }];
    env.setRaycastResults(hitList);

    const makeCanvasEvent = () => ({
        target: env.canvasElement,
        clientX: 400,
        clientY: 300,
        preventDefault() {},
    });

    // Case A: no downSelect callback registered (selection stays null).
    onMouseDown(makeCanvasEvent());
    assert.equal(env.raycastCalls.length, 1, 'should raycast platform when downSelect is unset');
    assert.equal(env.raycastCalls[0].objects.length, 1, 'null selection should fall back to [platform]');
    assert.equal(env.raycastCalls[0].objects[0], platform, 'null selection fallback element should be platform');
    assert.equal(env.raycastCalls[0].recurse, false);
    assert.equal(downEvents.length, 1, 'mouseDown callback should receive platform hit');
    assert.equal(downEvents[0].hits, hitList);

    // Case B: downSelect explicitly returns null.
    env.raycastCalls.length = 0;
    downEvents.length = 0;
    env.space.mouse.downSelect(() => null);
    onMouseDown(makeCanvasEvent());
    assert.equal(env.raycastCalls.length, 1, 'should raycast platform when downSelect returns null');
    assert.equal(env.raycastCalls[0].objects.length, 1);
    assert.equal(env.raycastCalls[0].objects[0], platform);
    assert.equal(downEvents.length, 1);

    // Case C: downSelect returns a selectable mesh array; platform stays appended.
    env.raycastCalls.length = 0;
    downEvents.length = 0;
    const selectableMesh = { visible: true };
    const meshHits = [{ object: selectableMesh, point: new env.Vector3(1, 2, 3) }];
    env.setRaycastResults(meshHits);
    const selectCalls = [];
    env.space.mouse.downSelect((hit, event, allHits) => {
        selectCalls.push({ hit, event, allHits });
        // Return a VM-realm array so Array.prototype.append/contains match production.
        return hit === undefined ? env.makeVmArray(selectableMesh) : undefined;
    });
    onMouseDown(makeCanvasEvent());
    assert.equal(env.raycastCalls.length, 1);
    assert.equal(env.raycastCalls[0].objects.length, 2);
    assert.equal(env.raycastCalls[0].objects[0], selectableMesh);
    assert.equal(env.raycastCalls[0].objects[1], platform);
    assert.equal(downEvents.length, 1);
    assert.equal(selectCalls.length, 2, 'downSelect should be invoked to query selection and then report hit');
}

// 3. run-27-setplatformsize-0-nulls-volume:
// onViewControlMove() must guard volume after setPlatformSize(..., 0) removes and nulls it.
{
    const env = await loadSpaceModule();
    env.space.init(env.containerElement, null, false);
    const { platform } = env.space.internals();
    const orbit = env.orbitInstances[0];
    assert.equal(typeof orbit?.notify, 'function', 'Orbit should receive onViewControlMove notify callback');

    // Positive maxz creates the build-volume LineSegments mesh.
    env.space.platform.setSize(200, 180, 2.5, 100);
    const volumeMesh = env.sceneChildren.find((child) => child.isLineSegments);
    assert.ok(volumeMesh, 'positive maxz should add volume LineSegments to the scene');

    orbit.notify({ y: 50 }, false);
    assert.equal(platform.visible, true);
    assert.equal(volumeMesh.visible, true, 'volume should be visible when platform is visible');

    orbit.notify({ y: -10 }, false);
    assert.equal(platform.visible, false);
    assert.equal(volumeMesh.visible, false, 'volume should hide when camera moves below platform');

    // maxz = 0 removes volume and leaves it null.
    env.space.platform.setSize(200, 180, 2.5, 0);
    const remainingVolume = env.sceneChildren.find((child) => child.isLineSegments);
    assert.equal(remainingVolume, undefined, 'maxz=0 should remove volume from the scene');

    assert.doesNotThrow(() => {
        orbit.notify({ y: 50 }, false);
    }, 'onViewControlMove above platform must not throw when volume is null');
    assert.equal(platform.visible, true);

    assert.doesNotThrow(() => {
        orbit.notify({ y: -10 }, false);
    }, 'onViewControlMove below platform must not throw when volume is null');
    assert.equal(platform.visible, false);

    assert.doesNotThrow(() => {
        env.space.platform.showVolume(true);
    }, 'showVolume must not throw when volume is null');
}

console.log('moto-space-guards: PASS');

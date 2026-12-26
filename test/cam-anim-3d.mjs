// Run with: node --experimental-vm-modules test/cam-anim-3d.mjs
// Verify CAM 3D animation worker and client: tapermill/taperball placement (cam-55),
// dwell guards and lineTracker null/angle handling (cam-56), rotary NaN and reverse
// endpoint transitions plus zero-length moves (cam-57), and endpoint subtraction (cam-58).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as THREE from 'three';
import '../src/add/array.js';
import { Tool } from '../src/kiri/mode/cam/core/tool.js';

globalThis.THREE = THREE;

let recordedRotations = [];
let subZs = [];
let lastAddedToolShape = null;

/**
 * Create a lightweight CSG shape mock tracking Z bounds, child primitives,
 * rotary calls, and tool subtractions without requiring Manifold WASM.
 */
function makeShape(minZ, maxZ, parts = [], isStock = false) {
    return {
        minZ,
        maxZ,
        parts,
        translate(dx, dy, dz) {
            return makeShape(
                this.minZ + dz,
                this.maxZ + dz,
                this.parts.map(part => ({ ...part, z: part.z + dz })),
                isStock
            );
        },
        rotate(angles) {
            recordedRotations.push(angles);
            return makeShape(this.minZ, this.maxZ, this.parts, isStock);
        },
        add(other) {
            return makeShape(
                Math.min(this.minZ, other.minZ),
                Math.max(this.maxZ, other.maxZ),
                [...this.parts, ...other.parts],
                isStock
            );
        },
        subtract(toolShape) {
            subZs.push(toolShape.minZ);
            return this;
        },
        getMesh() {
            if (!isStock) {
                lastAddedToolShape = this;
            }
            // Emit all 8 bounding-box corners so callers reading vertex arrays observe full minZ..maxZ span.
            const lo = this.minZ;
            const hi = this.maxZ;
            const vertProperties = new Float32Array([
                -1, -1, lo,  1, -1, lo,  1,  1, lo, -1,  1, lo,
                -1, -1, hi,  1, -1, hi,  1,  1, hi, -1,  1, hi,
            ]);
            const triVerts = new Uint32Array([
                0, 1, 2,  0, 2, 3,
                4, 6, 5,  4, 7, 6,
                0, 4, 5,  0, 5, 1,
                1, 5, 6,  1, 6, 2,
                2, 6, 7,  2, 7, 3,
                3, 7, 4,  3, 4, 0,
            ]);
            return {
                numVert: 8,
                numTri: 12,
                vertProperties,
                triVerts,
            };
        },
        delete() {},
    };
}

function getMeshZSpan(pos) {
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 2; i < pos.length; i += 3) {
        if (pos[i] < minZ) minZ = pos[i];
        if (pos[i] > maxZ) maxZ = pos[i];
    }
    return { minZ, maxZ };
}

const mockInstance = {
    Manifold: {
        cube([x, y, z]) {
            return makeShape(-z / 2, z / 2, [], true);
        },
        cylinder(h, rLow, rHigh) {
            return makeShape(-h / 2, h / 2, [{ kind: 'cylinder', h, rLow, rHigh, z: 0 }]);
        },
        sphere(r) {
            return makeShape(-r, r, [{ kind: 'sphere', r, z: 0 }]);
        },
    },
};

const workerSource = await readFile(new URL('../src/kiri/mode/cam/work/anim-3d.js', import.meta.url), 'utf8');
const workerMod = new vm.SourceTextModule(workerSource);
await workerMod.link(specifier => {
    if (specifier === '../../../../geo/csg.js') {
        return new vm.SyntheticModule(['CSG'], function () {
            this.setExport('CSG', {
                Instance: () => mockInstance,
                toBox3: shape => ({
                    minZ: shape.minZ,
                    maxZ: shape.maxZ,
                    intersectsBox() { return true; },
                }),
            });
        });
    }
    if (specifier === './anim-thread.js') {
        return new vm.SyntheticModule(['buildToolManifold'], function () {
            this.setExport('buildToolManifold', () => null);
        });
    }
    if (specifier === '../core/tool.js') {
        return new vm.SyntheticModule(['Tool'], function () {
            this.setExport('Tool', Tool);
        });
    }
    throw new Error(`unexpected worker import ${specifier}`);
});
await workerMod.evaluate();

const dispatch = {};
const mockWorker = { dispatch, minions: {}, current: { print: { output: [] }, settings: null } };
workerMod.namespace.init(mockWorker);

async function runFull({ tools, path, indexed = true, stock = { x: 20, y: 20, z: 20 }, steps = 100 }) {
    recordedRotations = [];
    subZs = [];
    lastAddedToolShape = null;
    const sent = [];
    const timerDelays = [];
    const settings = {
        tools,
        stock,
        controller: { manifold: true, animesh: 100 },
        process: { camStockIndexed: indexed },
    };
    mockWorker.current.settings = settings;
    mockWorker.current.print.output = [path];

    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, delay, ...args) => {
        timerDelays.push(delay);
        return origSetTimeout(fn, 0, ...args);
    };
    try {
        await new Promise(resolve => {
            dispatch.animate_setup2({ settings }, {
                data: msg => sent.push(msg),
                done: resolve,
            });
        });

        await new Promise(resolve => {
            dispatch.animate2({ speed: 1e9, steps }, {
                data: msg => sent.push(msg),
                done: resolve,
            });
        });
    } finally {
        globalThis.setTimeout = origSetTimeout;
    }
    return { sent, timerDelays };
}

// --- cam-55: tool Z framing for indexed (stockZ = 0) and non-indexed (stockZ = stock.z) ---
for (const type of ['tapermill', 'taperball', 'endmill', 'ballmill']) {
    const toolDef = {
        id: 1,
        type,
        metric: true,
        flute_diam: 6,
        shaft_diam: 6,
        taper_tip: 2,
        flute_len: 10,
        shaft_len: 30,
    };

    const indexedRun = await runFull({
        tools: [toolDef],
        path: [{ tool: 1, point: { x: 0, y: 0, z: 0 }, speed: 1000 }],
        indexed: true,
    });
    const addedIndexed = indexedRun.sent.find(msg => msg.mesh_add && msg.mesh_add.id < 0);
    assert.ok(addedIndexed, `${type} indexed mesh_add emitted`);
    const indexedSpan = getMeshZSpan(addedIndexed.mesh_add.pos);
    assert.ok(Math.abs(indexedSpan.minZ) < 1e-6, `${type} indexed minZ should be 0, got ${indexedSpan.minZ}`);
    assert.ok(Math.abs(indexedSpan.maxZ - 40) < 1e-6, `${type} indexed maxZ should be 40, got ${indexedSpan.maxZ}`);

    if (type === 'taperball') {
        const realTool = new Tool({ tools: [toolDef], controller: { units: 'mm' } }, 1);
        const { a, b, r } = realTool.getBallTaperParams();
        const cone = lastAddedToolShape.parts.find(part => part.kind === 'cylinder' && Math.abs(part.rLow - b) < 1e-6);
        const ball = lastAddedToolShape.parts.find(part => part.kind === 'sphere');
        assert.ok(cone && ball, 'taperball must contain tangent cone and sphere');
        assert.ok(Math.abs(ball.z - r) < 1e-6, `taperball sphere center should sit at r (${r}), got ${ball.z}`);
        assert.ok(
            Math.abs((cone.z - cone.h / 2) - r * (1 - Math.sin(a))) < 1e-6,
            'taperball cone bottom must meet sphere tangent height'
        );
    }

    const nonIndexedRun = await runFull({
        tools: [toolDef],
        path: [{ tool: 1, point: { x: 0, y: 0, z: 0 }, speed: 1000 }],
        indexed: false,
        stock: { x: 20, y: 20, z: 20 },
    });
    const addedNonIndexed = nonIndexedRun.sent.find(msg => msg.mesh_add && msg.mesh_add.id < 0);
    assert.ok(addedNonIndexed, `${type} non-indexed mesh_add emitted`);
    const nonIndexedSpan = getMeshZSpan(addedNonIndexed.mesh_add.pos);
    assert.ok(Math.abs(nonIndexedSpan.minZ + 10) < 1e-6, `${type} non-indexed minZ should be -10, got ${nonIndexedSpan.minZ}`);
    assert.ok(Math.abs(nonIndexedSpan.maxZ - 30) < 1e-6, `${type} non-indexed maxZ should be 30, got ${nonIndexedSpan.maxZ}`);
}

// --- cam-56 (worker): dwell records with missing point skip line emission, valid moves still emit ---
const dwellRun = await runFull({
    tools: [{ id: 1, type: 'endmill', metric: true, flute_diam: 2, shaft_diam: 2, taper_tip: 2, flute_len: 10, shaft_len: 20 }],
    path: [
        { tool: 1, point: { x: 0, y: 0, z: 10 }, speed: 1000 },
        { tool: 1, point: undefined, speed: 1000 },
        { tool: 1, point: { x: 5, y: 0, z: 10 }, speed: 1000 },
        { tool: 1, point: { x: 10, y: 0, z: 10 }, speed: 1000 },
    ],
    indexed: true,
});
const emittedLines = dwellRun.sent.filter(msg => msg.line).map(msg => msg.line);
for (const line of emittedLines) {
    assert.ok(line[0] && line[1], 'line emission must never include undefined endpoint');
}
assert.equal(emittedLines.length, 1, 'valid segment after dwell must still emit one move line');
assert.deepEqual(emittedLines[0][0], { x: 5, y: 0, z: 10 });
assert.deepEqual(emittedLines[0][1], { x: 10, y: 0, z: 10 });

// --- cam-56 (client app/anim-3d.js): lineTracker null endpoint guards and missing point.a ---
const worldObjects = [];
let sendHandler = null;
const fakeStyle = () => ({ display: '' });
const fakeClassList = () => ({ add() {}, remove() {} });
const fakeElement = () => ({ value: '', onclick: null, style: fakeStyle(), classList: fakeClassList() });
const mockApi = {
    client: {
        send(name, data, ondone) {
            if (name === 'animate_setup2') {
                sendHandler = ondone;
                // Finish setup synchronously after sending no payload
                ondone(undefined);
            } else if (name === 'animate2') {
                ondone(undefined);
            } else if (name === 'animate_cleanup2') {
                ondone(undefined);
            }
        },
    },
    show: { busy() {} },
    conf: { get: () => ({ controller: { dark: false, manifold: true }, origin: { x: 0, y: 0, z: 0 } }) },
    ui: {
        anim: {
            replay: fakeElement(),
            play: fakeElement(),
            step: fakeElement(),
            pause: fakeElement(),
            speed: fakeElement(),
            trans: fakeElement(),
            model: fakeElement(),
            shade: fakeElement(),
            path: fakeElement(),
            progress: fakeElement(),
            labspd: fakeElement(),
            valx: fakeElement(),
            valy: fakeElement(),
            valz: fakeElement(),
            vala: fakeElement(),
            laba: fakeElement(),
        },
    },
    widgets: {
        all: () => [],
        setColor() {},
        setOpacity() {},
        setAxisIndex() {},
    },
    const: { SETUP: {} },
    local: {
        get: () => undefined,
        getBoolean: (_key, def = false) => def,
        set() {},
        toggle: (key, bool, def = false) => bool ?? !def,
    },
    event: { emit() {} },
    uc: { setVisible() {} },
};
const mockSpace = {
    world: {
        add(obj) { worldObjects.push(obj); },
        remove(obj) {
            const idx = worldObjects.indexOf(obj);
            if (idx >= 0) worldObjects.splice(idx, 1);
        },
    },
    refresh() {},
    update() {},
};

const appSource = await readFile(new URL('../src/kiri/mode/cam/app/anim-3d.js', import.meta.url), 'utf8');
const appMod = new vm.SourceTextModule(appSource);
await appMod.link(specifier => {
    if (specifier === '../../../app/api.js') {
        return new vm.SyntheticModule(['api'], function () {
            this.setExport('api', mockApi);
        });
    }
    if (specifier === '../../../../moto/space.js') {
        return new vm.SyntheticModule(['space'], function () {
            this.setExport('space', mockSpace);
        });
    }
    throw new Error(`unexpected app import ${specifier}`);
});
await appMod.evaluate();

// Intercept client.animate2 calls while keeping handleUpdate callback reference.
let clientHandleUpdate = null;
const origSend = mockApi.client.send;
mockApi.client.send = (name, data, ondone) => {
    if (name === 'animate_setup2') {
        clientHandleUpdate = ondone;
    }
    return origSend(name, data, ondone);
};

// Suppress the auto-scheduled step(0) call inside animate2.
const origAppTimeout = globalThis.setTimeout;
globalThis.setTimeout = () => 0;
try {
    appMod.namespace.animate2(mockApi, 0);
} finally {
    globalThis.setTimeout = origAppTimeout;
}
assert.equal(typeof clientHandleUpdate, 'function', 'app animate2 registers handleUpdate callback');
const lineSegments = worldObjects.find(obj => obj instanceof THREE.LineSegments);
assert.ok(lineSegments, 'initPathMesh adds THREE.LineSegments to space.world');

// Null/undefined endpoints must be ignored without throwing or setting drawRange.
clientHandleUpdate({ line: [{ x: 1, y: 2, z: 3 }, undefined] });
clientHandleUpdate({ line: [undefined, { x: 4, y: 5, z: 6 }] });
assert.equal(lineSegments.geometry.drawRange.count, Infinity, 'undefined line endpoints must not trigger setDrawRange');

// Points missing `a` must default to 0 degrees instead of producing NaN vertex coordinates.
clientHandleUpdate({ line: [{ x: 1, y: 2, z: 3 }, { x: 4, y: 5, z: 6 }] });
assert.equal(lineSegments.geometry.drawRange.count, 2, 'valid line without a advances drawRange by 2');
// Subsequent undefined endpoints must leave the existing drawRange untouched.
clientHandleUpdate({ line: [{ x: 7, y: 8, z: 9 }, undefined] });
assert.equal(lineSegments.geometry.drawRange.count, 2, 'undefined endpoint after valid line must not advance drawRange');
const posArr = lineSegments.geometry.attributes.position.array;
for (let i = 0; i < 6; i++) {
    assert.ok(Number.isFinite(posArr[i]), `line vertex[${i}] must be finite, got ${posArr[i]}`);
}
assert.deepEqual(
    Array.from(posArr.slice(0, 6)),
    [1, 2, 3, 4, 5, 6],
    'line without a must preserve unrotated coordinates'
);

// Defined `a` angles must rotate points around +X axis.
clientHandleUpdate({ line: [{ x: 0, y: 1, z: 0, a: 90 }, { x: 0, y: 0, z: 2, a: -90 }] });
assert.equal(lineSegments.geometry.drawRange.count, 4);
assert.ok(Math.abs(posArr[6] - 0) < 1e-6 && Math.abs(posArr[7] - 0) < 1e-6 && Math.abs(posArr[8] - 1) < 1e-6);
assert.ok(Math.abs(posArr[9] - 0) < 1e-6 && Math.abs(posArr[10] - 2) < 1e-6 && Math.abs(posArr[11] - 0) < 1e-6);

// --- cam-57: forward and reverse rotary transitions, plus zero-length move ---
const forwardRotaryRun = await runFull({
    tools: [{ id: 1, type: 'endmill', metric: true, flute_diam: 2, shaft_diam: 2, taper_tip: 2, flute_len: 10, shaft_len: 20 }],
    path: [
        { tool: 1, point: { x: 0, y: 0, z: 10 }, speed: 1000 },
        { tool: 1, point: { x: 0, y: 0, z: 10, a: -90 }, speed: 1000 },
    ],
    indexed: true,
});
assert.ok(recordedRotations.length > 0, 'forward rotary transition must call rotate()');
for (const rot of recordedRotations) {
    assert.ok(!Number.isNaN(rot[0]), 'forward rotation angle must never be NaN');
}
for (const msg of forwardRotaryRun.sent) {
    if ('stock_index' in msg) {
        assert.ok(!Number.isNaN(msg.stock_index), 'forward stock_index must never be NaN');
    }
}
assert.equal(recordedRotations.at(-1)[0], -90, 'forward rotary transition finishes at -90');
assert.ok(forwardRotaryRun.sent.some(msg => msg.stock_index === -90), 'forward rotary transition emits stock_index -90');

// Reverse transition: defined lp.a (-90) back to undefined np.a must finish cleanly at 0.
const reverseRotaryRun = await runFull({
    tools: [{ id: 1, type: 'endmill', metric: true, flute_diam: 2, shaft_diam: 2, taper_tip: 2, flute_len: 10, shaft_len: 20 }],
    path: [
        { tool: 1, point: { x: 0, y: 0, z: 10, a: -90 }, speed: 1000 },
        { tool: 1, point: { x: 0, y: 0, z: 10 }, speed: 1000 },
    ],
    indexed: true,
});
assert.ok(recordedRotations.length > 0, 'reverse rotary transition must call rotate()');
for (const rot of recordedRotations) {
    assert.ok(!Number.isNaN(rot[0]), 'reverse rotation angle must never be NaN');
}
const reverseStockIndices = reverseRotaryRun.sent
    .filter(msg => 'stock_index' in msg)
    .map(msg => msg.stock_index);
for (const idx of reverseStockIndices) {
    assert.ok(!Number.isNaN(idx), 'reverse stock_index must never be NaN');
}
assert.equal(recordedRotations.at(-1)[0], 0, 'reverse rotary transition finishes tool rotation at 0');
assert.equal(reverseStockIndices.at(-1), 0, 'reverse rotary transition finishes stock_index at 0');

// Zero-length moves must not divide by zero or schedule setTimeout(..., NaN).
const zeroLenRun = await runFull({
    tools: [{ id: 1, type: 'endmill', metric: true, flute_diam: 2, shaft_diam: 2, taper_tip: 2, flute_len: 10, shaft_len: 20 }],
    path: [
        { tool: 1, point: { x: 0, y: 0, z: 10 }, speed: 1000 },
        { tool: 1, point: { x: 0, y: 0, z: 10 }, speed: 1000 },
        { tool: 1, point: { x: 0, y: 0, z: 10, a: 45 }, speed: 1000 },
        { tool: 1, point: { x: 0, y: 0, z: 10, a: 45 }, speed: 1000 },
    ],
    indexed: true,
});
assert.ok(zeroLenRun.timerDelays.length > 0, 'zero-length moves run through renderMoves scheduler');
for (const delay of zeroLenRun.timerDelays) {
    assert.ok(Number.isFinite(delay), `setTimeout delay must be finite, got ${delay}`);
}
for (const rot of recordedRotations) {
    assert.ok(Number.isFinite(rot[0]), `rotation angle must be finite, got ${rot[0]}`);
}

// Non-indexed path with undefined a must not call rotate().
await runFull({
    tools: [{ id: 1, type: 'endmill', metric: true, flute_diam: 2, shaft_diam: 2, taper_tip: 2, flute_len: 10, shaft_len: 20 }],
    path: [
        { tool: 1, point: { x: 0, y: 0, z: 10 }, speed: 1000 },
        { tool: 1, point: { x: 1, y: 0, z: 10 }, speed: 1000 },
    ],
    indexed: false,
});
assert.equal(recordedRotations.length, 0, 'non-indexed moves without a must skip rotate()');

// --- cam-58: short plunge <= rezstep must subtract at segment endpoint; straight retract skips ---
await runFull({
    tools: [{ id: 1, type: 'endmill', metric: true, flute_diam: 1, shaft_diam: 1, taper_tip: 1, flute_len: 10, shaft_len: 20 }],
    path: [
        { tool: 1, point: { x: 0, y: 0, z: 10 }, speed: 1000 },
        { tool: 1, point: { x: 0, y: 0, z: 9.75 }, speed: 1000 },
        { tool: 1, point: { x: 0, y: 0, z: 10 }, speed: 1000 },
    ],
    indexed: true,
});
assert.ok(subZs.some(z => Math.abs(z - 9.75) < 1e-6), `short plunge endpoint 9.75 must be subtracted, got ${JSON.stringify(subZs)}`);
assert.equal(subZs.length, 2, 'straight retract must not trigger additional subtraction');

console.log('cam-anim-3d: all assertions passed');

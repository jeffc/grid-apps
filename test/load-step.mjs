// Run with: node --experimental-vm-modules test/load-step.mjs
// Covers load-21 (meter unit prefix '$', unknown-unit fallback) and
// load-22 (no dangling EDGE_LOOP IDs, no NaN or zero-length DIRECTION vectors).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class Vec3 {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    equals(o) { return this.x === o.x && this.y === o.y && this.z === o.z; }
    clone() { return new Vec3(this.x, this.y, this.z); }
    sub(o) { this.x -= o.x; this.y -= o.y; this.z -= o.z; return this; }
    cross(o) {
        const x = this.y * o.z - this.z * o.y;
        const y = this.z * o.x - this.x * o.z;
        const z = this.x * o.y - this.y * o.x;
        this.x = x; this.y = y; this.z = z;
        return this;
    }
    length() { return Math.hypot(this.x, this.y, this.z); }
    dot(o) { return this.x * o.x + this.y * o.y + this.z * o.z; }
    normalize() {
        const len = this.length();
        if (len > 0) { this.x /= len; this.y /= len; this.z /= len; }
        return this;
    }
}
globalThis.THREE = { Vector3: Vec3 };

let mockOutline = [];
class FakeMeshTool {
    index() {}
    findConnectedSurface(start, _tol, _u, processed) {
        processed[start[0]] = true;
        return start;
    }
    generateOutlines() {
        return [mockOutline];
    }
}

const source = await readFile(new URL('../src/load/step.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
await mod.link(specifier => {
    assert.equal(specifier, '../mesh/tool.js');
    return new vm.SyntheticModule(['tool'], function () {
        this.setExport('tool', FakeMeshTool);
    });
});
await mod.evaluate();
const { meshToSTEP, meshToSTEPWithFaces } = mod.namespace;

/**
 * Assert that every EDGE_LOOP reference resolves to an emitted STEP entity ID.
 */
function assertNoDanglingEdgeLoops(stepText, label) {
    const definedIds = new Set([...stepText.matchAll(/^#(\d+)=/gm)].map(match => match[1]));
    for (const loopMatch of stepText.matchAll(/EDGE_LOOP\('',\(([^)]*)\)\)/g)) {
        for (const ref of loopMatch[1].matchAll(/#(\d+)/g)) {
            assert.ok(definedIds.has(ref[1]), `${label}: dangling EDGE_LOOP ref #${ref[1]}`);
        }
    }
}

/**
 * Assert that every DIRECTION vector is finite and approximately unit-length.
 */
function assertUnitDirections(stepText, label) {
    const directions = [...stepText.matchAll(/#(\d+)=DIRECTION\('',\(([^,]+),([^,]+),([^)]+)\)\);/g)];
    assert.ok(directions.length > 0, `${label}: expected at least one DIRECTION entity`);
    for (const match of directions) {
        const [, entityId, sx, sy, sz] = match;
        const x = Number(sx);
        const y = Number(sy);
        const z = Number(sz);
        assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z),
            `${label}: non-finite DIRECTION #${entityId}: (${sx},${sy},${sz})`);
        const magnitude = Math.hypot(x, y, z);
        assert.ok(Math.abs(magnitude - 1) < 1e-4,
            `${label}: DIRECTION #${entityId} is not unit length (${magnitude}): (${sx},${sy},${sz})`);
    }
}

const tri = [{ v1: { x: 0, y: 0, z: 0 }, v2: { x: 1, y: 0, z: 0 }, v3: { x: 0, y: 1, z: 0 } }];
mockOutline = [tri[0].v1, tri[0].v2, tri[0].v3];

// 1. Unit prefixes and unknown-unit fallback for both exporters (load-21)
const unitCases = [
    [undefined, '.MILLI.'],
    ['mm', '.MILLI.'],
    ['cm', '.CENTI.'],
    ['m', '$'],
    ['inch', '.INCH.'],
    ['furlong', '.MILLI.']
];
for (const [units, expected] of unitCases) {
    const opt = units ? { units } : {};
    const stepBasic = meshToSTEP(tri, opt);
    const stepFaces = meshToSTEPWithFaces(tri, opt);
    const token = `SI_UNIT(${expected},.METRE.)`;
    assert.ok(stepBasic.includes(token), `meshToSTEP units=${units} expected ${token}`);
    assert.ok(stepFaces.includes(token), `meshToSTEPWithFaces units=${units} expected ${token}`);
}

// 2. Degenerate triangle in meshToSTEP produces zero dangling EDGE_LOOP references (load-22)
const degenStep = meshToSTEP([
    { v1: { x: 0, y: 0, z: 0 }, v2: { x: 0, y: 0, z: 0 }, v3: { x: 1, y: 0, z: 0 } }
]);
assertNoDanglingEdgeLoops(degenStep, 'meshToSTEP degenerate');

// 3. Quantized colliding vertices in meshToSTEPWithFaces emit valid unit DIRECTIONs
//    and zero dangling EDGE_LOOP references (load-22)
mockOutline = [
    { x: 0.0000009, y: 0, z: 0 },
    { x: 0.0000014, y: 0, z: 0 },
    { x: 10, y: 0, z: 0 },
    { x: 5, y: 10, z: 0 }
];
const faceStep = meshToSTEPWithFaces([
    { v1: mockOutline[0], v2: mockOutline[1], v3: mockOutline[2] },
    { v1: mockOutline[0], v2: mockOutline[2], v3: mockOutline[3] }
]);
assert.ok(!faceStep.includes('NaN'), `meshToSTEPWithFaces output must not contain NaN:\n${faceStep}`);
assertNoDanglingEdgeLoops(faceStep, 'meshToSTEPWithFaces quantized collision');
assertUnitDirections(faceStep, 'meshToSTEPWithFaces quantized collision');

// 4. First three vertices collinear (fourth breaks collinearity) still produce unit DIRECTIONs
mockOutline = [
    { x: 0, y: 0, z: 0 },
    { x: 5, y: 0, z: 0 },
    { x: 10, y: 0, z: 0 },
    { x: 5, y: 10, z: 0 }
];
const collinearStep = meshToSTEPWithFaces([
    { v1: mockOutline[0], v2: mockOutline[1], v3: mockOutline[3] },
    { v1: mockOutline[1], v2: mockOutline[2], v3: mockOutline[3] }
]);
assert.ok(!collinearStep.includes('NaN'), 'collinear-prefix outline must not contain NaN');
assertNoDanglingEdgeLoops(collinearStep, 'meshToSTEPWithFaces collinear prefix');
assertUnitDirections(collinearStep, 'meshToSTEPWithFaces collinear prefix');

// 5. Completely collinear outline skips creating an invalid face instead of emitting zero DIRECTION
mockOutline = [
    { x: 0, y: 0, z: 0 },
    { x: 5, y: 0, z: 0 },
    { x: 10, y: 0, z: 0 }
];
const flatStep = meshToSTEPWithFaces([
    { v1: mockOutline[0], v2: mockOutline[1], v3: mockOutline[2] }
]);
assert.ok(flatStep.includes("CLOSED_SHELL('',());"), 'all-collinear outline should be omitted from CLOSED_SHELL');
assertNoDanglingEdgeLoops(flatStep, 'meshToSTEPWithFaces all-collinear');
assertUnitDirections(flatStep, 'meshToSTEPWithFaces all-collinear');

console.log('load-step tests passed');

// Run with: node --experimental-vm-modules test/cam-hole-origin.mjs
// Verify hole/origin selection cleanup preserves tabs (cam-62)
// and selectHoles handles missing widget entries, empty results, and holeMesh disposal (cam-63).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.THREE = {
    CylinderGeometry: class {},
    MeshPhongMaterial: class {},
    InstancedMesh: class {
        constructor() { this.visible = true; this.disposed = false; }
        setMatrixAt() {}
        setColorAt() {}
        dispose() { this.disposed = true; }
    },
    Matrix4: class {
        copy() { return this; }
        multiply() { return this; }
        makeTranslation() { return this; }
        makeRotationX() { return this; }
        makeScale() { return this; }
    },
    Color: class {},
};

async function loadWithMocks(relPath, mocks) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [k, v] of Object.entries(values)) this.setExport(k, v);
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

const removedFromMesh = [];
const removedFromWorld = [];
const tabBox = { name: 'tab', visible: true };
const originBox = { name: 'origin', _origin: { x: 0, y: 0, z: 0 } };
const widget = {
    id: 'w1',
    adds: [tabBox, originBox],
    mesh: {
        add() {},
        remove(obj) { removedFromMesh.push(obj); },
    },
    holeMesh: null,
    track: { pos: { x: 0, y: 0, z: 0 }, tzoff: 0 },
    traces: [],
};
const missingWidget = {
    id: 'w2',
    adds: [],
    mesh: { add() {}, remove() {} },
    holeMesh: null,
    track: { pos: { x: 0, y: 0, z: 0 }, tzoff: 0 },
    traces: [],
};
let camHolesReply = [];
const classes = new Set();
const mockEnv = {
    hoveredOp: { classList: { add: c => classes.add(c), remove: c => classes.delete(c) } },
    poppedRec: { drills: {} },
    func: { unpop() {} },
};
const mockApi = {
    show: { alert: () => [], progress() {} },
    hide: { alert() {} },
    feature: { hover: false, hoverAdds: false },
    const: { SPACE: { world: { add() {}, remove(obj) { removedFromWorld.push(obj); } } } },
    widgets: {
        all: () => [widget, missingWidget],
        for: fn => [widget, missingWidget].forEach(fn),
        setOpacity() {},
    },
};

const holeMod = await loadWithMocks('../src/kiri/mode/cam/app/cl-hole.js', {
    '../../../app/api.js': { api: mockApi },
    './init-ui.js': { env: mockEnv, clearPops() {} },
    './dispatch.js': {
        CAM: {
            async holes(ind, rec, onprog, ondone) {
                await ondone(camHolesReply);
                return camHolesReply;
            },
        },
    },
});

const originMod = await loadWithMocks('../src/kiri/mode/cam/app/cl-origin.js', {
    '../../../app/api.js': { api: mockApi },
    './init-ui.js': { env: mockEnv, clearPops() {} },
    './dispatch.js': { CAM: { traces: cb => cb([]) } },
    '../../../app/boxes.js': { addbox: () => originBox, clearboxes() {} },
});

// --- cam-63: empty found exits via selectHolesDone() ---
camHolesReply = [];
await holeMod.selectHoles(true);
assert.equal(holeMod.holeSelOn, false, 'empty holes response must exit selectHolesDone');
assert.equal(classes.has('editing'), false, 'editing class must be removed');
assert.equal(mockApi.feature.hover, false, 'hover must reset');
assert.equal(mockApi.feature.hoverAdds, false, 'hoverAdds must reset');

// --- cam-63: missing widget in centers does not throw; replaces/detaches old holeMesh ---
camHolesReply = [{ id: 'w1', holes: [{ x: 0, y: 0, z: 5, depth: 5, diam: 4, selected: false }], shadowed: false }];
await holeMod.selectHoles(false);
const firstHoleMesh = widget.holeMesh;
assert.ok(firstHoleMesh && widget.adds.includes(firstHoleMesh));

// Re-enter to exit (selectHolesDone), verify tabBox stays visible & attached
await holeMod.selectHoles(false);
assert.equal(tabBox.visible, true, 'selectHolesDone must leave tabBox visible');
assert.ok(!removedFromMesh.includes(tabBox), 'selectHolesDone must not remove tabBox from widget.mesh');
assert.ok(!widget.adds.includes(firstHoleMesh), 'selectHolesDone removes holeMesh from widget.adds');
assert.ok(removedFromMesh.includes(firstHoleMesh), 'selectHolesDone removes holeMesh from widget.mesh');

// Re-create holeMesh and confirm clearHolesRec removes only holeMesh, leaving tabBox in widget.adds
await holeMod.selectHoles(false);
const secondHoleMesh = widget.holeMesh;
assert.equal(firstHoleMesh.disposed, true, 'old holeMesh disposed when recreated');
holeMod.clearHolesRec(widget);
assert.ok(widget.adds.includes(tabBox), 'clearHolesRec must preserve tabBox');
assert.ok(!widget.adds.includes(secondHoleMesh), 'clearHolesRec must remove holeMesh');
assert.equal(secondHoleMesh.disposed, true);
assert.equal(widget.holeMesh, null);

// --- cam-62: originSelectDone removes only originBox, leaving tabBox ---
originMod.originSelect();
originMod.originSelectDone();
assert.ok(removedFromWorld.includes(originBox), 'originSelectDone removes originBox from world');
assert.ok(!removedFromWorld.includes(tabBox), 'originSelectDone must not remove tabBox from world');
assert.ok(widget.adds.includes(tabBox), 'originSelectDone must preserve tabBox in widget.adds');
assert.ok(!widget.adds.includes(originBox), 'originSelectDone removes originBox from widget.adds');

console.log('cam-hole-origin: all assertions passed');

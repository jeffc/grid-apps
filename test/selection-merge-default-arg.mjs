// Run with: node --experimental-vm-modules test/selection-merge-default-arg.mjs
// Executes real src/kiri/app/selected.js inside vm.SourceTextModule with
// minimal stubs for its module imports to verify selection.merge() behavior.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const selectedSourcePath = new URL('../src/kiri/app/selected.js', import.meta.url);
const selectedSourceText = await readFile(selectedSourcePath, 'utf8');

/**
 * Create a widget matching the shape consumed by selection.merge() and selection.add().
 */
function makeWidget(id, offset, vertices) {
    const widget = {
        id,
        track: { pos: { ...offset } },
        mesh: {
            geometry: {
                attributes: {
                    position: {
                        array: new Float32Array(vertices),
                        count: vertices.length / 3,
                        itemSize: 3,
                    },
                },
            },
        },
    };
    // Back-reference matches production widget.mesh.widget link used by widgets().
    widget.mesh.widget = widget;
    return widget;
}

/**
 * Load a fresh instance of src/kiri/app/selected.js in an isolated VM context
 * so selectedMeshes starts empty for each test case.
 */
async function loadSelectedModule(initialWidgets) {
    const loadVertsCalls = [];
    const deleteCalls = [];
    const selectCalls = [];
    const createdWidgets = [];

    const mockApi = {
        widgets: {
            all() {
                return initialWidgets.slice();
            },
        },
        platform: {
            load_verts(extras, vertices, name) {
                const mergedWidget = { id: `merged-${createdWidgets.length + 1}`, name, extras, vertices: Array.from(vertices) };
                createdWidgets.push(mergedWidget);
                loadVertsCalls.push({ extras, vertices: Array.from(vertices), name, mergedWidget });
                return mergedWidget;
            },
            delete(widgetsToDelete) {
                // Convert VM-realm array into host array for cross-realm deepEqual checks.
                deleteCalls.push(Array.from(widgetsToDelete));
            },
            select(widget) {
                selectCalls.push(widget);
            },
        },
    };

    const syntheticModules = new Map([
        ['./api.js', { api: mockApi }],
        ['../../moto/space.js', { space: { update() {}, event: { onEnterKey() {} } } }],
        ['../../ext/three.js', { THREE: {} }],
        ['../../mesh/tool.js', { tool: class MockMeshTool {} }],
        ['../../load/obj.js', { encode() { return ''; } }],
        ['../../load/stl.js', { encode() { return new ArrayBuffer(0); } }],
        ['../../moto/webui.js', { $() { return null; } }],
    ]);

    const context = vm.createContext({
        Float32Array,
        console,
    });

    // selection.add() calls Array.prototype.addOnce() from src/add/array.js.
    vm.runInContext(
        `
        Array.prototype.addOnce = function(value) {
            if (this.indexOf(value) < 0) {
                this.push(value);
            }
            return this;
        };
        `,
        context
    );

    const selectedModule = new vm.SourceTextModule(selectedSourceText, {
        context,
        identifier: selectedSourcePath.href,
    });

    await selectedModule.link(async (specifier) => {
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

    await selectedModule.evaluate();
    return {
        selection: selectedModule.namespace.selection,
        loadVertsCalls,
        deleteCalls,
        selectCalls,
    };
}

const widgetA = makeWidget('A', { x: 1, y: 2, z: 3 }, [0, 0, 0, 1, 0, 0, 0, 1, 0]);
const widgetB = makeWidget('B', { x: 10, y: 20, z: 30 }, [0, 0, 1, 2, 0, 1, 0, 2, 1]);
const expectedMergedVerts = [
    1, 2, 3, 2, 2, 3, 1, 3, 3,
    10, 20, 31, 12, 20, 31, 10, 22, 31,
];

// 1. Calling selection.merge() with no arguments must default options to {} and delete originals.
{
    const env = await loadSelectedModule([widgetA, widgetB]);
    assert.doesNotThrow(() => {
        env.selection.merge();
    }, 'selection.merge() with no arguments must not throw');
    assert.equal(env.loadVertsCalls.length, 1);
    assert.equal(env.loadVertsCalls[0].name, 'merged');
    assert.deepEqual(env.loadVertsCalls[0].vertices, expectedMergedVerts);
    assert.equal(env.deleteCalls.length, 1, 'default deleteMerged=true should delete original widgets');
    assert.deepEqual(env.deleteCalls[0], [widgetA, widgetB]);
    assert.equal(env.selectCalls.length, 1);
    assert.equal(env.selectCalls[0], env.loadVertsCalls[0].mergedWidget);
}

// 2. Calling selection.merge(clickEvent) mirrors src/kiri/app/init/sync.js onclick binding.
{
    const env = await loadSelectedModule([widgetA, widgetB]);
    const mockClickEvent = { type: 'click', target: { id: 'mesh-merge' }, preventDefault() {} };
    assert.doesNotThrow(() => {
        env.selection.merge(mockClickEvent);
    }, 'selection.merge(event) must not throw');
    assert.equal(env.loadVertsCalls.length, 1);
    assert.deepEqual(env.loadVertsCalls[0].vertices, expectedMergedVerts);
    assert.equal(env.deleteCalls.length, 1, 'click event lacks deleteMerged so default true applies');
    assert.deepEqual(env.deleteCalls[0], [widgetA, widgetB]);
    assert.equal(env.selectCalls[0], env.loadVertsCalls[0].mergedWidget);
}

// 3. Explicit { deleteMerged: false } preserves original widgets.
{
    const env = await loadSelectedModule([widgetA, widgetB]);
    env.selection.merge({ deleteMerged: false });
    assert.equal(env.loadVertsCalls.length, 1);
    assert.deepEqual(env.loadVertsCalls[0].vertices, expectedMergedVerts);
    assert.equal(env.deleteCalls.length, 0, 'deleteMerged: false must skip deleting originals');
    assert.equal(env.selectCalls[0], env.loadVertsCalls[0].mergedWidget);
}

// 4. When specific widgets are selected, merge() operates only on the selection.
{
    const env = await loadSelectedModule([widgetA, widgetB]);
    env.selection.add(widgetA);
    env.selection.merge();
    assert.equal(env.loadVertsCalls.length, 1);
    assert.deepEqual(env.loadVertsCalls[0].vertices, [1, 2, 3, 2, 2, 3, 1, 3, 3]);
    assert.equal(env.deleteCalls.length, 1);
    assert.deepEqual(env.deleteCalls[0], [widgetA]);
}

console.log('selection-merge-default-arg: PASS');

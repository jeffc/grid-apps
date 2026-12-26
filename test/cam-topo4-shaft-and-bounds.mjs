// Run with: node --experimental-vm-modules test/cam-topo4-shaft-and-bounds.mjs
// Verifies tool shaft collisions update maxo, CPU lathePath, and GPU toolBounds (cam-52),
// and Topo.sliceGPU aligns boundsOverride with transformed/recentered vertices and offStart/offEnd (cam-53).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

class Box3 {
    constructor(min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -Infinity, y: -Infinity, z: -Infinity }) {
        this.min = { ...min };
        this.max = { ...max };
    }
    clone() {
        return new Box3(this.min, this.max);
    }
    expandByPoint(point) {
        this.min.x = Math.min(this.min.x, point.x);
        this.min.y = Math.min(this.min.y, point.y);
        this.min.z = Math.min(this.min.z, point.z);
        this.max.x = Math.max(this.max.x, point.x);
        this.max.y = Math.max(this.max.y, point.y);
        this.max.z = Math.max(this.max.z, point.z);
        return this;
    }
}

async function loadModule(relPath, mocks = {}) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const exportsByName = mocks[specifier];
        assert.ok(exportsByName, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(exportsByName), function () {
            for (const [name, value] of Object.entries(exportsByName)) {
                this.setExport(name, value);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

function computeVertexBounds(vertices) {
    const box = new Box3();
    for (let i = 0; i < vertices.length; i += 3) {
        box.expandByPoint({ x: vertices[i], y: vertices[i + 1], z: vertices[i + 2] });
    }
    return box;
}

const previousThree = globalThis.THREE;
const previousSelf = globalThis.self;
globalThis.THREE = { Box3 };

try {
    const { Tool } = await loadModule('../src/kiri/mode/cam/core/tool.js');

    // cam-52: wider shaft updates profileDim.maxo (4 mm = 16 steps at resolution 0.25)
    const resolution = 0.25;
    const wideShaftTool = new Tool({
        controller: { units: 'mm' },
        tools: [{
            id: 1, number: 1, name: 'stubby', type: 'endmill', metric: true,
            flute_diam: 2, flute_len: 5, shaft_diam: 8, shaft_len: 20, taper_tip: 0,
        }],
    }, 1);
    wideShaftTool.generateProfile(resolution);
    assert.equal(wideShaftTool.profileDim.maxo, 16, 'maxo must include the 4 mm shaft radius (16 steps)');
    assert.equal(wideShaftTool.profileDim.maxo * resolution, 4);

    // cam-52 + cam-53: mock GPU hooks and load topo4.js
    let capturedTool = null;
    let capturedTerrain = null;
    globalThis.self = {
        get_raster_gpu: async () => ({
            async loadTool(data) { capturedTool = data; },
            async loadTerrain(data) { capturedTerrain = data; },
            async generateToolpaths() { return { numStrips: 1, strips: [{ pathData: new Float32Array([0]) }] }; },
            terminate() {},
        }),
    };

    const { Topo } = await loadModule('../src/kiri/mode/cam/work/topo4.js', {
        '../../../core/codec.js': { codec: {} },
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z, setA() { return this; } }) },
        '../../../../geo/polygon.js': {
            newPolygon: (points = []) => ({
                points,
                setOpen() { return this; },
                push(p) { this.points.push(p); return this; },
                addPoints(p) { this.points.push(...p); return this; },
                clone() { return this; },
                applyRotations() { return this; },
                move() { return this; },
            }),
        },
        '../../../../geo/slicer.js': { sliceConnect: () => {} },
        '../../../core/slice.js': {
            newSlice: (z) => ({
                z,
                output() {
                    return {
                        setLayer() { return this; },
                        addPolys() { return this; },
                        addPoly() { return this; },
                    };
                },
            }),
        },
        '../core/tool.js': { Tool },
        './slicer-topo.js': { Slicer: class {} },
    });

    function createLatheTopo({ units = 1, offStart = 10, offEnd = 2 } = {}) {
        const instance = new Topo();
        instance.angle = 90;
        instance.diam = 2;
        instance.leave = 0;
        instance.linear = true;
        instance.offStart = offStart;
        instance.offEnd = offEnd;
        instance.resolution = resolution;
        instance.step = 0.5;
        instance.tool = wideShaftTool.profile;
        instance.maxo = wideShaftTool.profileDim.maxo * resolution;
        instance.units = units;
        instance.zBottom = 0;
        instance.zoff = 5;
        instance.bounds = new Box3({ x: -20, y: -4, z: -3 }, { x: 20, y: 12, z: 7 });
        // Already XZ-swapped and zoff-shifted as done by slice(): (z + 5, y, x)
        instance.vertices = new Float32Array([
            2, -4, -20,
            12, 12, 20,
            7, 0, 0,
        ]);
        instance.lineColor = 0;
        return instance;
    }

    // cam-52: CPU lathePath keeps a wall segment at y in [2.5, 3.5] (outside 1 mm flute, inside 4 mm shaft)
    {
        const cpuTopo = createLatheTopo();
        const wallLine = [0, 2.5, 10, 0, 3.5, 10];
        const slices = [
            { z: 0, lines: wallLine },
            { z: 0.25, lines: wallLine },
            { z: 0.5, lines: wallLine },
        ];
        const heights = cpuTopo.lathePath(slices, wideShaftTool.profile);
        assert.ok(heights.length >= 3, 'lathePath must emit at least one height sample');
        // Wall Z=10 plus shaft Z offset (-flute_len = -5) lifts tool center to Z=5.
        assert.equal(heights[2], 5, 'CPU lathePath must lift for shaft collision beyond flute radius');
    }

    // cam-52 + cam-53: metric mode verifies toolBounds, exact YZ vertex/boundsOverride alignment, and X trim
    const metricTopo = createLatheTopo({ units: 1, offStart: 10, offEnd: 2 });
    await metricTopo.sliceGPU(() => {});

    // cam-52: GPU toolBounds spans [-4, 4] in X and Y from the 8 mm shaft
    assert.equal(capturedTool.sparseData.bounds.min.x, -4);
    assert.equal(capturedTool.sparseData.bounds.max.x, 4);
    assert.equal(capturedTool.sparseData.bounds.min.y, -4);
    assert.equal(capturedTool.sparseData.bounds.max.y, 4);

    // cam-53: transformed/recentered vertex bounds match boundsOverride exactly in Y and Z
    const metricBoundsOverride = capturedTerrain.boundsOverride;
    assert.equal(metricBoundsOverride.min.y, -8, 'Y-negated and centered boundsOverride.min.y must be -8');
    assert.equal(metricBoundsOverride.max.y, 8, 'Y-negated and centered boundsOverride.max.y must be 8');
    assert.equal(metricBoundsOverride.min.z, -5, 'zoff-shifted and centered boundsOverride.min.z must be -5');
    assert.equal(metricBoundsOverride.max.z, 5, 'zoff-shifted and centered boundsOverride.max.z must be 5');
    assert.equal(metricBoundsOverride.min.x, -10, 'offStart=10 must trim min.x from -20 to -10');
    assert.equal(metricBoundsOverride.max.x, 18, 'offEnd=2 must trim max.x from 20 to 18');

    const metricVertexBounds = computeVertexBounds(capturedTerrain.triangles);
    assert.equal(metricVertexBounds.min.x, -20);
    assert.equal(metricVertexBounds.max.x, 20);
    assert.equal(metricVertexBounds.min.y, metricBoundsOverride.min.y, 'vertex min.y must match boundsOverride.min.y');
    assert.equal(metricVertexBounds.max.y, metricBoundsOverride.max.y, 'vertex max.y must match boundsOverride.max.y');
    assert.equal(metricVertexBounds.min.z, metricBoundsOverride.min.z, 'vertex min.z must match boundsOverride.min.z');
    assert.equal(metricVertexBounds.max.z, metricBoundsOverride.max.z, 'vertex max.z must match boundsOverride.max.z');
    // Middle vertex (0, 0, 7) becomes (0, +4, 0) after Y negation and subtracting centerY=-4, centerZ=7.
    assert.equal(capturedTerrain.triangles[6], 0);
    assert.equal(capturedTerrain.triangles[7], 4);
    assert.equal(capturedTerrain.triangles[8], 0);
    assert.equal(metricTopo.gpu_slices[0].camLines[0].points[0].x, -10);

    // PR-CAM-36 marks camLatheOffStart/camLatheOffEnd with units: true so values arrive in mm;
    // inch mode (units = 25.4) must not scale offStart/offEnd a second time.
    const inchTopo = createLatheTopo({ units: 25.4, offStart: 12.7, offEnd: 6.35 });
    await inchTopo.sliceGPU(() => {});
    const inchBoundsOverride = capturedTerrain.boundsOverride;
    assert.ok(Math.abs(inchBoundsOverride.min.x - (-20 + 12.7)) < 1e-9, 'mm offStart=12.7 must trim by 12.7 mm without double-scaling');
    assert.ok(Math.abs(inchBoundsOverride.max.x - (20 - 6.35)) < 1e-9, 'mm offEnd=6.35 must trim by 6.35 mm without double-scaling');
    assert.ok(Math.abs(inchTopo.gpu_slices[0].camLines[0].points[0].x - (-7.3)) < 1e-9);
} finally {
    if (previousThree === undefined) delete globalThis.THREE; else globalThis.THREE = previousThree;
    if (previousSelf === undefined) delete globalThis.self; else globalThis.self = previousSelf;
}

console.log('cam-topo4-shaft-and-bounds: PASS');
